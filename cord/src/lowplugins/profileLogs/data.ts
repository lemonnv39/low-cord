/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// low-cord — ProfileLogs : stockage local de l'historique des personnes suivies.
//
// Un enregistrement par personne dans DataStore (IndexedDB), jamais envoyé
// nulle part. Les écritures sont regroupées (4 s) et sérialisées : deux
// sauvegardes ne peuvent pas se doubler ni s'écraser.

import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import { OptionType } from "@utils/types";
import type { VoiceState } from "@vencord/discord-types";
import { ChannelStore, GuildStore, PresenceStore, RelationshipStore, UserStore, VoiceStateStore } from "@webpack/common";

import { capturer, forgetAllImages, MAX_IMAGES, oublier, stopAvatarSync } from "./avatars";

export const logger = new Logger("ProfileLogs");

export interface NameEntry { t: number; username: string; globalName: string | null; }
/** `perdu` : Discord ne sert plus cette image et on n'a pas su la garder à temps. */
export interface AvatarEntry { t: number; avatar: string | null; perdu?: boolean; }
export interface PresenceEntry { t: number; status: string; platforms: string[]; }
export type VoiceEventType =
    | "join" | "leave" | "move"
    | "self_mute" | "self_deaf"
    | "server_mute" | "server_deaf"
    | "stream" | "video" | "stage_suppress";
export interface VoiceEntry {
    t: number;
    type: VoiceEventType;
    guildId?: string;
    guildName?: string;
    channelId?: string;
    channelName?: string;
    oldChannelId?: string;
    oldChannelName?: string;
    newChannelId?: string;
    newChannelName?: string;
    enabled?: boolean;
}
export interface MessageEntry {
    t: number;
    id: string;
    channelId: string;
    guildId?: string;
    content: string;
    attachments: string[];
    /** Anciennes versions du texte, de la plus ancienne à la plus récente. */
    edits?: string[];
    deleted?: boolean;
}
export interface ProfileRecord {
    names: NameEntry[];
    avatars: AvatarEntry[];
    presence: PresenceEntry[];
    voice: VoiceEntry[];
    messages: MessageEntry[];
}

const SNOWFLAKE = /^\d{17,20}$/;
export const isSnowflake = (id: unknown): id is string => typeof id === "string" && SNOWFLAKE.test(id);

const positiveInt = (value: number) => Number.isInteger(value) && value > 0 && value <= 100_000;

export const settings = definePluginSettings({
    trackedUsers: {
        type: OptionType.STRING,
        description: "Tracked user IDs (managed from the right-click menu).",
        default: "",
        hidden: true
    },
    autoTrackFriends: {
        type: OptionType.BOOLEAN,
        description: "Also track all your friends, on top of the people added by hand.",
        default: false,
        onChange: () => notifyTrackedChanges()
    },
    logMessages: {
        type: OptionType.BOOLEAN,
        description: "Keep the text and media links of tracked people's messages, locally.",
        default: true
    },
    logVoiceActivity: {
        type: OptionType.BOOLEAN,
        description: "Keep joins, leaves, moves, mic, headset, stream and camera of tracked people.",
        default: true
    },
    maxPresenceEntries: {
        type: OptionType.NUMBER,
        description: "Status changes kept per person.",
        default: 1000,
        isValid: positiveInt
    },
    maxMessageEntries: {
        type: OptionType.NUMBER,
        description: "Messages kept per person.",
        default: 500,
        isValid: positiveInt
    },
    maxVoiceEntries: {
        type: OptionType.NUMBER,
        description: "Voice events kept per person.",
        default: 2000,
        isValid: positiveInt
    }
});

const key = (id: string) => `ProfileLogs_${id}`;

const cache = new Map<string, ProfileRecord>();
const dirty = new Set<string>();
const lastStatus = new Map<string, string>();
const pendingLoads = new Map<string, Promise<unknown>>();
/** Enregistrements déjà lus depuis le disque : seuls ceux-là sont sauvegardés. */
const loaded = new Set<string>();
const trackedChangeListeners = new Set<(ids: string[]) => void>();
const recordListeners = new Map<string, Set<() => void>>();

/* ---------- personnes suivies ---------- */

export function getTracked(): string[] {
    return [...new Set(settings.store.trackedUsers.split(",").map(s => s.trim()).filter(isSnowflake))];
}

export function setTracked(ids: string[]): void {
    settings.store.trackedUsers = [...new Set(ids.filter(isSnowflake))].join(",");
    notifyTrackedChanges();
}

function notifyTrackedChanges(): void {
    const ids = getTracked();
    for (const listener of trackedChangeListeners) listener(ids);
}

export function subscribeTrackedChanges(listener: (ids: string[]) => void): () => void {
    trackedChangeListeners.add(listener);
    return () => void trackedChangeListeners.delete(listener);
}

