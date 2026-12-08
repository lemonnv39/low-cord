/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { getLang, I18nKey, t, useLang } from "@lowcord/i18n";
import { copyToClipboard } from "@utils/clipboard";
import {
    Alerts,
    GuildMemberStore,
    GuildStore,
    Modal,
    NavigationRouter,
    openModal,
    PresenceStore,
    React,
    RelationshipStore,
    showToast,
    SnowflakeUtils,
    Tooltip,
    UserStore,
    useState,
    useStateFromStores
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

const HOUR = 3_600_000;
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

function fmtDuration(ms: number): string {
    const min = Math.round(ms / 60_000);
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    return h < 48 ? `${h} h ${String(min % 60).padStart(2, "0")}` : `${Math.round(h / 24)} j`;
}

type LiteUser = { username?: string; globalName?: string | null; avatar?: string | null; } | undefined;
const getUser = (id: string) => UserStore.getUser(id) as LiteUser;

function displayName(userId: string): string {
    const u = getUser(userId);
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

const statusLabel = (status: string) => {
    const k = `plog.st.${status}` as I18nKey;
    const label = t(k);
    return label === undefined || label === k ? status : label;
};

/* ---------- calculs ---------- */

/** 7 jours × 24 h : nombre d'heures passées en ligne à ce créneau. */
function buildHeatmap(presence: PresenceEntry[]): { grid: number[][]; max: number; } {
    const grid = JS_DAY_ORDER.map(() => new Array<number>(24).fill(0));
    const now = Date.now();
    for (let i = 0; i < presence.length; i++) {
        const cur = presence[i];
        if (cur.status === "offline" || cur.status === "invisible") continue;
        // Plafond de 12 h : un statut jamais refermé (Discord fermé de notre
        // côté) ne doit pas remplir toute la grille.
        const end = Math.min(presence[i + 1]?.t ?? now, cur.t + 12 * HOUR);
        // On compte chaque créneau horaire touché, pas des blocs d'une heure
        // décalés : 10h50 → 11h10 marque bien 10h ET 11h.
        for (let slot = Math.floor(cur.t / HOUR) * HOUR; slot < end; slot += HOUR) {
            const d = new Date(slot);
            grid[JS_DAY_ORDER.indexOf(d.getDay())][d.getHours()]++;
        }
    }
    let max = 0;
    for (const row of grid) for (const v of row) if (v > max) max = v;
    return { grid, max };
}

/** Temps passé en vocal, d'après les arrivées / départs notés. */
function voiceTime(voice: VoiceEntry[]): number {
    let total = 0;
    let since: number | null = null;
    for (const e of voice) {
        if (e.type === "join") since = e.t;
        else if (e.type === "leave" && since != null) {
            total += Math.min(e.t - since, 24 * HOUR);
            since = null;
        }
    }
    return total;
}

function lastSeen(userId: string, presence: PresenceEntry[]): { online: boolean; t?: number; } {
    const now = PresenceStore.getStatus(userId);
    if (now && now !== "offline" && now !== "invisible") return { online: true };
    for (let i = presence.length - 1; i >= 0; i--) {
        if (presence[i].status === "offline" && i > 0) return { online: false, t: presence[i].t };
    }
    return { online: false };
}

/* ---------- petits blocs ---------- */

const Muted = ({ children }: { children: React.ReactNode; }) => <div className="lc-plog-muted lc-plog-empty">{children}</div>;

function Card({ title, extra, children }: { title?: string; extra?: React.ReactNode; children: React.ReactNode; }) {
    return (
        <section className="lc-plog-card">
            {title && (
                <div className="lc-plog-card-head">
                    <span className="lc-plog-card-title">{title}</span>
                    {extra}
                </div>
            )}
            {children}
        </section>
    );
}

function Stat({ label, value }: { label: string; value: React.ReactNode; }) {
    return (
        <div className="lc-plog-stat">
            <span className="lc-plog-stat-value">{value}</span>
            <span className="lc-plog-stat-label">{label}</span>
        </div>
    );
}

/* ---------- activité ---------- */

function Heatmap({ presence }: { presence: PresenceEntry[]; }) {
    const { grid, max } = React.useMemo(() => buildHeatmap(presence), [presence]);
    const dayNames = days();

    return (
        <div className="lc-plog-heatmap">
            <div className="lc-plog-heatmap-row lc-plog-heatmap-hours">
                <span />
                {Array.from({ length: 24 }, (_, h) => <span key={h}>{h % 3 === 0 ? h : ""}</span>)}
            </div>
            {grid.map((row, r) => (
                <div className="lc-plog-heatmap-row" key={r}>
                    <span className="lc-plog-heatmap-day">{dayNames[r]}</span>
                    {row.map((v, h) => (
                        <Tooltip
                            key={h}
                            text={v ? t("plog.heatmapCell", { day: dayNames[r], h, n: v }) : t("plog.heatmapNone", { day: dayNames[r], h })}
                        >
                            {tp => (
                                <span
                                    {...tp}
                                    className="lc-plog-heatmap-cell"
                                    data-level={v ? Math.min(4, Math.ceil((v / max) * 4)) : 0}
                                />
                            )}
                        </Tooltip>
                    ))}
                </div>
            ))}
            <div className="lc-plog-heatmap-legend">
                <span>{max ? t("plog.heatmapLegend") : t("plog.heatmapEmpty")}</span>
                <span className="lc-plog-heatmap-scale">
                    {[0, 1, 2, 3, 4].map(l => <span key={l} className="lc-plog-heatmap-cell" data-level={l} />)}
                </span>
            </div>
        </div>
    );
}

function PresenceTimeline({ presence }: { presence: PresenceEntry[]; }) {
    if (!presence.length) return <Muted>{t("plog.statusesEmpty")}</Muted>;
    return (
        <div className="lc-plog-list">
            {presence.slice(-60).reverse().map((p, i) => (
                <div className="lc-plog-row" key={i}>
                    <span className="lc-plog-row-main">
                        <span className="lc-plog-dot" style={{ backgroundColor: STATUS_COLOR[p.status] ?? "#80848e" }} />
                        {statusLabel(p.status)}
                        {p.platforms.length > 0 && <span className="lc-plog-chip">{p.platforms.join(" · ")}</span>}
                    </span>
                    <span className="lc-plog-time">{fmt(p.t)}</span>
                </div>
            ))}
        </div>
    );
}

/* ---------- vocal ---------- */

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
        <div className="lc-plog-list lc-plog-list-tall">
            {voice.slice(-300).reverse().map((entry, i) => (
                <div className="lc-plog-row" key={`${entry.t}-${entry.type}-${i}`} data-kind={entry.type}>
                    <span className="lc-plog-icon">{VOICE_ICON[entry.type] ?? "•"}</span>
                    <span className="lc-plog-row-text">
                        <span>{voiceLabel(entry)}</span>
                        <span className="lc-plog-muted">{voiceLocationLabel(entry)}</span>
                    </span>
                    <span className="lc-plog-time">{fmt(entry.t)}</span>
                </div>
            ))}
        </div>
    );
}

