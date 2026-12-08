/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { getLang, I18nKey, t, useLang } from "@lowcord/i18n";
import {
    Alerts,
    GuildMemberStore,
    GuildStore,
    Modal,
    NavigationRouter,
    openModal,
    React,
    RelationshipStore,
    SnowflakeUtils,
    Tooltip,
    UserStore,
    useState
} from "@webpack/common";

import { avatarUrl, capturer, chargerImages, subscribeAvatarImages } from "./avatars";
import {
    AvatarEntry,
    clearRecord,
    getRecord,
    getTracked,
    isHttpUrl,
    isTrackedManually,
    loadRecord,
    marquerAvatarPerdu,
    MessageEntry,
    NameEntry,
    PresenceEntry,
    ProfileRecord,
    settings,
    setTracked,
    snapshotPresence,
    snapshotUser,
    snapshotVoice,
    subscribeRecord,
    subscribeTrackedChanges,
    VoiceEntry
} from "./data";

const STATUS_COLOR: Record<string, string> = {
    online: "#23a55a",
    idle: "#f0b232",
    dnd: "#f23f43",
    offline: "#80848e",
    invisible: "#80848e"
};

const JS_DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // lundi → dimanche
const IMG_RE = /\.(png|jpe?g|gif|webp|bmp)(\?|$)/i;
const VID_RE = /\.(mp4|webm|mov|mkv)(\?|$)/i;
/** Seuls les médias de Discord sont affichés en aperçu (pas de pixel espion). */
const DISCORD_MEDIA = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//i;

const locale = () => getLang() === "en" ? "en-GB" : "fr-FR";
const days = () => t("plog.days").split(",");

function fmt(time: number): string {
    return new Date(time).toLocaleString(locale(), {
        day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
    });
}

function fmtDate(time: number): string {
    return new Date(time).toLocaleDateString(locale(), { day: "2-digit", month: "long", year: "numeric" });
}

function displayName(userId: string): string {
    const u = UserStore.getUser(userId) as { username?: string; globalName?: string | null; } | undefined;
    return u?.globalName || u?.username || userId;
}

function mutualGuilds(userId: string): string[] {
    const out: string[] = [];
    const guilds = GuildStore.getGuilds();
    for (const id in guilds) {
        if (GuildMemberStore.isMember(id, userId)) out.push(guilds[id].name);
    }
    return out;
}

/** 7 jours × 24 h : heures passées en ligne (hors « hors ligne »). */
function buildHeatmap(presence: PresenceEntry[]): { grid: number[][]; max: number; } {
    const grid = JS_DAY_ORDER.map(() => new Array<number>(24).fill(0));
    const HOUR = 3_600_000;
    const now = Date.now();
    for (let i = 0; i < presence.length; i++) {
        const cur = presence[i];
        if (cur.status === "offline" || cur.status === "invisible") continue;
        // Plafond de 12 h : un statut jamais refermé (Discord fermé) ne doit
        // pas remplir toute la grille.
        const end = Math.min(presence[i + 1]?.t ?? now, cur.t + 12 * HOUR);
        for (let time = cur.t; time < end; time += HOUR) {
            const d = new Date(time);
            grid[JS_DAY_ORDER.indexOf(d.getDay())][d.getHours()]++;
        }
    }
    let max = 0;
    for (const row of grid) for (const v of row) if (v > max) max = v;
    return { grid, max };
}

function Section({ title, children }: { title: string; children: React.ReactNode; }) {
    return (
        <section className="lc-plog-section">
            <Heading tag="h3">{title}</Heading>
            {children}
        </section>
    );
}

const Muted = ({ children }: { children: React.ReactNode; }) => <Paragraph className="lc-plog-muted">{children}</Paragraph>;

function Heatmap({ presence }: { presence: PresenceEntry[]; }) {
    const { grid, max } = React.useMemo(() => buildHeatmap(presence), [presence]);
    if (max === 0) return <Muted>{t("plog.heatmapEmpty")}</Muted>;
    const dayNames = days();

    return (
        <div className="lc-plog-heatmap">
            <div className="lc-plog-heatmap-row">
                <span />
                {Array.from({ length: 24 }, (_, h) => (
                    <span key={h} className="lc-plog-heatmap-hour">{h % 6 === 0 ? h : ""}</span>
                ))}
            </div>
            {grid.map((row, r) => (
                <div className="lc-plog-heatmap-row" key={r}>
                    <span className="lc-plog-heatmap-day">{dayNames[r]}</span>
                    {row.map((v, h) => (
                        <Tooltip text={t("plog.heatmapCell", { day: dayNames[r], h, n: v })} key={h}>
                            {tp => (
                                <span
                                    {...tp}
                                    className="lc-plog-heatmap-cell"
                                    style={v ? { opacity: 0.15 + 0.85 * (v / max) } : undefined}
                                    data-on={v ? "" : undefined}
                                />
                            )}
                        </Tooltip>
                    ))}
                </div>
            ))}
        </div>
    );
}