export function isTrackedManually(userId: string): boolean {
    return getTracked().includes(userId);
}

export function isTracked(userId: string): boolean {
    if (isTrackedManually(userId)) return true;
    return settings.store.autoTrackFriends && RelationshipStore.isFriend(userId);
}

/* ---------- abonnements de l'interface ---------- */

export function subscribeRecord(userId: string, listener: () => void): () => void {
    let listeners = recordListeners.get(userId);
    if (!listeners) recordListeners.set(userId, listeners = new Set());
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
        if (!listeners.size) recordListeners.delete(userId);
    };
}

function notifyRecord(userId: string): void {
    for (const listener of recordListeners.get(userId) ?? []) {
        try { listener(); } catch (e) { logger.error("listener", e); }
    }
}

/* ---------- lecture / normalisation ---------- */

function emptyRecord(): ProfileRecord {
    return { names: [], avatars: [], presence: [], voice: [], messages: [] };
}

const arr = <T>(v: unknown, ok: (x: any) => boolean): T[] => Array.isArray(v) ? v.filter(x => x && typeof x === "object" && typeof x.t === "number" && ok(x)) : [];

/** Ne garde que des entrées bien formées : une base abîmée ne doit pas casser le panneau. */
function normalize(value: unknown): ProfileRecord {
    const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return {
        names: arr(v.names, x => typeof x.username === "string"),
        avatars: arr(v.avatars, x => x.avatar === null || typeof x.avatar === "string"),
        presence: arr<PresenceEntry>(v.presence, x => typeof x.status === "string")
            .map(p => ({ ...p, platforms: Array.isArray(p.platforms) ? p.platforms.filter(s => typeof s === "string") : [] })),
        voice: arr(v.voice, x => typeof x.type === "string"),
        messages: arr<MessageEntry>(v.messages, x => typeof x.id === "string")
            .map(m => ({
                ...m,
                content: typeof m.content === "string" ? m.content : "",
                attachments: Array.isArray(m.attachments) ? m.attachments.filter(isHttpUrl) : []
            }))
    };
}

/** Fusionne les entrées notées avant la fin de la lecture disque, sans doublon. */
function merge(stored: ProfileRecord, early: ProfileRecord | undefined): ProfileRecord {
    if (!early) return stored;
    const byTime = <T extends { t: number; }>(a: T[], b: T[]) => [...a, ...b].sort((x, y) => x.t - y.t);
    const ids = new Set(stored.messages.map(m => m.id));
    return {
        names: byTime(stored.names, early.names),
        avatars: byTime(stored.avatars, early.avatars),
        presence: byTime(stored.presence, early.presence),
        voice: byTime(stored.voice, early.voice),
        messages: byTime(stored.messages, early.messages.filter(m => !ids.has(m.id)))
    };
}

export function getRecord(userId: string): ProfileRecord {
    let rec = cache.get(userId);
    if (!rec) cache.set(userId, rec = emptyRecord());
    return rec;
}

export async function loadRecord(userId: string, shouldApply: () => boolean = () => true): Promise<ProfileRecord> {
    if (!isSnowflake(userId)) return emptyRecord();
    if (loaded.has(userId)) return getRecord(userId);

    // Une seule lecture disque partagée par tous les événements qui arrivent
    // pendant le chargement : sinon l'historique serait ajouté plusieurs fois.
    let pending = pendingLoads.get(userId);
    if (!pending) {
        pending = DataStore.get(key(userId));
        pendingLoads.set(userId, pending);
    }

    let stored: unknown;
    try {
        stored = await pending;
    } catch (e) {
        logger.error(`Lecture impossible pour ${userId}`, e);
        // On ne marque PAS comme chargé : sinon la prochaine sauvegarde
        // écraserait l'historique qu'on n'a pas su lire.
        return getRecord(userId);
    } finally {
        if (pendingLoads.get(userId) === pending) pendingLoads.delete(userId);
    }
    if (!shouldApply() || loaded.has(userId)) return getRecord(userId);

    const rec = merge(normalize(stored), cache.get(userId));
    trim(rec);
    cache.set(userId, rec);
    loaded.add(userId);
    if (dirty.has(userId)) scheduleFlush();
    notifyRecord(userId);
    return rec;
}

/* ---------- écriture ---------- */

let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushInFlight: Promise<void> = Promise.resolve();

