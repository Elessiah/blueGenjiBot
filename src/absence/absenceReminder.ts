/**
 * Rappel automatique d'absence : quand un membre absent est **mentionné** dans
 * un message, le bot répond pour signaler son absence et sa date de retour.
 *
 * Ce qui déclenche un rappel (choix produit) :
 * - une mention directe de la personne (`<@membre>`) ;
 * - la mention d'un **rôle qu'elle porte** (`@staff` en réponse à une annonce
 *   de réunion, le rôle de la personne…).
 *
 * Ce qui n'en déclenche **jamais** : `@everyone` et `@here`. discord.js ne les
 * met ni dans `mentions.users` ni dans `mentions.roles` (ils lèvent seulement
 * `mentions.everyone`) : ne lire que ces deux collections les écarte de fait ;
 * le rôle `@everyone` (dont l'identifiant est celui du serveur) est en plus
 * retiré explicitement, par prudence.
 *
 * Le cœur de la décision (`selectTriggeredAbsentees`) est **pur** : il ne reçoit
 * que des identifiants et des ensembles de rôles, et se teste sans Discord.
 */

import { Client, GuildMember, Message, TextChannel } from "discord.js";

import { getBddInstance } from "../bdd/Bdd.js";
import { reportError } from "../safe/processGuards.js";

import { addDays, parisDateString, toFrenchDate } from "./absenceDates.js";
import { pickRemindable } from "./absenceReminderThrottle.js";

/** Rôles d'un membre absent, par identifiant de membre (pour la résolution des mentions de rôle). */
export type RolesByUser = Map<string, Set<string>>;

/**
 * Parmi les membres absents, ceux que ce message « appelle » : mentionnés
 * directement, ou porteurs d'un des rôles mentionnés. L'auteur du message est
 * toujours écarté — se mentionner soi-même ne mérite pas de rappel.
 * @param params Décision à prendre, en identifiants seulement.
 * @param params.absentUserIds Membres actuellement absents (sur ce serveur).
 * @param params.directlyMentioned Membres mentionnés directement dans le message.
 * @param params.mentionedRoleIds Rôles mentionnés (sans `@everyone`/`@here`).
 * @param params.rolesByAbsentUser Rôles de chaque membre absent.
 * @param params.authorId Auteur du message, jamais rappelé à lui-même.
 * @returns Les identifiants des absents à rappeler, sans doublon.
 */
export function selectTriggeredAbsentees(params: {
  absentUserIds: readonly string[];
  directlyMentioned: ReadonlySet<string>;
  mentionedRoleIds: ReadonlySet<string>;
  rolesByAbsentUser: RolesByUser;
  authorId: string;
}): string[] {
  const { absentUserIds, directlyMentioned, mentionedRoleIds, rolesByAbsentUser, authorId } = params;
  const triggered = new Set<string>();
  for (const userId of absentUserIds) {
    if (userId === authorId) { continue; }
    if (directlyMentioned.has(userId)) {
      triggered.add(userId);
      continue;
    }
    const roles = rolesByAbsentUser.get(userId);
    if (roles && [...mentionedRoleIds].some((roleId) => roles.has(roleId))) {
      triggered.add(userId);
    }
  }
  return [...triggered];
}

/**
 * Message de rappel, sans notifier personne (l'appelant fixe `allowedMentions`
 * à aucun). La mention `<@…>` n'affiche donc qu'un nom cliquable : l'absent
 * n'est pas « ping » — justement.
 * @param entries Absents à rappeler, avec leur dernier jour d'absence `AAAA-MM-JJ`.
 * @returns Le texte du rappel.
 */
export function buildAbsenceReminder(entries: readonly { userId: string; endIso: string }[]): string {
  const line = (entry: { userId: string; endIso: string }): string =>
    `<@${entry.userId}> est absent·e jusqu'au ${toFrenchDate(entry.endIso)} inclus (retour prévu le ${toFrenchDate(addDays(entry.endIso, 1))})`;
  if (entries.length === 1) {
    return `💤 Petit rappel : ${line(entries[0])}.`;
  }
  const lines = entries.map((entry) => `• ${line(entry)}`).join("\n");
  return `💤 Petit rappel, ces membres sont absent·e·s :\n${lines}`;
}