function NameHistory({ names }: { names: NameEntry[]; }) {
    if (!names.length) return <Muted>{t("plog.namesEmpty")}</Muted>;
    return (
        <div className="lc-plog-list">
            {[...names].reverse().map((n, i) => (
                <div className="lc-plog-row" key={i}>
                    <span className="lc-plog-mono">{n.globalName ? `${n.globalName} (@${n.username})` : `@${n.username}`}</span>
                    <span className="lc-plog-muted">{fmt(n.t)}</span>
                </div>
            ))}
        </div>
    );
}

function AvatarHistory({ userId, avatars }: { userId: string; avatars: AvatarEntry[]; }) {
    // Images gardées en local : le lien du CDN meurt dès que l'avatar change.
    const [images, setImages] = useState<Map<string, string>>(() => new Map());
    const [echecs, setEchecs] = useState<Set<string>>(() => new Set());
    const hashesKey = avatars.map(a => `${a.avatar}:${a.perdu ? 1 : 0}`).join();

    React.useEffect(() => {
        let vivant = true;
        const unsubscribe = subscribeAvatarImages(userId, (hash, image) => {
            if (!vivant) return;
            setImages(prev => {
                const next = new Map(prev);
                if (image) next.set(hash, image);
                else next.delete(hash);
                return next;
            });
        });
        (async () => {
            const hashes = avatars.map(a => a.avatar).filter((h): h is string => !!h);
            const connues = await chargerImages(userId, hashes);
            if (!vivant) return;
            setImages(new Map(connues));

            // Rattrapage des entrées sans image : on récupère celles encore en
            // ligne, les autres sont marquées perdues (pas de nouvel essai).
            const tentes = new Set<string>();
            for (const a of avatars) {
                const hash = a.avatar;
                if (!hash || a.perdu || connues.has(hash) || tentes.has(hash)) continue;
                tentes.add(hash);
                const image = await capturer(userId, hash);
                if (!vivant) return;
                if (image) setImages(m => new Map(m).set(hash, image));
                else marquerAvatarPerdu(userId, hash);
            }
        })().catch(() => { /* affichage seulement */ });
        return () => { vivant = false; unsubscribe(); };
    }, [userId, hashesKey]);

    if (!avatars.length) return <Muted>{t("plog.avatarsEmpty")}</Muted>;

    return (
        <div className="lc-plog-avatars">
            {[...avatars].reverse().map((a, i) => {
                const hash = a.avatar;
                const gardee = hash ? images.get(hash) : undefined;
                if (!gardee && hash && (a.perdu || echecs.has(hash))) {
                    return (
                        <Tooltip text={t("plog.avatarLost", { date: fmt(a.t) })} key={i}>
                            {tp => <span {...tp} className="lc-plog-avatar lc-plog-avatar-lost">?</span>}
                        </Tooltip>
                    );
                }
                return (
                    <Tooltip text={fmt(a.t)} key={i}>
                        {tp => (
                            <img
                                {...tp}
                                className="lc-plog-avatar"
                                src={gardee ?? avatarUrl(userId, hash)}
                                alt=""
                                onError={() => { if (hash) setEchecs(s => new Set(s).add(hash)); }}
                            />
                        )}
                    </Tooltip>
                );
            })}
        </div>
    );
}

function jumpToMessage(m: MessageEntry): void {
    if (!m.channelId) return;
    NavigationRouter.transitionTo(`/channels/${m.guildId ?? "@me"}/${m.channelId}/${m.id}`);
}

