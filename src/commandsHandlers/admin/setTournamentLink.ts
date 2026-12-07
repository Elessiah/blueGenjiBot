/**
 * Handler de `/set-tournoi-lien` : remplace un lien affiché par `/tournoi`,
 * ou le rend à sa valeur par défaut quand `url` est omis.
 *
 * Réservé aux admins BlueGenji : la commande n'est enregistrée que sur les
 * serveurs BlueGenji (`fillBlueCommands`), et le handler le revérifie avant
 * `checkPermissions` (propriétaire, président, rôle admin du bot ou
 * administrateur du serveur) — un administrateur d'un serveur partenaire ne
 * doit pas pouvoir changer un lien publié sur tout le réseau.
 */

import type { ChatInputCommandInteraction, Client } from "discord.js";

import { getBddInstance } from "../../bdd/Bdd.js";
import { checkPermissions } from "../../check/checkPermissions.js";
import { safeReply } from "../../safe/safeReply.js";
import { sendLog } from "../../safe/sendLog.js";
import {
    DEFAULT_TOURNAMENT_LINKS,
    MAX_TOURNAMENT_LINK_LENGTH,
    TOURNAMENT_LINK_LABELS,
    isTournamentLinkKind,
    normalizeTournamentLink,
} from "../../tournament/tournamentLinks.js";
import { langOf, type Lang } from "../../tournament/staffMessageView.js";

/** Réponses de la commande, dans les deux langues du bot. */
export const SET_TOURNAMENT_LINK_TEXTS: Record<Lang, {
    refused: string;
    unknown: string;
    invalid: string;
    saveFailed: string;
    restored: (label: string, shown: string) => string;
    saved: (label: string, shown: string) => string;
    unexpected: string;
}> = {
    fr: {
        refused: "❌ Commande réservée aux admins BlueGenji.",
        unknown: "❌ Lien inconnu.",
        invalid: `❌ Lien invalide : une adresse \`https://\` complète, sans espace ni caractère \`< > ( )\` ni \`@everyone\` / \`@here\`, de ${MAX_TOURNAMENT_LINK_LENGTH} caractères au plus.`,
        saveFailed: "❌ Échec de l'enregistrement du lien. Réessayez plus tard.",
        restored: (label, shown) => `✅ ${label} : lien par défaut rétabli (<${shown}>).`,
        saved: (label, shown) => `✅ ${label} : nouveau lien enregistré (<${shown}>).`,
        unexpected: "❌ Erreur inattendue, voir le journal du bot.",
    },
    en: {
        refused: "❌ Command reserved for BlueGenji admins.",
        unknown: "❌ Unknown link.",
        invalid: `❌ Invalid link: a full \`https://\` address, without spaces, \`< > ( )\` characters or \`@everyone\` / \`@here\`, ${MAX_TOURNAMENT_LINK_LENGTH} characters at most.`,
        saveFailed: "❌ Could not save the link. Try again later.",
        restored: (label, shown) => `✅ ${label}: default link restored (<${shown}>).`,
        saved: (label, shown) => `✅ ${label}: new link saved (<${shown}>).`,
        unexpected: "❌ Unexpected error, see the bot log.",
    },
};

/** Libellés des liens dans la réponse anglaise (le français reprend `TOURNAMENT_LINK_LABELS`). */
const TOURNAMENT_LINK_LABELS_EN: Readonly<Record<keyof typeof TOURNAMENT_LINK_LABELS, string>> = {
    "reglement-fr": "Rules (French)",
    "reglement-en": "Rules (English)",
    "cast": "Caster form",
};

/**
 * @param guildId Serveur où la commande est lancée.
 * @returns `true` pour un serveur BlueGenji (`SERV_GENJI`, `SERV_RIVALS`).
 */
export function isBlueGenjiGuild(guildId: string | null): boolean {
    const { SERV_GENJI, SERV_RIVALS } = process.env;
    return !!guildId && (guildId === SERV_GENJI || guildId === SERV_RIVALS);
}

/**
 * @param client Client Discord, utilisé pour journaliser.
 * @param interaction Interaction `/set-tournoi-lien` (option `lien` requise, `url` facultative).
 */
export async function setTournamentLink(client: Client, interaction: ChatInputCommandInteraction): Promise<void> {
    const lang = langOf(interaction.locale);
    const texts = SET_TOURNAMENT_LINK_TEXTS[lang];
    try {
        if (!isBlueGenjiGuild(interaction.guildId) || !(await checkPermissions(interaction))) {
            await safeReply(interaction, texts.refused);
            return;
        }
        const kind = interaction.options.getString("lien", true);
        if (!isTournamentLinkKind(kind)) {
            await safeReply(interaction, texts.unknown);
            return;
        }
        const raw = interaction.options.getString("url");
        const url = raw === null ? null : normalizeTournamentLink(raw);
        if (raw !== null && url === null) {
            await safeReply(interaction, texts.invalid);
            return;
        }
        const result = await (await getBddInstance()).setTournamentLink(kind, url);
        if (!result.success) {
            await safeReply(interaction, texts.saveFailed);
            await sendLog(client, `setTournamentLink error (${kind}): ${result.message}`);
            return;
        }
        const label = lang === "en" ? TOURNAMENT_LINK_LABELS_EN[kind] : TOURNAMENT_LINK_LABELS[kind];
        const shown = url ?? DEFAULT_TOURNAMENT_LINKS[kind];
        await safeReply(interaction, url === null ? texts.restored(label, shown) : texts.saved(label, shown));
        // Staff anonyme sur Discord, nommé dans les journaux du serveur (pm2) seulement.
        const change = url === null ? "rétabli par défaut" : "modifié";
        console.log(`[set-tournoi-lien] ${kind} ${change} par ${interaction.user.id}`);
        await sendLog(client, `/set-tournoi-lien: ${kind} ${change} par un membre du staff`);
    } catch (err) {
        await sendLog(client, `setTournamentLink handler error: ${(err as Error).message}`);
        await safeReply(interaction, texts.unexpected);
    }
}
