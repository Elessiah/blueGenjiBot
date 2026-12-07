import {ChatInputCommandInteraction, Client} from "discord.js";
import {safeReply} from "../../safe/safeReply.js";
import {Bdd, getBddInstance} from "../../bdd/Bdd.js";
import {requireStaff} from "../../check/requireStaff.js";
import {langOf, type Lang} from "../../tournament/staffMessageView.js";

/** Réponses de la commande, dans les deux langues du bot. */
export const DELETE_REMINDER_TEXTS: Record<Lang, {
    noId: string;
    notFound: (id: number) => string;
    deleted: (id: number) => string;
}> = {
    fr: {
        noId: "Pas d'ID cible. Essaie encore plus tard.",
        notFound: (id) => `Le rappel d'adhésion n°${id} est introuvable.`,
        deleted: (id) => `Rappel n°${id} a été supprimé !`,
    },
    en: {
        noId: "No target ID. Please try again later.",
        notFound: (id) => `Membership reminder #${id} was not found.`,
        deleted: (id) => `Reminder #${id} has been deleted!`,
    },
};

/**
 * Supprime un rappel d'adhésion programmé (`AdhesionInterval`), désigné par
 * son numéro tel que l'affiche `/show-rappel-adhesion`.
 *
 * Réservée au staff (`requireStaff`) : les numéros se suivent (1, 2, 3…), et
 * ouverte à tous la commande laissait n'importe quel membre effacer tous les
 * rappels de l'association en les essayant un à un. Le droit, et non
 * l'entropie du numéro, est la bonne garde.
 * @param client Client Discord utilisé pour les appels API.
 * @param interaction Interaction utilisateur en cours.
 */
async function deleteSetupAdhesion(client: Client,
                                   interaction: ChatInputCommandInteraction): Promise<void> {
    if (!(await requireStaff(client, interaction, "delete-rappel-adhesion")))
        return;
    const texts = DELETE_REMINDER_TEXTS[langOf(interaction.locale)];
    const targetId: number | null = interaction.options.getInteger("id-rappel");

    if (targetId === null) {
        await safeReply(interaction, texts.noId);
        return;
    }

    const bdd: Bdd = await getBddInstance();
    // Une seule instruction : la ligne lue puis effacée après un `await`
    // pouvait disparaître entre-temps (deux suppressions simultanées
    // annonçaient toutes deux « supprimé »).
    const removed: number = await bdd.write("DELETE FROM AdhesionInterval WHERE id = ?", [targetId]);
    if (removed === 0) {
        await safeReply(interaction, texts.notFound(targetId));
        return;
    }
    await safeReply(interaction, texts.deleted(targetId));
}

export { deleteSetupAdhesion };