function MessageHistory({ messages }: { messages: MessageEntry[]; }) {
    if (!messages.length) return <Muted>{t("plog.messagesEmpty")}</Muted>;
    return (
        <div className="lc-plog-msglist">
            {messages.slice(-150).reverse().map(m => {
                const media = m.attachments.filter(isHttpUrl);
                return (
                    <div className="lc-plog-msg" key={m.id}>
                        <div className="lc-plog-msg-head">
                            <span className="lc-plog-muted">{fmt(m.t)}</span>
                            {m.edits?.length ? <span className="lc-plog-tag">{t("plog.edited")}</span> : null}
                            {m.deleted && <span className="lc-plog-tag lc-plog-tag-red">{t("plog.deleted")}</span>}
                            {!m.deleted && <span className="lc-plog-jump" role="button" onClick={() => jumpToMessage(m)}>{t("plog.jump")}</span>}
                        </div>
                        {m.edits?.map((old, i) => <div className="lc-plog-msg-old" key={i}>{old}</div>)}
                        {m.content && <div className="lc-plog-msg-content">{m.content}</div>}
                        {media.length > 0 && (
                            <div className="lc-plog-msg-media">
                                {media.map((url, j) => (
                                    <a href={url} target="_blank" rel="noreferrer noopener" key={j} className="lc-plog-media-link">
                                        {IMG_RE.test(url) && DISCORD_MEDIA.test(url)
                                            ? <img className="lc-plog-thumb" src={url} alt="" loading="lazy" />
                                            : <span className="lc-plog-file">{VID_RE.test(url) ? t("plog.video") : t("plog.file")}</span>}
                                    </a>
                                ))}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

const statusLabel = (status: string) => {
    const k = `plog.st.${status}` as I18nKey;
    const label = t(k);
    return label === undefined || label === k ? status : label;
};

function PresenceTimeline({ presence }: { presence: PresenceEntry[]; }) {
    if (!presence.length) return <Muted>{t("plog.statusesEmpty")}</Muted>;
    return (
        <div className="lc-plog-list">
            {presence.slice(-40).reverse().map((p, i) => (
                <div className="lc-plog-row" key={i}>
                    <span>
                        <span className="lc-plog-dot" style={{ backgroundColor: STATUS_COLOR[p.status] ?? "#80848e" }} />
                        {statusLabel(p.status)}
                        {p.platforms.length > 0 && <span className="lc-plog-muted"> · {p.platforms.join(", ")}</span>}
                    </span>
                    <span className="lc-plog-muted">{fmt(p.t)}</span>
                </div>
            ))}
        </div>
    );
}

const VOICE_ICON: Record<VoiceEntry["type"], string> = {
    join: "🔊", leave: "↩️", move: "↔️", self_mute: "🎙️", self_deaf: "🎧",
    server_mute: "🛡️", server_deaf: "🛡️", stream: "🖥️", video: "📷", stage_suppress: "🎭"
};

function voiceLabel(entry: VoiceEntry): string {
    if (entry.type === "join" || entry.type === "leave" || entry.type === "move") return t(`plog.v.${entry.type}`);
    return t(`plog.v.${entry.type}.${entry.enabled ? "on" : "off"}` as I18nKey);
}

function voiceLocationLabel(entry: VoiceEntry): string {
    const guild = entry.guildName ?? (entry.guildId ? t("plog.v.server", { id: entry.guildId }) : t("plog.v.dm"));
    const unknown = t("plog.v.unknownChannel");
    if (entry.type === "move") {
        const before = entry.oldChannelName ?? entry.oldChannelId ?? unknown;
        const after = entry.newChannelName ?? entry.channelName ?? entry.newChannelId ?? unknown;
        return `${guild} · ${before} → ${after}`;
    }
    return `${guild} · ${entry.channelName ?? entry.channelId ?? unknown}`;
}

function VoiceHistory({ voice }: { voice: VoiceEntry[]; }) {
    if (!voice.length) return <Muted>{t("plog.voiceEmpty")}</Muted>;
    return (
        <div className="lc-plog-list lc-plog-voice-list">
            {voice.slice(-200).reverse().map((entry, i) => (
                <div className="lc-plog-row" key={`${entry.t}-${entry.type}-${i}`}>
                    <span className="lc-plog-voice-main">
                        <span>{VOICE_ICON[entry.type] ?? "•"} {voiceLabel(entry)}</span>
                        <span className="lc-plog-muted">{voiceLocationLabel(entry)}</span>
                    </span>
                    <span className="lc-plog-muted lc-plog-nowrap">{fmt(entry.t)}</span>
                </div>
            ))}
        </div>
    );
}

function useTracked(): string[] {
    const [ids, setIds] = useState(getTracked);
    React.useEffect(() => subscribeTrackedChanges(setIds), []);
    return ids;
}

function confirmClear(userId: string, onDone?: () => void): void {
    Alerts.show({
        title: t("plog.clear"),
        body: t("plog.clearConfirm", { name: displayName(userId) }),
        confirmText: t("plog.clear"),
        cancelText: t("plog.cancel"),
        confirmColor: "red",
        async onConfirm() {
            await clearRecord(userId);
            onDone?.();
        }
    });
}

function ProfileLogsContent({ userId }: { userId: string; }) {
    useLang();
    const [rec, setRec] = useState<ProfileRecord>(() => ({ ...getRecord(userId) }));
    const tracked = useTracked().includes(userId);

    React.useEffect(() => {
        let alive = true;
        const unsubscribe = subscribeRecord(userId, () => { if (alive) setRec({ ...getRecord(userId) }); });
        void loadRecord(userId).then(() => {
            if (!alive) return;
            // Ouvrir la fiche d'une personne non suivie ne doit rien écrire.
            if (isTrackedManually(userId) || (settings.store.autoTrackFriends && RelationshipStore.isFriend(userId))) {
                snapshotUser(userId);
                snapshotPresence(userId);
                snapshotVoice(userId);
            }
            setRec({ ...getRecord(userId) });
        });
        return () => { alive = false; unsubscribe(); };
    }, [userId]);

    const user = UserStore.getUser(userId) as { username?: string; globalName?: string | null; } | undefined;
    const mutuals = React.useMemo(() => mutualGuilds(userId), [userId]);

    function toggle() {
        const list = getTracked();
        setTracked(tracked ? list.filter(id => id !== userId) : [...list, userId]);
        if (!tracked) {
            snapshotUser(userId);
            snapshotPresence(userId);
            snapshotVoice(userId);
        }
    }

    return (
        <div className="lc-plog-modal">
            <Section title={t("plog.account")}>
                <div className="lc-plog-list">
                    <div className="lc-plog-row">
                        <span>{t("plog.currentName")}</span>
                        <span className="lc-plog-mono">{user?.globalName ? `${user.globalName} (@${user.username})` : `@${user?.username ?? "?"}`}</span>
                    </div>
                    <div className="lc-plog-row">
                        <span>{t("plog.id")}</span>
                        <span className="lc-plog-mono">{userId}</span>
                    </div>
                    <div className="lc-plog-row">
                        <span>{t("plog.created")}</span>
                        <span>{fmtDate(SnowflakeUtils.extractTimestamp(userId))}</span>
                    </div>
                    <div className="lc-plog-row">
                        <span>{t("plog.mutuals")}</span>
                        <span>{mutuals.length}</span>
                    </div>
                </div>
                {mutuals.length > 0 && <Muted>{mutuals.join(" · ")}</Muted>}
            </Section>

            <Section title={t("plog.heatmap")}>
                <Heatmap presence={rec.presence} />
            </Section>

            <Section title={t("plog.voice", { n: rec.voice.length })}>
                <VoiceHistory voice={rec.voice} />
                <Muted>{t("plog.voiceNote")}</Muted>
            </Section>

            <Section title={t("plog.messages", { n: rec.messages.length })}>
                <MessageHistory messages={rec.messages} />
                <Muted>{t("plog.messagesNote")}</Muted>
            </Section>

            <Section title={t("plog.statuses")}>
                <PresenceTimeline presence={rec.presence} />
            </Section>

            <Section title={t("plog.names")}>
                <NameHistory names={rec.names} />
            </Section>

            <Section title={t("plog.avatars")}>
                <AvatarHistory userId={userId} avatars={rec.avatars} />
                <Muted>{t("plog.avatarsNote")}</Muted>
            </Section>

            <div className="lc-plog-actions">
                <Button size="small" variant={tracked ? "dangerPrimary" : "positive"} onClick={toggle}>
                    {tracked ? t("plog.untrack") : t("plog.track")}
                </Button>
                <Button size="small" variant="dangerSecondary" onClick={() => confirmClear(userId)}>
                    {t("plog.clear")}
                </Button>
            </div>
        </div>
    );
}

export function openProfileLogs(userId: string): void {
    openModal(props => (
        <Modal {...props} size="md" title={`${t("plog.title")} · ${displayName(userId)}`}>
            <ProfileLogsContent userId={userId} />
        </Modal>
    ));
}

export function ProfileLogsTab() {
    useLang();
    const tracked = useTracked();

    return (
        <div className="lc-plog-tab">
            <Paragraph className="lc-plog-intro">{t("plog.intro")}</Paragraph>
            {tracked.length === 0
                ? <Muted>{t("plog.none")}</Muted>
                : (
                    <div className="lc-plog-list">
                        {tracked.map(id => (
                            <div className="lc-plog-row" key={id}>
                                <span className="lc-plog-who">
                                    <img className="lc-plog-who-avatar" src={avatarUrl(id, (UserStore.getUser(id) as any)?.avatar ?? null, 32)} alt="" />
                                    <span className="lc-plog-mono">{displayName(id)}</span>
                                </span>
                                <span className="lc-plog-tab-actions">
                                    <Button size="small" onClick={() => openProfileLogs(id)}>{t("plog.view")}</Button>
                                    <Button size="small" variant="dangerSecondary" onClick={() => setTracked(tracked.filter(x => x !== id))}>
                                        {t("plog.remove")}
                                    </Button>
                                </span>
                            </div>
                        ))}
                    </div>
                )}
        </div>
    );
}