function flush(): Promise<void> {
    const run = flushInFlight.catch(() => undefined).then(async () => {
        const ids = [...dirty].filter(id => loaded.has(id) && cache.has(id));
        if (!ids.length) return;
        for (const id of ids) dirty.delete(id);
        const results = await Promise.allSettled(ids.map(id => DataStore.set(key(id), cache.get(id))));
        results.forEach((r, i) => {
            if (r.status === "rejected") {
                dirty.add(ids[i]);
                logger.error(`Sauvegarde impossible pour ${ids[i]}`, r.reason);
            }
        });
    });
    flushInFlight = run;
    return run;
}

function scheduleFlush(): void {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
        flushTimer = undefined;
        void flush();
    }, 4000);
}

function markDirty(userId: string): void {
    dirty.add(userId);
    notifyRecord(userId);
    scheduleFlush();
}

export async function flushNow(): Promise<void> {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
    // Absorbe aussi les modifications arrivées pendant l'écriture. Borné :
    // une base qui refuse d'écrire ne doit pas bloquer l'arrêt du plugin.
    for (let i = 0; i < 5; i++) {
        await flush();
        if (![...dirty].some(id => loaded.has(id))) return;
    }
}

/** Efface tout l'historique d'une personne (texte et images). */
export async function clearRecord(userId: string): Promise<void> {
    if (!isSnowflake(userId)) return;
    dirty.delete(userId);
    lastStatus.delete(userId);
    cache.set(userId, emptyRecord());
    loaded.add(userId);
    await flushInFlight.catch(() => undefined);
    await DataStore.del(key(userId));
    await forgetAllImages(userId);
    notifyRecord(userId);
}

/** Libère la mémoire (à l'arrêt du plugin). */
export function resetMemory(): void {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
    cache.clear();
    loaded.clear();
    dirty.clear();
    pendingLoads.clear();
    lastStatus.clear();
    stopAvatarSync();
}

function limit(value: number, fallback: number): number {
    return positiveInt(value) ? value : fallback;
}

function cut<T>(list: T[], max: number): void {
    if (list.length > max) list.splice(0, list.length - max);
}

function trim(rec: ProfileRecord): void {
    cut(rec.presence, limit(settings.store.maxPresenceEntries, 1000));
    cut(rec.names, 100);
    cut(rec.avatars, 100);
    cut(rec.messages, limit(settings.store.maxMessageEntries, 500));
    cut(rec.voice, limit(settings.store.maxVoiceEntries, 2000));
}

/* ---------- messages ---------- */

export function isHttpUrl(u: unknown): u is string {
    return typeof u === "string" && /^https?:\/\//i.test(u);
}

type LiteMessage = {
    id?: string | number;
    channel_id?: string;
    guild_id?: string;
    content?: string;
    attachments?: { url?: string; }[];
};

export function recordMessage(userId: string, msg: LiteMessage): void {
    if (!settings.store.logMessages) return;
    const id = msg?.id != null ? String(msg.id) : "";
    if (!id) return;

    const rec = getRecord(userId);
    if (rec.messages.some(m => m.id === id)) return;

    const attachments = Array.isArray(msg.attachments) ? msg.attachments.map(a => a?.url).filter(isHttpUrl) : [];
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content && !attachments.length) return; // embed seul / sticker

    rec.messages.push({ t: Date.now(), id, channelId: msg.channel_id ?? "", guildId: msg.guild_id, content, attachments });
    trim(rec);
    markDirty(userId);
}

/** Message modifié : on garde l'ancien texte. Seulement les historiques déjà chargés. */
export function recordEdit(messageId: string, newContent: string): void {
    for (const [userId, rec] of cache) {
        if (!loaded.has(userId)) continue;
        const m = rec.messages.find(x => x.id === messageId);
        if (!m || m.content === newContent) continue;
        (m.edits ??= []).push(m.content);
        if (m.edits.length > 20) m.edits.splice(0, m.edits.length - 20);
        m.content = newContent;
        markDirty(userId);
        return;
    }
}

export function recordDelete(messageIds: string[]): void {
    const wanted = new Set(messageIds);
    for (const [userId, rec] of cache) {
        if (!loaded.has(userId)) continue;
        let changed = false;
        for (const m of rec.messages) {
            if (wanted.has(m.id) && !m.deleted) { m.deleted = true; changed = true; }
        }
        if (changed) markDirty(userId);
    }
}

/* ---------- vocal ---------- */

export function recordVoiceEvent(userId: string, entry: VoiceEntry): void {
    const rec = getRecord(userId);
    const last = rec.voice[rec.voice.length - 1];
    if (
        last
        && entry.t >= last.t
        && entry.t - last.t < 1500
        && last.type === entry.type
        && last.channelId === entry.channelId
        && last.oldChannelId === entry.oldChannelId
        && last.newChannelId === entry.newChannelId
        && last.enabled === entry.enabled
    ) return;

    rec.voice.push(entry);
    trim(rec);
    markDirty(userId);
}

