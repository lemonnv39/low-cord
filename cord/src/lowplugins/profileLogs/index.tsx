/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// low-cord — ProfileLogs : historique local des personnes suivies (statuts,
// messages, pseudos, avatars, vocal). Clic droit sur quelqu'un → « Profil logs ».

import "./styles.css";

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { t } from "@lowcord/i18n";
import settingsPlugin from "@plugins/_core/settings";
import definePlugin, { IconProps } from "@utils/types";
import { VoiceState } from "@vencord/discord-types";
import { Menu, RelationshipStore, Tooltip, UserStore, VoiceStateStore } from "@webpack/common";

import {
    flushNow,
    getTracked,
    isSnowflake,
    isTracked,
    isTrackedManually,
    loadRecord,
    logger,
    primeTracked,
    recordDelete,
    recordEdit,
    recordMessage,
    recordPresence,
    recordVoiceEvent,
    resetMemory,
    settings,
    setTracked,
    snapshotPresence,
    snapshotUser,
    snapshotVoice,
    subscribeTrackedChanges,
    VoiceEntry,
    voiceLocation
} from "./data";
import { openProfileLogs, ProfileLogsTab } from "./ProfileLogsModal";

interface PresenceUpdate {
    user?: { id: string; };
    status?: string;
    clientStatus?: Record<string, string>;
}

interface VoiceSnapshot {
    channelId: string | null;
    guildId?: string;
    sessionId?: string;
    selfMute: boolean;
    selfDeaf: boolean;
    serverMute: boolean;
    serverDeaf: boolean;
    video: boolean;
    stream: boolean;
    suppress: boolean;
}

type ToggleType = Exclude<VoiceEntry["type"], "join" | "leave" | "move">;

const ENTRY_KEY = "lowcord_profile_logs";
let generation = 0;
let running = false;

const previousVoiceStates = new Map<string, VoiceSnapshot>();
const voiceWriteQueues = new Map<string, Promise<void>>();
let unsubscribeTracked: (() => void) | null = null;

const isCurrent = (g: number) => running && g === generation;

function normalizeVoiceState(state: VoiceState): VoiceSnapshot {
    return {
        channelId: state.channelId ?? null,
        guildId: state.guildId,
        sessionId: state.sessionId ?? undefined,
        selfMute: !!state.selfMute,
        selfDeaf: !!state.selfDeaf,
        serverMute: !!state.mute,
        serverDeaf: !!state.deaf,
        video: !!state.selfVideo,
        stream: !!(state.selfStream ?? state.stream),
        suppress: !!state.suppress
    };
}

const emptyVoiceState = (): VoiceSnapshot => ({
    channelId: null, selfMute: false, selfDeaf: false, serverMute: false,
    serverDeaf: false, video: false, stream: false, suppress: false
});

function moveEntry(oldChannelId: string, newChannelId: string, guildId: string | undefined, time: number): VoiceEntry {
    const before = voiceLocation(oldChannelId, guildId);
    const after = voiceLocation(newChannelId, guildId);
    return {
        t: time,
        type: "move",
        guildId: after.guildId ?? before.guildId,
        guildName: after.guildName,
        channelId: newChannelId,
        channelName: after.channelName,
        oldChannelId,
        oldChannelName: before.channelName,
        newChannelId,
        newChannelName: after.channelName
    };
}

function enqueueVoiceEntries(userId: string, entries: VoiceEntry[]): void {
    if (!entries.length) return;
    const previous = voiceWriteQueues.get(userId) ?? Promise.resolve();
    // Une fois capturé, l'événement finit de s'écrire même si le plugin
    // s'arrête juste après : stop() attend ces files avant la sauvegarde.
    const queued = previous.catch(() => undefined).then(async () => {
        await loadRecord(userId);
        snapshotUser(userId);
        for (const entry of entries) recordVoiceEvent(userId, entry);
    });
    voiceWriteQueues.set(userId, queued);
    queued
        .catch(error => logger.error(`Historique vocal impossible pour ${userId}`, error))
        .finally(() => { if (voiceWriteQueues.get(userId) === queued) voiceWriteQueues.delete(userId); });
}

function trackedIds(): Set<string> {
    const ids = new Set(getTracked());
    if (settings.store.autoTrackFriends) for (const id of RelationshipStore.getFriendIDs()) ids.add(id);
    return ids;
}

function primeVoiceStates(): void {
    for (const id of trackedIds()) {
        try {
            const state = VoiceStateStore.getVoiceStateForUser(id);
            // Garder aussi « hors vocal » permet de reconnaître la toute
            // première entrée de notre compte (oldChannelId parfois faux).
            previousVoiceStates.set(id, state ? normalizeVoiceState(state) : emptyVoiceState());
        } catch (error) {
            logger.warn(`État vocal initial indisponible pour ${id}`, error);
        }
    }
}

function refreshTrackedVoiceStates(): void {
    for (const id of previousVoiceStates.keys()) if (!isTracked(id)) previousVoiceStates.delete(id);
    primeVoiceStates();
}

