import {safeReact} from "../safe/safeReact.js";
import {sendLog} from "../safe/sendLog.js";
import {answerTmp} from "../utils/answerTmp.js";
import {regions} from "../utils/globals.js";
import {nextTips} from "../utils/Tips.js";
import type {Client, Message} from "discord.js";
import type {Bdd} from "../bdd/Bdd.js";
import {status} from "../types.js";

/**
 * Gère la fin réussie d'un traitement de service (logs, feedback et nettoyages).
 * @param client Client Discord utilisé pour les appels API.
 * @param bdd Instance de base de données.
 * @param message Message d'origine qui vient d'être diffusé.
 * @param targetedRegions Indices des régions réellement ciblées pour la diffusion.
 * @param nbPartner Nombre de salons partenaires ayant reçu le message.
 * @param service Information de service à traiter.
 * @param serviceId Identifiant du service visé (`Service.id_service`).
 */
async function manageServiceSuccess(client: Client,
                                    bdd: Bdd,
                                    message: Message,
                                    targetedRegions: number[],
                                    nbPartner: number,
                                    service: string,
                                    serviceId: number): Promise<void> {
    const ret: status = await bdd.set("OGMsg", ['id_msg', 'id_author'], [message.id, message.author.id]);
    if (!ret.success) {
        await sendLog(client, "In manageDistribution: " + ret.message);
    } else {
        // Le service de l'annonce, écrit **après** `OGMsg` et seulement pour
        // une annonce relayée : la purge des relais efface `MessageService`
        // par son message d'origine. Écrite avant le relais, comme autrefois,
        // la ligne d'une annonce que personne n'avait reçue n'avait pas
        // d'`OGMsg` et n'était jamais purgée (563 lignes sur 564 en production).
        // Un échec (base occupée) est retenté une fois : sans cette ligne,
        // l'annonce ne compterait pas dans le délai de 2 h (`checkCooldown`
        // joint `OGMsg` et `MessageService`).
        let tagged: status = await bdd.set("MessageService", ['id_msg', 'id_service'], [message.id, serviceId]);
        if (!tagged.success) {
            tagged = await bdd.set("MessageService", ['id_msg', 'id_service'], [message.id, serviceId]);
        }
        if (!tagged.success) {
            await sendLog(client, "In manageDistribution: " + tagged.message);
        }
    }
    // Le message peut avoir été supprimé pendant la diffusion : la réaction ne
    // doit pas interrompre les tips ni le feedback utilisateur qui suivent.
    await safeReact(client, message, "🛰️");
    const notifiedRegions: string[] = [];
    for (const region of targetedRegions)
        notifiedRegions.push(regions[region]);
    await answerTmp(client, message, "Your message has been sent to " + nbPartner + " channels of " + notifiedRegions.join('/') + "/ALL region as " + service, 30000);
    for (const region of targetedRegions)
        await nextTips(client, service, region);
}

export {manageServiceSuccess};