/**
 * Rôles d'un membre absent, cache d'abord puis récupération. Rend `null` si le
 * membre est introuvable (parti du serveur, par exemple) : il ne compte alors
 * pour aucune mention de rôle.
 * @param guild Serveur du message.
 * @param userId Membre absent à résoudre.
 * @returns Son `GuildMember`, ou `null`.
 */
async function resolveMember(guild: Message["guild"], userId: string): Promise<GuildMember | null> {
  if (!guild) { return null; }
  const cached = guild.members.cache.get(userId);
  if (cached) { return cached; }
  try {
    return await guild.members.fetch(userId);
  } catch {
    return null;
  }
}

/**
 * Traite un message : si un membre absent y est appelé, répond par un rappel.
 *
 * Sortie rapide quand il n'y a aucune mention de membre ni de rôle (le cas de
 * loin le plus courant, `@everyone` compris) : aucune lecture de la base. Les
 * rôles des absents ne sont résolus (un appel Discord au plus par absent) que
 * si un rôle est mentionné.
 * @param client Client Discord.
 * @param message Message reçu (hors bots, filtré par l'appelant).
 */
export async function handleAbsenceMention(client: Client, message: Message): Promise<void> {
  const guild = message.guild;
  if (!guild) { return; }
  if (message.mentions.users.size === 0 && message.mentions.roles.size === 0) { return; }

  const bdd = await getBddInstance();
  const today = parisDateString(new Date());
  const active = await bdd.getActiveAbsences(guild.id, today);
  if (active.length === 0) { return; }

  const directlyMentioned = new Set(message.mentions.users.keys());
  // Le rôle `@everyone` porte l'identifiant du serveur : jamais un déclencheur.
  const mentionedRoleIds = new Set([...message.mentions.roles.keys()].filter((roleId) => roleId !== guild.id));

  const rolesByAbsentUser: RolesByUser = new Map();
  if (mentionedRoleIds.size > 0) {
    // Seuls les absents pas déjà mentionnés directement : ceux-là sont rappelés
    // de toute façon, inutile de résoudre leurs rôles. Résolution **en
    // parallèle** (discord.js met les requêtes en file en respectant les limites
    // de débit) : à froid, la latence passe de N récupérations en série à une
    // seule salve, au lieu de plusieurs secondes avant la réponse.
    const toResolve = active.filter((row) => !directlyMentioned.has(row.id_user));
    const resolved = await Promise.all(
      toResolve.map(async (row) => ({ id: row.id_user, member: await resolveMember(guild, row.id_user) })),
    );
    for (const { id, member } of resolved) {
      if (member) { rolesByAbsentUser.set(id, new Set(member.roles.cache.keys())); }
    }
  }

  const triggered = selectTriggeredAbsentees({
    absentUserIds: active.map((row) => row.id_user),
    directlyMentioned,
    mentionedRoleIds,
    rolesByAbsentUser,
    authorId: message.author.id,
  });
  if (triggered.length === 0) { return; }

  // Anti-flood : pas deux rappels du même absent dans le même salon coup sur coup.
  const toRemind = pickRemindable(message.channelId, triggered, Date.now());
  if (toRemind.length === 0) { return; }

  const endByUser = new Map(active.map((row) => [row.id_user, row.end_date]));
  const reminder = buildAbsenceReminder(toRemind.map((userId) => ({ userId, endIso: endByUser.get(userId) as string })));
  try {
    await message.reply({ content: reminder, allowedMentions: { parse: [] } });
  } catch (error) {
    await reportError(client, "handleAbsenceMention (reply)", error);
  }
}

/** Salon texte accessible, ou `null` : garde partagée par la publication et l'édition du registre. */
export async function fetchAbsenceTextChannel(client: Client, channelId: string): Promise<TextChannel | null> {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  return channel && channel.isTextBased() && !channel.isDMBased() ? (channel as TextChannel) : null;
}