function onVoiceState(state: VoiceState): void {
    const { userId } = state;
    if (!userId) return;
    if (!isTracked(userId)) {
        previousVoiceStates.delete(userId);
        return;
    }

    const next = normalizeVoiceState(state);
    const previous = previousVoiceStates.get(userId);
    previousVoiceStates.set(userId, next);

    // Lots d'hydratation (chargement d'un serveur) : pas un vrai changement.
    if (!("oldChannelId" in state) || !settings.store.logVoiceActivity) return;

    // Pour notre propre compte Discord renvoie parfois le nouveau salon dans
    // oldChannelId : l'état mémorisé est alors la seule source fiable.
    const isMe = userId === UserStore.getCurrentUser()?.id;
    const oldChannelId = isMe && previous ? previous.channelId : state.oldChannelId ?? previous?.channelId ?? null;
    const newChannelId = next.channelId;
    const time = Date.now();
    const entries: VoiceEntry[] = [];

    if (oldChannelId !== newChannelId) {
        if (!oldChannelId && newChannelId) entries.push({ t: time, type: "join", ...voiceLocation(newChannelId, next.guildId) });
        else if (oldChannelId && !newChannelId) entries.push({ t: time, type: "leave", ...voiceLocation(oldChannelId, previous?.guildId ?? next.guildId) });
        else if (oldChannelId && newChannelId) entries.push(moveEntry(oldChannelId, newChannelId, next.guildId ?? previous?.guildId, time));
    }

    // Déplacement et arrêt du stream peuvent arriver ensemble : les boutons
    // sont comparés à part, et seulement dans la même session vocale.
    if (
        previous?.channelId && newChannelId
        && (!previous.sessionId || !next.sessionId || previous.sessionId === next.sessionId)
    ) {
        const push = (type: ToggleType, enabled: boolean) =>
            entries.push({ t: time, type, enabled, ...voiceLocation(newChannelId, next.guildId) });

        const muteChanged = previous.selfMute !== next.selfMute;
        const deafChanged = previous.selfDeaf !== next.selfDeaf;
        if (deafChanged) push("self_deaf", next.selfDeaf);
        if (muteChanged && !(deafChanged && next.selfMute === next.selfDeaf)) push("self_mute", next.selfMute);

        const sMuteChanged = previous.serverMute !== next.serverMute;
        const sDeafChanged = previous.serverDeaf !== next.serverDeaf;
        if (sDeafChanged) push("server_deaf", next.serverDeaf);
        if (sMuteChanged && !(sDeafChanged && next.serverMute === next.serverDeaf)) push("server_mute", next.serverMute);

        if (previous.stream !== next.stream) push("stream", next.stream);
        if (previous.video !== next.video) push("video", next.video);
        if (previous.suppress !== next.suppress) push("stage_suppress", next.suppress);
    }

    enqueueVoiceEntries(userId, entries);
}

function EyeIcon({ width = 24, height = 24, className }: IconProps) {
    return (
        <svg className={className} width={width} height={height} viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5zm0 12.5a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z" />
        </svg>
    );
}

export function toggleTracked(id: string): void {
    if (isTrackedManually(id)) {
        setTracked(getTracked().filter(x => x !== id));
        return;
    }
    const g = generation;
    setTracked([...getTracked(), id]);
    void loadRecord(id, () => isCurrent(g)).then(() => {
        if (!isCurrent(g)) return;
        snapshotUser(id, () => isCurrent(g));
        snapshotPresence(id, () => isCurrent(g));
        snapshotVoice(id, () => isCurrent(g));
    });
}

/** Bouton œil en haut de la carte de profil (à gauche de « ajouter en ami »). */
function ProfileEyeButton({ user }: { user?: { id?: string; bot?: boolean; }; }) {
    const id = user?.id;
    if (!isSnowflake(id) || id === UserStore.getCurrentUser()?.id) return null;
    return (
        <Tooltip text={t("plog.eye")}>
            {tp => (
                <button
                    {...tp}
                    type="button"
                    className="lc-plog-eye"
                    aria-label={t("plog.eye")}
                    onClick={e => { e.stopPropagation(); openProfileLogs(id); }}
                >
                    <EyeIcon width={18} height={18} />
                </button>
            )}
        </Tooltip>
    );
}

const userContextPatch: NavContextMenuPatchCallback = (children, { user }) => {
    const id = user?.id;
    if (!isSnowflake(id)) return;
    children.push(
        <Menu.MenuItem id="lc-plog" label={t("plog.title")} icon={EyeIcon}>
            <Menu.MenuItem id="lc-plog-open" label={t("plog.menuOpen")} action={() => openProfileLogs(id)} />
            <Menu.MenuItem
                id="lc-plog-toggle"
                label={isTrackedManually(id) ? t("plog.untrack") : t("plog.track")}
                action={() => toggleTracked(id)}
            />
        </Menu.MenuItem>
    );
};

