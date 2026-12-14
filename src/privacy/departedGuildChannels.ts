/**
 * Salons d'un serveur quitté, relevés **avant** que discord.js ne les oublie.
 *
 * Au paquet `GUILD_DELETE`, `GuildDeleteAction` retire chaque salon du cache
 * (`client.channels._remove`, qui le retire aussi de `guild.channels.cache`)
 * puis émet `guildDelete` : le gestionnaire ne voit plus aucun salon, et les
 * filtres de rang des salons pas encore relayés, qui ne portent pas de
 * serveur, restaient en base. L'évènement `raw` part avant ce traitement
 * (`WebSocketManager`, même tour de boucle) : la liste y est relevée, puis
 * reprise par `guildDelete` (`takeDepartedGuildChannels`).
 *
 * Un serveur seulement indisponible (`unavailable`) n'est pas quitté : rien
 * n'est relevé. Une liste que `guildDelete` ne reprend pas (serveur absent du
 * cache, aucun évènement émis) est remplacée au paquet suivant du même
 * serveur ; la table ne grandit qu'avec des serveurs réellement quittés.
 */

import type { Client } from "discord.js";

/** Salons relevés par serveur quitté, en attente de `guildDelete`. */
const pending = new Map<string, string[]>();

/** Forme utile d'un paquet du gateway (évènement `raw`). */
type RawPacket = { t?: string | null; d?: { id?: string; unavailable?: boolean } | null };

/**
 * Évènement `raw` : sur `GUILD_DELETE` d'un serveur quitté et encore en cache,
 * relève l'identifiant de ses salons (fils compris).
 * @param client Client Discord.
 * @param packet Paquet du gateway.
 */
export function rememberDepartedGuildChannels(client: Client, packet: RawPacket): void {
  if (packet?.t !== "GUILD_DELETE" || !packet.d?.id || packet.d.unavailable) { return; }
  const guild = client.guilds.cache.get(packet.d.id);
  if (!guild) { return; }
  pending.set(guild.id, [...guild.channels.cache.keys()]);
}

/**
 * Reprend (et oublie) les salons relevés pour un serveur quitté.
 * @param guildId Serveur quitté.
 * @returns Ses salons, ou une liste vide si rien n'a été relevé.
 */
export function takeDepartedGuildChannels(guildId: string): string[] {
  const channels = pending.get(guildId) ?? [];
  pending.delete(guildId);
  return channels;
}
