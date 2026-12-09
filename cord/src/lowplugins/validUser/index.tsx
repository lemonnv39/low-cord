/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// low-cord — ValidUser (version récente de Vencord, stabilisée) : les mentions
// « @utilisateur-inconnu » se réparent au survol. Le compte est demandé à
// Discord une seule fois, en file d'attente, avec respect des limites.

import ErrorBoundary from "@components/ErrorBoundary";
import { Devs } from "@utils/constants";
import { isNonNullish } from "@utils/guards";
import { Logger } from "@utils/Logger";
import { sleep } from "@utils/misc";
import { Queue } from "@utils/Queue";
import definePlugin from "@utils/types";
import { ProfileBadge } from "@vencord/discord-types";
import { Constants, FluxDispatcher, RestAPI, UserProfileStore, UserStore, useState } from "@webpack/common";
import { type ComponentType, type ReactNode } from "react";

const logger = new Logger("ValidUser");

// LYING to the type checker here
// Lu seulement au moment d'une demande : au chargement du plugin, les
// constantes de Discord ne sont pas encore prêtes.
const userFlags = () => (Constants.UserFlags ?? {}) as Record<string, number>;
const badges: Record<string, ProfileBadge> = {
    active_developer: { id: "active_developer", description: "Active Developer", icon: "6bdc42827a38498929a4920da12695d9", link: "https://support-dev.discord.com/hc/en-us/articles/10113997751447" },
    bug_hunter_level_1: { id: "bug_hunter_level_1", description: "Discord Bug Hunter", icon: "2717692c7dca7289b35297368a940dd0", link: "https://support.discord.com/hc/en-us/articles/360046057772-Discord-Bugs" },
    bug_hunter_level_2: { id: "bug_hunter_level_2", description: "Discord Bug Hunter", icon: "848f79194d4be5ff5f81505cbd0ce1e6", link: "https://support.discord.com/hc/en-us/articles/360046057772-Discord-Bugs" },
    certified_moderator: { id: "certified_moderator", description: "Moderator Programs Alumni", icon: "fee1624003e2fee35cb398e125dc479b", link: "https://discord.com/safety" },
    discord_employee: { id: "staff", description: "Discord Staff", icon: "5e74e9b61934fc1f67c65515d1f7e60d", link: "https://discord.com/company" },
    get staff() { return this.discord_employee; },
    hypesquad: { id: "hypesquad", description: "HypeSquad Events", icon: "bf01d1073931f921909045f3a39fd264", link: "https://discord.com/hypesquad" },
    hypesquad_online_house_1: { id: "hypesquad_house_1", description: "HypeSquad Bravery", icon: "8a88d63823d8a71cd5e390baa45efa02", link: "https://discord.com/settings/hypesquad-online" },
    hypesquad_online_house_2: { id: "hypesquad_house_2", description: "HypeSquad Brilliance", icon: "011940fd013da3f7fb926e4a1cd2e618", link: "https://discord.com/settings/hypesquad-online" },
    hypesquad_online_house_3: { id: "hypesquad_house_3", description: "HypeSquad Balance", icon: "3aa41de486fa12454c3761e8e223442e", link: "https://discord.com/settings/hypesquad-online" },
    partner: { id: "partner", description: "Partnered Server Owner", icon: "3f9748e53446a137a052f3454e2de41e", link: "https://discord.com/partners" },
    premium: { id: "premium", description: "Subscriber", icon: "2ba85e8026a8614b640c2837bcdfe21b", link: "https://discord.com/settings/premium" },
    premium_early_supporter: { id: "early_supporter", description: "Early Supporter", icon: "7060786766c9c840eb3019e725d2b358", link: "https://discord.com/settings/premium" },
    verified_developer: { id: "verified_developer", description: "Early Verified Bot Developer", icon: "6df5892e0f35b051f8b61eace34f4967" },
};

const SNOWFLAKE = /^\d{17,20}$/;
/** Au plus 5 demandes à la fois. */
const queue = new Queue(5);
/** Comptes en cours de demande : un survol répété ne relance rien. */
const pending = new Map<string, Set<(id: string) => void>>();
/** Échecs récents (compte supprimé, accès refusé) : pas de nouvel essai avant un moment. */
const failedUntil = new Map<string, number>();
const FAIL_COOLDOWN = 5 * 60_000;
const MAX_RATE_RETRIES = 3;

interface MentionProps {
    data: {
        userId?: string;
        parsedUserId?: string;
        channelId?: string;
        content: any;
    };
    parse: (content: any, props: MentionProps["props"]) => ReactNode;
    props: {
        key: string;
        formatInline: boolean;
        noStyleAndInteraction: boolean;
    };
    RoleMention: ComponentType<any>;
    UserMention: ComponentType<any>;
}