export default definePlugin({
    name: "ProfileLogs",
    description: "Keeps, locally, the status, messages, names, avatars and voice activity of the people you track. Right-click someone → Profile logs.",
    authors: [],
    tags: ["Friends", "Utility"],
    settings,

    patches: [
        {
            // Carte de profil (popout) : rangée de boutons sur la bannière.
            find: "shouldShowTooltip:null===",
            replacement: {
                match: /children:\[(?=\(0,\i\.jsx\)\(\i,\{shouldShowTooltip:null===\i\.interactionType,user:(\i))/,
                replace: "children:[$self.renderEye($1),"
            }
        },
        {
            // Profil sur le côté d'un MP : même rangée de boutons.
            find: '"user-profile-sidebar-redesign"',
            replacement: {
                // themeType présent sur Canary, absent sur stable : facultatif.
                match: /children:\[(?=\(0,\i\.jsx\)\(\i\.\i,\{user:(\i)(?:,themeType:\i\.\i\.SIDEBAR)?\}\),\i\.bot\?)/,
                replace: "children:[$self.renderEye($1),"
            }
        }
    ],

    renderEye(user: { id?: string; }) {
        return <ProfileEyeButton key="lc-plog-eye" user={user} />;
    },

    contextMenus: {
        "user-context": userContextPatch
    },

    flux: {
        CONNECTION_OPEN() {
            const g = ++generation;
            previousVoiceStates.clear();
            primeVoiceStates();
            void primeTracked(() => isCurrent(g)).catch(error => logger.error("Chargement impossible", error));
        },
        async PRESENCE_UPDATES({ updates }: { updates?: PresenceUpdate[]; }) {
            const g = generation;
            for (const upd of updates ?? []) {
                const id = upd.user?.id;
                if (!id || !isTracked(id)) continue;
                // Disque lu avant toute écriture : sinon on écraserait l'historique.
                await loadRecord(id, () => isCurrent(g));
                if (!isCurrent(g)) return;
                recordPresence(id, upd.status ?? "offline", Object.keys(upd.clientStatus ?? {}));
                snapshotUser(id, () => isCurrent(g));
            }
        },
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates?: VoiceState[]; }) {
            for (const state of voiceStates ?? []) {
                try { onVoiceState(state); } catch (e) { logger.error("Événement vocal", e); }
            }
        },
        async MESSAGE_CREATE({ message, optimistic }: { message?: any; optimistic?: boolean; }) {
            // Écho local optimiste : id provisoire, média pas encore en ligne.
            if (optimistic || message?.state === "SENDING") return;
            const id = message?.author?.id;
            if (!id || !isTracked(id)) return;
            const g = generation;
            await loadRecord(id, () => isCurrent(g));
            if (!isCurrent(g)) return;
            snapshotUser(id, () => isCurrent(g));
            recordMessage(id, message);
        },
        MESSAGE_UPDATE({ message }: { message?: any; }) {
            if (typeof message?.id !== "string" || typeof message.content !== "string") return;
            if (message.author?.id && !isTracked(message.author.id)) return;
            recordEdit(message.id, message.content);
        },
        MESSAGE_DELETE({ id }: { id?: string; }) {
            if (typeof id === "string") recordDelete([id]);
        },
        MESSAGE_DELETE_BULK({ ids }: { ids?: string[]; }) {
            if (Array.isArray(ids)) recordDelete(ids);
        },
        RELATIONSHIP_ADD() { if (settings.store.autoTrackFriends) refreshTrackedVoiceStates(); },
        RELATIONSHIP_UPDATE() { if (settings.store.autoTrackFriends) refreshTrackedVoiceStates(); },
        RELATIONSHIP_REMOVE() { if (settings.store.autoTrackFriends) refreshTrackedVoiceStates(); }
    },

    start() {
        const g = ++generation;
        running = true;
        previousVoiceStates.clear();

        unsubscribeTracked?.();
        unsubscribeTracked = subscribeTrackedChanges(refreshTrackedVoiceStates);
        primeVoiceStates();

        void primeTracked(() => isCurrent(g)).catch(error => {
            if (isCurrent(g)) logger.error("Préchargement impossible", error);
        });

        if (!settingsPlugin.customEntries.some(e => e.key === ENTRY_KEY)) {
            settingsPlugin.customEntries.push({
                key: ENTRY_KEY,
                title: t("plog.title"),
                panelTitle: t("plog.title"),
                Component: ProfileLogsTab,
                Icon: EyeIcon
            });
        }
    },

    stop() {
        running = false;
        generation++;
        unsubscribeTracked?.();
        unsubscribeTracked = null;
        previousVoiceStates.clear();
        const idx = settingsPlugin.customEntries.findIndex(e => e.key === ENTRY_KEY);
        if (idx !== -1) settingsPlugin.customEntries.splice(idx, 1);

        const pending = [...new Set(voiceWriteQueues.values())];
        void Promise.allSettled(pending)
            .then(() => flushNow())
            .then(() => { if (!running) resetMemory(); })
            .catch(error => logger.error("Sauvegarde finale impossible", error));
    }
});