/* ---------- messages ---------- */

function jumpToMessage(m: MessageEntry): void {
    if (!m.channelId) return;
    NavigationRouter.transitionTo(`/channels/${m.guildId ?? "@me"}/${m.channelId}/${m.id}`);
}

function messagePlace(m: MessageEntry): string {
    if (!m.guildId) return t("plog.v.dm");
    return GuildStore.getGuild(m.guildId)?.name ?? t("plog.v.server", { id: m.guildId });
}

function MessageHistory({ messages }: { messages: MessageEntry[]; }) {
    const [query, setQuery] = useState("");
    const list = React.useMemo(() => {
        const q = query.trim().toLowerCase();
        const all = messages.slice().reverse();
        return (q ? all.filter(m => m.content.toLowerCase().includes(q)) : all).slice(0, 200);
    }, [messages, query]);

    if (!messages.length) return <Muted>{t("plog.messagesEmpty")}</Muted>;
    return (
        <>
            <input
                className="lc-plog-search"
                placeholder={t("plog.search")}
                value={query}
                onChange={e => setQuery(e.currentTarget.value)}
                spellCheck={false}
            />
            <div className="lc-plog-msglist">
                {list.length === 0 && <Muted>{t("plog.searchNone")}</Muted>}
                {list.map(m => {
                    const media = m.attachments.filter(isHttpUrl);
                    return (
                        <div className="lc-plog-msg" key={m.id} data-deleted={m.deleted ? "" : undefined}>
                            <div className="lc-plog-msg-head">
                                <span className="lc-plog-muted">{messagePlace(m)}</span>
                                <span className="lc-plog-time">{fmt(m.t)}</span>
                                {m.edits?.length ? <span className="lc-plog-tag">{t("plog.edited")}</span> : null}
                                {m.deleted && <span className="lc-plog-tag lc-plog-tag-red">{t("plog.deleted")}</span>}
                                {!m.deleted && <button className="lc-plog-jump" onClick={() => jumpToMessage(m)}>{t("plog.jump")}</button>}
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
        </>
    );
}

/* ---------- profil ---------- */

function NameHistory({ names }: { names: NameEntry[]; }) {
    if (!names.length) return <Muted>{t("plog.namesEmpty")}</Muted>;
    return (
        <div className="lc-plog-list">
            {[...names].reverse().map((n, i) => (
                <div className="lc-plog-row" key={i}>
                    <span className="lc-plog-row-text">
                        <span>{n.globalName || n.username}</span>
                        <span className="lc-plog-muted">@{n.username}</span>
                    </span>
                    <span className="lc-plog-time">{fmt(n.t)}</span>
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
                const lost = !gardee && !!hash && (a.perdu || echecs.has(hash));
                return (
                    <Tooltip text={lost ? t("plog.avatarLost", { date: fmt(a.t) }) : fmt(a.t)} key={i}>
                        {tp => lost
                            ? <span {...tp} className="lc-plog-avatar lc-plog-avatar-lost">?</span>
                            : (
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

/* ---------- fenêtre ---------- */

function useTracked(): string[] {
    const [ids, setIds] = useState(getTracked);
    React.useEffect(() => subscribeTrackedChanges(setIds), []);
    return ids;
}

function confirmClear(userId: string): void {
    Alerts.show({
        title: t("plog.clear"),
        body: t("plog.clearConfirm", { name: displayName(userId) }),
        confirmText: t("plog.clear"),
        cancelText: t("plog.cancel"),
        confirmColor: "red",
        async onConfirm() {
            await clearRecord(userId);
        }
    });
}

type TabId = "activity" | "voice" | "messages" | "profile";

function Header({ userId, rec, tracked, onToggle }: { userId: string; rec: ProfileRecord; tracked: boolean; onToggle(): void; }) {
    const user = getUser(userId);
    const status = useStateFromStores([PresenceStore], () => PresenceStore.getStatus(userId) ?? "offline");
    const mutuals = React.useMemo(() => mutualGuilds(userId), [userId]);

    return (
        <div className="lc-plog-header">
            <div className="lc-plog-header-avatar">
                <img src={avatarUrl(userId, user?.avatar ?? null, 128)} alt="" />
                <Tooltip text={statusLabel(status)}>
                    {tp => <span {...tp} className="lc-plog-header-status" style={{ backgroundColor: STATUS_COLOR[status] ?? "#80848e" }} />}
                </Tooltip>
            </div>
            <div className="lc-plog-header-info">
                <div className="lc-plog-header-name">
                    {user?.globalName || user?.username || userId}
                    {tracked && <span className="lc-plog-badge">{t("plog.trackedBadge")}</span>}
                </div>
                <div className="lc-plog-muted">@{user?.username ?? "?"}</div>
                <div className="lc-plog-chips">
                    <Tooltip text={t("plog.copyId")}>
                        {tp => (
                            <button
                                {...tp}
                                className="lc-plog-chip lc-plog-chip-btn"
                                onClick={() => copyToClipboard(userId).then(() => showToast({ text: t("plog.copied"), variant: "success" }))}
                            >
                                {userId}
                            </button>
                        )}
                    </Tooltip>
                    <span className="lc-plog-chip">{t("plog.created", { date: fmtDate(SnowflakeUtils.extractTimestamp(userId)) })}</span>
                    <Tooltip text={mutuals.join(" · ") || t("plog.noMutuals")}>
                        {tp => <span {...tp} className="lc-plog-chip">{t("plog.mutuals", { n: mutuals.length })}</span>}
                    </Tooltip>
                </div>
            </div>
            <div className="lc-plog-header-actions">
                <Button size="small" variant={tracked ? "secondary" : "positive"} onClick={onToggle}>
                    {tracked ? t("plog.untrack") : t("plog.track")}
                </Button>
                <Button size="small" variant="dangerSecondary" onClick={() => confirmClear(userId)}>
                    {t("plog.clear")}
                </Button>
            </div>
        </div>
    );
}

function Stats({ userId, rec }: { userId: string; rec: ProfileRecord; }) {
    const seen = lastSeen(userId, rec.presence);
    const vt = React.useMemo(() => voiceTime(rec.voice), [rec.voice]);
    return (
        <div className="lc-plog-stats">
            <Stat label={t("plog.stat.lastSeen")} value={seen.online ? t("plog.onlineNow") : seen.t ? fmt(seen.t) : "—"} />
            <Stat label={t("plog.stat.messages")} value={rec.messages.length.toLocaleString(locale())} />
            <Stat label={t("plog.stat.voice")} value={rec.voice.length.toLocaleString(locale())} />
            <Stat label={t("plog.stat.voiceTime")} value={vt ? fmtDuration(vt) : "—"} />
        </div>
    );
}

function ProfileLogsContent({ userId }: { userId: string; }) {
    useLang();
    const [rec, setRec] = useState<ProfileRecord>(() => ({ ...getRecord(userId) }));
    const [tab, setTab] = useState<TabId>("activity");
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

    function toggle() {
        const list = getTracked();
        setTracked(tracked ? list.filter(id => id !== userId) : [...list, userId]);
        if (!tracked) {
            snapshotUser(userId);
            snapshotPresence(userId);
            snapshotVoice(userId);
        }
    }

    const tabs: { id: TabId; label: string; }[] = [
        { id: "activity", label: t("plog.tab.activity") },
        { id: "voice", label: `${t("plog.tab.voice")} · ${rec.voice.length}` },
        { id: "messages", label: `${t("plog.tab.messages")} · ${rec.messages.length}` },
        { id: "profile", label: t("plog.tab.profile") }
    ];

    return (
        <div className="lc-plog-modal">
            <Header userId={userId} rec={rec} tracked={tracked} onToggle={toggle} />
            {!tracked && <div className="lc-plog-notice">{t("plog.notTrackedNotice")}</div>}
            <Stats userId={userId} rec={rec} />

            <div className="lc-plog-tabs" role="tablist">
                {tabs.map(x => (
                    <button
                        key={x.id}
                        role="tab"
                        aria-selected={tab === x.id}
                        className="lc-plog-tabbtn"
                        data-on={tab === x.id ? "" : undefined}
                        onClick={() => setTab(x.id)}
                    >
                        {x.label}
                    </button>
                ))}
            </div>

            {tab === "activity" && (
                <>
                    <Card title={t("plog.heatmap")}><Heatmap presence={rec.presence} /></Card>
                    <Card title={t("plog.statuses")}><PresenceTimeline presence={rec.presence} /></Card>
                </>
            )}
            {tab === "voice" && (
                <Card title={t("plog.tab.voice")} extra={<span className="lc-plog-muted">{t("plog.voiceNote")}</span>}>
                    <VoiceHistory voice={rec.voice} />
                </Card>
            )}
            {tab === "messages" && (
                <Card title={t("plog.tab.messages")} extra={<span className="lc-plog-muted">{t("plog.messagesNote")}</span>}>
                    <MessageHistory messages={rec.messages} />
                </Card>
            )}
            {tab === "profile" && (
                <>
                    <Card title={t("plog.names")}><NameHistory names={rec.names} /></Card>
                    <Card title={t("plog.avatars")} extra={<span className="lc-plog-muted">{t("plog.avatarsNote")}</span>}>
                        <AvatarHistory userId={userId} avatars={rec.avatars} />
                    </Card>
                </>
            )}
        </div>
    );
}

export function openProfileLogs(userId: string): void {
    openModal(props => (
        <Modal {...props} size="lg" title={t("plog.title")}>
            <ProfileLogsContent userId={userId} />
        </Modal>
    ));
}

/* ---------- onglet des réglages ---------- */

function TrackedRow({ id, onRemove }: { id: string; onRemove(): void; }) {
    const user = getUser(id);
    const status = useStateFromStores([PresenceStore], () => PresenceStore.getStatus(id) ?? "offline");
    return (
        <div className="lc-plog-person" role="button" onClick={() => openProfileLogs(id)}>
            <span className="lc-plog-person-avatar">
                <img src={avatarUrl(id, user?.avatar ?? null, 64)} alt="" />
                <span className="lc-plog-header-status" style={{ backgroundColor: STATUS_COLOR[status] ?? "#80848e" }} />
            </span>
            <span className="lc-plog-row-text">
                <span className="lc-plog-person-name">{user?.globalName || user?.username || id}</span>
                <span className="lc-plog-muted">{user?.username ? `@${user.username} · ` : ""}{statusLabel(status)}</span>
            </span>
            <span className="lc-plog-tab-actions" onClick={e => e.stopPropagation()}>
                <Button size="small" variant="secondary" onClick={() => openProfileLogs(id)}>{t("plog.view")}</Button>
                <Button size="small" variant="dangerSecondary" onClick={onRemove}>{t("plog.remove")}</Button>
            </span>
        </div>
    );
}

export function ProfileLogsTab() {
    useLang();
    const tracked = useTracked();

    return (
        <div className="lc-plog-tab">
            <div className="lc-plog-intro">{t("plog.intro")}</div>
            {tracked.length === 0
                ? <Muted>{t("plog.none")}</Muted>
                : (
                    <div className="lc-plog-people">
                        {tracked.map(id => (
                            <TrackedRow key={id} id={id} onRemove={() => setTracked(tracked.filter(x => x !== id))} />
                        ))}
                    </div>
                )}
        </div>
    );
}