async function fetchUser(id: string) {
    const { body: user } = await RestAPI.get({ url: Constants.Endpoints.USER(id) });
    if (!user || typeof user !== "object" || user.id !== id) throw new Error("bad-response");

    await FluxDispatcher.dispatch({ type: "USER_UPDATE", user });
    // Remplit un profil vide : la carte de profil s'ouvre au lieu d'échouer.
    await FluxDispatcher.dispatch({ type: "USER_PROFILE_FETCH_FAILURE", userId: id });

    const userObj = UserStore.getUser(id);
    if (!userObj) return;

    const fakeBadges: ProfileBadge[] = Object.entries(userFlags())
        .filter(([, flag]) => !isNaN(flag) && userObj.hasFlag?.(flag))
        .map(([key]) => badges[key.toLowerCase()])
        .filter(isNonNullish);
    if (user.premium_type || !user.bot && (user.banner || user.avatar?.startsWith?.("a_"))) {
        fakeBadges.push(badges.premium);
    }

    // Ce qu'on peut déduire du compte seul.
    const profile = UserProfileStore.getUserProfile(id);
    if (profile) {
        profile.accentColor = user.accent_color;
        profile.badges = fakeBadges;
        profile.banner = user.banner;
        profile.premiumType = user.premium_type;
    }
}

function fetchUserOnHover(id: unknown, onFetched?: (id: string) => void) {
    if (typeof id !== "string" || !SNOWFLAKE.test(id)) return;
    if (UserStore.getUser(id)) {
        onFetched?.(id);
        return;
    }
    if ((failedUntil.get(id) ?? 0) > Date.now()) return;

    const waiting = pending.get(id);
    if (waiting) {
        if (onFetched) waiting.add(onFetched);
        return;
    }
    const callbacks = new Set<(id: string) => void>();
    if (onFetched) callbacks.add(onFetched);
    pending.set(id, callbacks);

    const done = (ok: boolean) => {
        pending.delete(id);
        if (!ok) return;
        for (const cb of callbacks) {
            try { cb(id); } catch { /* composant démonté */ }
        }
    };

    const attempt = (retries: number) => queue.unshift(async () => {
        try {
            if (!UserStore.getUser(id)) await fetchUser(id);
            done(true);
        } catch (error: any) {
            if (error?.status === 429 && retries < MAX_RATE_RETRIES) {
                // retry_after est en secondes chez Discord.
                const wait = Math.min(Number(error.body?.retry_after) || 1, 30) * 1000;
                void sleep(wait).then(() => attempt(retries + 1));
                return;
            }
            failedUntil.set(id, Date.now() + FAIL_COOLDOWN);
            if (error?.status !== 404) logger.warn(`Compte ${id} introuvable`, error?.status ?? error);
            done(false);
        }
        await sleep(300);
    });

    attempt(0);
}

function MentionWrapper({ data, UserMention, RoleMention, parse, props }: MentionProps) {
    const [userId, setUserId] = useState(data.userId);

    // userId présent = compte déjà connu. Sinon Discord le laisse vide.
    if (userId)
        return (
            <UserMention
                className="mention"
                userId={userId}
                channelId={data.channelId}
                inlinePreview={props.noStyleAndInteraction}
                key={props.key}
            />
        );

    return (
        // Discord affiche les mentions de comptes inconnus comme des mentions de rôle.
        <RoleMention
            {...data}
            inlinePreview={props.formatInline}
        >
            <span onMouseEnter={() => fetchUserOnHover(data.parsedUserId, setUserId)}>
                {parse(data.content, props)}
            </span>
        </RoleMention>
    );
}

export default definePlugin({
    name: "ValidUser",
    description: "Fix mentions for unknown users showing up as '@unknown-user' (hover over a mention to fix it)",
    tags: ["Chat", "Utility"],
    authors: [Devs.Ven, Devs.Dolfies],
    searchTerms: ["MentionCacheFix"],

    patches: [
        {
            find: "{handleUserContextMenu(",
            replacement: {
                // mention = { react: function (data, parse, props) { if (data.userId == null) return RoleMention() else return UserMention()
                match: /react(?=\(\i,\i,\i\).{0,100}return null==.{0,70}\?\(0,\i\.jsx\)\((\i\.\i),.+?jsx\)\((\i\.\i),\{className:"mention")/,
                replace: "react:(...args)=>$self.renderMention($1,$2,...args),originalReact"
            }
        },
        {
            find: "unknownUserMentionPlaceholder:",
            replacement: {
                match: /unknownUserMentionPlaceholder:/,
                replace: "$&false&&"
            }
        },
        {
            find: ".USER_MENTION)",
            replacement: {
                // Mention native d'un compte inconnu : Discord lui passe l'ID lu dans le texte.
                match: /(?=onClick:\i,onContextMenu:\i,children:\i\})/,
                replace: "onMouseEnter:()=>$self.fetchUserOnHover(arguments[0]?.userId),"
            }
        }
    ],

    fetchUserOnHover,

    renderMention(RoleMention, UserMention, data, parse, props) {
        return (
            <ErrorBoundary noop>
                <MentionWrapper
                    key={"mention" + data.userId}
                    RoleMention={RoleMention}
                    UserMention={UserMention}
                    data={data}
                    parse={parse}
                    props={props}
                />
            </ErrorBoundary>
        );
    },

    stop() {
        pending.clear();
        failedUntil.clear();
    }
});