export function voiceLocation(channelId: string, fallbackGuildId?: string): Pick<VoiceEntry, "channelId" | "channelName" | "guildId" | "guildName"> {
    const channel = ChannelStore.getChannel(channelId);
    const guildId = channel?.guild_id ?? fallbackGuildId;
    return {
        channelId,
        // Noms gardés au moment de l'événement : le salon peut disparaître ensuite.
        channelName: channel?.name || undefined,
        guildId,
        guildName: guildId ? GuildStore.getGuild(guildId)?.name : undefined
    };
}

function lastKnownVoiceChannel(rec: ProfileRecord): string | null {
    for (let i = rec.voice.length - 1; i >= 0; i--) {
        const entry = rec.voice[i];
        if (entry.type === "leave") return null;
        if (entry.type === "move") return entry.newChannelId ?? entry.channelId ?? null;
        return entry.channelId ?? null;
    }
    return null;
}

export function snapshotVoice(userId: string, shouldContinue: () => boolean = () => true): void {
    if (!settings.store.logVoiceActivity || !shouldContinue()) return;
    const state = VoiceStateStore.getVoiceStateForUser(userId) as VoiceState | undefined;
    const channelId = state?.channelId;
    if (!channelId) return;
    const rec = getRecord(userId);
    if (lastKnownVoiceChannel(rec) === channelId) return;
    rec.voice.push({ t: Date.now(), type: "join", ...voiceLocation(channelId, state.guildId) });
    trim(rec);
    markDirty(userId);
}

/* ---------- profil et statut ---------- */

type LiteUser = { username?: string; globalName?: string | null; avatar?: string | null; } | undefined;

export function snapshotUser(userId: string, shouldContinue: () => boolean = () => true): void {
    if (!shouldContinue()) return;
    const u = UserStore.getUser(userId) as LiteUser;
    if (!u) return;
    const rec = getRecord(userId);

    const username = u.username ?? "";
    const globalName = u.globalName ?? null;
    const lastName = rec.names[rec.names.length - 1];
    if (!lastName || lastName.username !== username || lastName.globalName !== globalName) {
        rec.names.push({ t: Date.now(), username, globalName });
        trim(rec);
        markDirty(userId);
    }

    const avatar = u.avatar ?? null;
    const lastAv = rec.avatars[rec.avatars.length - 1];
    if (!lastAv || lastAv.avatar !== avatar) {
        rec.avatars.push({ t: Date.now(), avatar });
        trim(rec);
        markDirty(userId);
        // Tout de suite : Discord cesse vite de servir l'ancienne image.
        void capturer(userId, avatar, shouldContinue);
        elaguerImages(userId, rec, shouldContinue);
    }
}

function elaguerImages(userId: string, rec: ProfileRecord, shouldContinue: () => boolean): void {
    if (rec.avatars.length <= MAX_IMAGES) return;
    const gardes = new Set(rec.avatars.slice(-MAX_IMAGES).map(a => a.avatar));
    const aJeter = rec.avatars
        .slice(0, rec.avatars.length - MAX_IMAGES)
        .map(a => a.avatar)
        .filter((h): h is string => !!h && !gardes.has(h));
    if (aJeter.length) void oublier(userId, aJeter, shouldContinue);
}

export function marquerAvatarPerdu(userId: string, hash: string): void {
    const rec = getRecord(userId);
    let change = false;
    for (const a of rec.avatars) {
        if (a.avatar === hash && !a.perdu) { a.perdu = true; change = true; }
    }
    if (change) markDirty(userId);
}

export function recordPresence(userId: string, status: string, platforms: string[]): void {
    const normalized = [...new Set(platforms)].sort();
    const k = JSON.stringify([status, normalized]);
    if (lastStatus.get(userId) === k) return;
    lastStatus.set(userId, k);

    const rec = getRecord(userId);
    const last = rec.presence[rec.presence.length - 1];
    if (last?.status === status && last.platforms.join() === normalized.join()) return;
    rec.presence.push({ t: Date.now(), status, platforms: normalized });
    trim(rec);
    markDirty(userId);
}

export function snapshotPresence(userId: string, shouldContinue: () => boolean = () => true): void {
    if (!shouldContinue()) return;
    const clients = PresenceStore.getClientStatus?.(userId) as Record<string, string> | undefined;
    recordPresence(userId, PresenceStore.getStatus(userId) ?? "offline", Object.keys(clients ?? {}));
}

/** Au démarrage : charge les suivis et note leur statut actuel. */
export async function primeTracked(shouldContinue: () => boolean = () => true): Promise<void> {
    for (const id of getTracked()) {
        if (!shouldContinue()) return;
        await loadRecord(id, shouldContinue);
        if (!shouldContinue()) return;
        snapshotPresence(id, shouldContinue);
    }
}
