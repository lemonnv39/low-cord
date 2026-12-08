/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// low-cord — ProfileLogs : images des anciens avatars.
//
// Discord ne garde pas les anciens avatars : l'ancien lien répond 404 dès que
// la personne change. On garde donc l'image elle-même, au moment du
// changement, une clé par image (l'historique est réécrit souvent, on ne veut
// pas réécrire les images avec).

import * as DataStore from "@api/DataStore";

/** Taille demandée au CDN : net pour un affichage 48 px en HiDPI. */
const TAILLE = 128;
/** Au-delà, on prend l'image fixe : un GIF animé peut être énorme. */
const POIDS_MAX = 300 * 1024;
/** Images gardées par personne (les entrées d'historique, elles, restent). */
export const MAX_IMAGES = 30;

const PREFIX = "ProfileLogs_img_";
const cle = (userId: string, hash: string) => `${PREFIX}${userId}_${hash}`;
const HASH = /^(a_)?[0-9a-f]{32}$/i;

/** Mémoire de session : évite de relire la base à chaque ouverture. */
const memoire = new Map<string, string>();
/** Images qu'on sait disparues : inutile de réessayer. */
const perdus = new Set<string>();
const enCours = new Map<string, Promise<string | null>>();
const imageListeners = new Map<string, Set<(hash: string, image: string | undefined) => void>>();
let generation = 0;

function emit(userId: string, hash: string, image: string | undefined): void {
    for (const listener of imageListeners.get(userId) ?? []) listener(hash, image);
}

export function subscribeAvatarImages(userId: string, listener: (hash: string, image: string | undefined) => void): () => void {
    let listeners = imageListeners.get(userId);
    if (!listeners) imageListeners.set(userId, listeners = new Set());
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
        if (!listeners.size) imageListeners.delete(userId);
    };
}

export function stopAvatarSync(): void {
    generation++;
    memoire.clear();
    perdus.clear();
    enCours.clear();
}

export function avatarUrl(userId: string, hash: string | null, size = TAILLE): string {
    if (!hash || !HASH.test(hash)) {
        let idx = 0;
        try { idx = Number((BigInt(userId) >> 22n) % 6n); } catch { /* ID invalide : avatar 0 */ }
        return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
    }
    const ext = hash.startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${userId}/${hash}.${ext}?size=${size}`;
}

function versDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const lecteur = new FileReader();
        lecteur.onload = () => resolve(String(lecteur.result));
        lecteur.onerror = () => reject(lecteur.error);
        lecteur.readAsDataURL(blob);
    });
}

/** Repli si `fetch` est bloqué : le CDN autorise le CORS, le canvas reste lisible. */
function viaCanvas(url: string): Promise<string | null> {
    return new Promise(resolve => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => {
            try {
                const toile = document.createElement("canvas");
                toile.width = Math.min(img.naturalWidth || TAILLE, TAILLE);
                toile.height = Math.min(img.naturalHeight || TAILLE, TAILLE);
                toile.getContext("2d")?.drawImage(img, 0, 0, toile.width, toile.height);
                resolve(toile.toDataURL("image/png"));
            } catch { resolve(null); }
        };
        img.onerror = () => resolve(null);
        img.src = url;
    });
}

/** `disparu` n'est vrai que sur un refus net du CDN, pas sur une coupure réseau. */
type Tentative = { image: string; disparu: false; } | { image: null; disparu: boolean; };

async function telecharger(userId: string, hash: string): Promise<Tentative> {
    const urls = [avatarUrl(userId, hash)];
    if (hash.startsWith("a_")) urls.push(`https://cdn.discordapp.com/avatars/${userId}/${hash}.png?size=${TAILLE}`);

    let refuse = false;
    let reseauOk = false;
    for (const url of urls) {
        try {
            const rep = await fetch(url);
            reseauOk = true;
            if (rep.status === 404 || rep.status === 403) { refuse = true; continue; }
            if (!rep.ok) continue;
            const blob = await rep.blob();
            if (!blob.type.startsWith("image/") || blob.size > POIDS_MAX) continue;
            return { image: await versDataUrl(blob), disparu: false };
        } catch { /* bloqué ou réseau coupé : on tente le repli */ }
    }

    if (!reseauOk) {
        const repli = await viaCanvas(avatarUrl(userId, hash));
        if (repli) return { image: repli, disparu: false };
    }
    return { image: null, disparu: refuse };
}

/** Garde l'image d'un avatar en local. `null` si Discord ne la sert plus. */
export async function capturer(userId: string, hash: string | null, shouldApply: () => boolean = () => true): Promise<string | null> {
    if (!hash || !HASH.test(hash) || !shouldApply()) return null;
    const k = cle(userId, hash);
    const expected = generation;

    const dejaLa = memoire.get(k);
    if (dejaLa) return dejaLa;
    if (perdus.has(k)) return null;

    const dejaEnCours = enCours.get(k);
    if (dejaEnCours) return dejaEnCours;

    const tache = (async () => {
        try {
            const stocke = await DataStore.get<string>(k);
            if (!shouldApply() || generation !== expected) return null;
            if (typeof stocke === "string" && stocke.startsWith("data:image/")) {
                memoire.set(k, stocke);
                return stocke;
            }

            const res = await telecharger(userId, hash);
            if (!shouldApply() || generation !== expected) return null;
            if (res.image) {
                memoire.set(k, res.image);
                await DataStore.set(k, res.image);
                emit(userId, hash, res.image);
                return res.image;
            }
            if (res.disparu) perdus.add(k);
            return null;
        } catch {
            return null;
        } finally {
            enCours.delete(k);
        }
    })();

    enCours.set(k, tache);
    return tache;
}

/** Charge d'un coup les images déjà gardées pour ces avatars. */
export async function chargerImages(userId: string, hashes: string[]): Promise<Map<string, string>> {
    const uniques = [...new Set(hashes.filter(h => HASH.test(h)))];
    const trouvees = new Map<string, string>();
    const aLire: string[] = [];
    const expected = generation;

    for (const h of uniques) {
        const memo = memoire.get(cle(userId, h));
        if (memo) trouvees.set(h, memo);
        else aLire.push(h);
    }

    if (aLire.length) {
        try {
            const valeurs = await DataStore.getMany<string>(aLire.map(h => cle(userId, h)));
            if (generation !== expected) return new Map();
            aLire.forEach((h, i) => {
                const v = valeurs[i];
                if (typeof v === "string" && v.startsWith("data:image/")) {
                    memoire.set(cle(userId, h), v);
                    trouvees.set(h, v);
                }
            });
        } catch { /* base indisponible : on affiche ce qu'on peut */ }
    }
    return trouvees;
}

/** Supprime les images sorties de la fenêtre gardée. */
export async function oublier(userId: string, hashes: string[], shouldApply: () => boolean = () => true): Promise<void> {
    const cles = [...new Set(hashes)].map(h => cle(userId, h));
    if (!cles.length || !shouldApply()) return;
    for (const k of cles) { memoire.delete(k); perdus.delete(k); }
    try { await DataStore.delMany(cles); } catch { /* rien de critique */ }
}

/** Supprime toutes les images d'une personne. */
export async function forgetAllImages(userId: string): Promise<void> {
    const prefix = `${PREFIX}${userId}_`;
    for (const k of [...memoire.keys()]) if (k.startsWith(prefix)) memoire.delete(k);
    try {
        const cles = (await DataStore.keys()).filter((k): k is string => typeof k === "string" && k.startsWith(prefix));
        if (cles.length) await DataStore.delMany(cles);
    } catch { /* rien de critique */ }
}
