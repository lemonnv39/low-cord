/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// PttStudio — push to talk avec le profil d'entrée « Studio ».
//
// Discord applique les réglages du profil actif par-dessus ceux de
// l'utilisateur (MediaEngineStore, fonction qui fusionne les réglages). Le
// profil Studio impose `mode: VOICE_ACTIVITY` : le push to talk disparaît.
// Quand l'option est cochée, on retire seulement ce `mode` du profil Studio :
// le reste (pas d'écho, pas de bruit, pas de gain, seuil) reste celui du
// Studio, et c'est le vrai push to talk de Discord qui s'applique (touche
// globale, délai, connexion vocale).
//
// La section est ajoutée dans Voix & Vidéo, juste avant « Caméra ».

import "./style.css";

import { definePluginSettings } from "@api/Settings";
import { FormSwitch } from "@components/FormSwitch";
import { t } from "@lowcord/i18n";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy, findComponentByCodeLazy, findStoreLazy } from "@webpack";
import { Slider, useStateFromStores } from "@webpack/common";

const MediaEngineStore = findStoreLazy("MediaEngineStore");
// Actions audio de Discord (setMode, toggleSelfMute…).
const AudioActions = findByPropsLazy("setMode", "toggleSelfDeaf");
// L'enregistreur de raccourci de Discord (celui du push to talk normal).
const KeyRecorder = findComponentByCodeLazy("handleComboChange");

const STUDIO = "STUDIO";
const PTT = "PUSH_TO_TALK";
const VAD = "VOICE_ACTIVITY";

// Types des nœuds de la page de réglages (CATEGORY, CUSTOM).
const NODE_CATEGORY = 5;
const NODE_CUSTOM = 19;

const settings = definePluginSettings({
    enabled: {
        type: OptionType.BOOLEAN,
        description: "Push to talk while the Studio input profile is active",
        default: false,
        hidden: true,
    },
});

function setEnabled(on: boolean) {
    settings.store.enabled = on;
    // Recalcule le mode effectif partout (touche globale, connexion vocale).
    AudioActions.setMode(on ? PTT : VAD);
}

function Section() {
    const { enabled } = settings.use(["enabled"]);
    const [profile, shortcut, delay] = useStateFromStores([MediaEngineStore], () => {
        const opts = MediaEngineStore.getModeOptions();
        return [MediaEngineStore.getActiveInputProfile?.(), opts?.shortcut ?? [], opts?.delay ?? 20];
    });
    const studio = profile === STUDIO;

    return (
        <div className="lc-ptts">
            <div className="lc-ptts-desc">{t("ptts.desc")}</div>
            <FormSwitch
                title={t("ptts.toggle")}
                description={t("ptts.toggleDesc")}
                value={enabled}
                onChange={setEnabled}
                hideBorder
            />
            {enabled && (
                <>
                    {!studio && <div className="lc-ptts-note">{t("ptts.notStudio")}</div>}
                    <div className="lc-ptts-row">
                        <div className="lc-ptts-label">{t("ptts.shortcut")}</div>
                        <KeyRecorder
                            defaultValue={shortcut}
                            onChange={(combo: any[]) => AudioActions.setMode(PTT, { shortcut: combo })}
                        />
                    </div>
                    {shortcut.length === 0 && <div className="lc-ptts-warn">{t("ptts.noKey")}</div>}
                    <div className="lc-ptts-label">{t("ptts.delay", { ms: Math.round(delay) })}</div>
                    <Slider
                        initialValue={delay}
                        minValue={0}
                        maxValue={2000}
                        onValueChange={(v: number) => AudioActions.setMode(PTT, { delay: Math.round(v) })}
                        onValueRender={(v: number) => `${Math.round(v)} ms`}
                    />
                </>
            )}
        </div>
    );
}

// Nœuds de la page Voix & Vidéo : une catégorie (titre + barres grises) qui
// contient notre composant.
const nodes = [{
    key: "lowcord_ptt_studio_category",
    type: NODE_CATEGORY,
    useTitle: () => t("ptts.title"),
    buildLayout: () => [{
        key: "lowcord_ptt_studio_setting",
        type: NODE_CUSTOM,
        useSearchTerms: () => ["push to talk", "ptt", "studio", t("ptts.title")],
        Component: Section,
    }],
}];

export default definePlugin({
    name: "PttStudio",
    description: "Push to talk while keeping the Studio input profile (pure mic, no processing). Adds a section in Voice & Video settings",
    authors: [],
    tags: ["Voice"],
    enabledByDefault: true,
    settings,

    patches: [
        {
            // MediaEngineStore : fusion des réglages de l'utilisateur et du profil actif.
            find: "AUDIO_SET_ACTIVE_INPUT_PROFILE:function",
            replacement: {
                match: /(let \i=)(\i)\[(\i)\.activeInputProfile\?\?(\i\.\i\.CUSTOM)\]/,
                replace: "$1$self.profile($2[$3.activeInputProfile??$4],$3.activeInputProfile)"
            }
        },
        {
            // Page Voix & Vidéo : notre section après « Profil d'entrée audio », avant « Caméra ».
            find: ".VOICE_AND_VIDEO_PANEL,{useTitle:",
            replacement: {
                match: /(\.VOICE_AND_VIDEO_PANEL,\{.{0,120}?buildLayout:\(\)=>\[\i,\i),/,
                replace: "$1,...$self.nodes(),"
            }
        }
    ],

    profile(p: any, key: string | null | undefined) {
        if (key !== STUDIO || !settings.store.enabled || p == null || !("mode" in p)) return p;
        const { mode: _, ...rest } = p;
        return rest;
    },

    nodes() {
        return nodes;
    },
});
