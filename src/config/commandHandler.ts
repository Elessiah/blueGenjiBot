import type {ChatInputCommandInteraction, Client} from "discord.js";

/**
 * Signature imposée à tout gestionnaire de commande : `main.ts` l'appelle
 * `handler(client, interaction, interaction.guildId)`. Les tables de commandes
 * s'y vérifient (`satisfies`) : un paramètre ajouté en troisième position
 * (dépendance injectée, valeur par défaut) recevait sinon l'identifiant du
 * serveur sans erreur de compilation — `/unban` a planté ainsi.
 */
export type CommandHandler = (client: Client,
                              interaction: ChatInputCommandInteraction,
                              guildId: string | null) => Promise<unknown>;

/** Forme minimale d'une entrée de table de commandes, pour `satisfies`. */
export type CommandTable = Record<string, {handler: CommandHandler; parameters: unknown}>;
