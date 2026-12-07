/**
 * Handler de `/recrute` : publie une recherche d'equipe ou de staff, pour
 * Marvel Rivals uniquement (comme toutes les recherches du bot).
 *
 * Une recherche par auteur toutes les 10 minutes (`check/searchCooldown.ts`) :
 * chaque recherche alimente le flux d'activite public du site.
 *
 * Verifie le module "recrutement" avant d'ecrire, sinon un serveur qui l'a
 * desactive verrait quand meme des entrees s'accumuler en base et remonter
 * dans les stats — desactiver un module doit couper l'ecriture, pas juste
 * l'affichage.
 */

import type { Client, ChatInputCommandInteraction } from "discord.js";
import { safeReply } from "../safe/safeReply.js";
import { sendLog } from "../safe/sendLog.js";
import { getBddInstance } from "../bdd/Bdd.js";
import { recordEvent } from "../feed/feedBus.js";
import { isModuleEnabled } from "../modules/moduleGuard.js";
import { choiceLabel, RECRUIT_ROLE_CHOICES } from "../config/searchChoices.js";
import { postSearchWithCooldown } from "../check/searchCooldown.js";
import { searchCooldownRefusal } from "./searchCooldownText.js";
import { langOf, type Lang } from "../tournament/staffMessageView.js";
import { isBddRestoringError } from "../bdd/restoringError.js";

/** Réponses de `/recrute`, dans les deux langues du bot. */
export const RECRUTE_TEXTS: Record<Lang, {unknownRole: string; moduleDisabled: string; failed: string; posted: (role: string) => string}> = {
  fr: {
    unknownRole: "Rôle inconnu : choisis-le dans la liste proposée par la commande.",
    moduleDisabled: "Le module Recrutement est désactivé sur ce serveur.",
    failed: "Erreur lors de l'enregistrement de la recherche.",
    posted: (role) => `Recherche publiée : **${role}**.`,
  },
  en: {
    unknownRole: "Unknown role: pick it from the list offered by the command.",
    moduleDisabled: "The Recruitment module is disabled on this server.",
    failed: "Error while saving the search.",
    posted: (role) => `Search posted: **${role}**.`,
  },
};

/**
 * @param client Client Discord, utilise pour le feed d'evenements et les logs.
 * @param interaction Interaction `/recrute` (option `role` requise).
 * @param guildId Serveur d'origine ; `null` en DM, auquel cas le module n'est pas verifie.
 */
export async function recrute(client: Client, interaction: ChatInputCommandInteraction, guildId: string | null): Promise<void> {
  try {
    const role = interaction.options.getString("role", true);
    const label = choiceLabel(RECRUIT_ROLE_CHOICES, role);
    if (label === null) {
      // Client resté sur l'ancienne définition (texte libre) : rien n'est écrit.
      await safeReply(interaction, RECRUTE_TEXTS[langOf(interaction.locale)].unknownRole, true, false);
      return;
    }
    if (guildId && !(await isModuleEnabled(guildId, "recrutement"))) {
      await safeReply(interaction, RECRUTE_TEXTS[langOf(interaction.locale)].moduleDisabled, true, false);
      return;
    }
    const bdd = await getBddInstance();
    let verdict;
    try {
      verdict = await postSearchWithCooldown(bdd, { kind: "recrute", authorId: interaction.user.id, role, guildId });
    } catch (err) {
      if (isBddRestoringError(err)) throw err;
      await sendLog(client, `recrute insert error: ${(err as Error).message}`);
      await safeReply(interaction, RECRUTE_TEXTS[langOf(interaction.locale)].failed, true, false);
      return;
    }
    if (!verdict.posted) {
      await safeReply(interaction, searchCooldownRefusal(langOf(interaction.locale), verdict.retryAfterMinutes), true, false);
      return;
    }
    await recordEvent(client, "recr", `Recherche ${label}`, interaction.guild?.name ?? null, null);
    await safeReply(interaction, RECRUTE_TEXTS[langOf(interaction.locale)].posted(label), false, false);
  } catch (err) {
    // Restauration en cours : `main.ts` répond « revient sous peu » (avalée
    // ici, la commande restait sans réponse).
    if (isBddRestoringError(err)) throw err;
    await sendLog(client, `recrute handler error: ${(err as Error).message}`);
  }
}
