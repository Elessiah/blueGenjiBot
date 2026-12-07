import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

// Base jetable désignée avant l'import : un rappel enregistré y serait écrit.
const TMP_DIR = path.join(os.tmpdir(), "bgenji-get-adhesion-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.ADHESIONS_PATH = TMP_DIR;
process.env.OWNER_ID = "owner-1";
process.env.INFO_SERV = "admin-channel-1";

import { getAdhesion } from "../../commandsHandlers/adhesions/getAdhesion.js";
import { reserveStaffDm, resetStaffDmQuotaForTests, STAFF_DM_LIMIT } from "../../check/staffDmQuota.js";
import { getBddInstance, resetBddInstance } from "../../bdd/Bdd.js";
import { MAX_RECURRING_REMINDERS, RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS } from "../../adhesion/setupIntervalAdhesion.js";
import type { ChatInputCommandInteraction, Client } from "discord.js";

const EVERYONE_NOTICE = "Envoi refusé : le rôle @​everyone ne peut pas être visé, " +
  "il enverrait les adhésions en message privé à tout le serveur. " +
  "Visez un rôle plus restreint, ou envoyez-les dans un salon !";
const PENDING = "reply Envoi des adhésions en cours...";

type Setup = {
  /** Le rôle visé est `@everyone` (même identifiant que le serveur). */
  everyone?: boolean;
  /** Nombre de membres (hors bots) du rôle visé. */
  members?: number;
  /** Valeur de l'option `interval`, ou `null`. */
  interval?: string | null;
  /** L'auteur est le propriétaire du bot (sinon : aucune permission). */
  admin?: boolean;
  /** La récupération des membres du serveur lève (cache incomplet). */
  fetchFails?: boolean;
  /** Le cache paraît incomplet : chaque lecture du rôle récupérerait le serveur. */
  incompleteCache?: boolean;
  /** Compteur des récupérations complètes des membres du serveur. */
  fetches?: number;
  /** Un salon est aussi demandé. */
  channel?: boolean;
  /** Valeur de l'option `message`, ou absente. */
  message?: string;
  /** Le premier membre du rôle a fermé ses messages privés. */
  firstMemberClosed?: boolean;
  /** Langue du client Discord de l'auteur. */
  locale?: string;
  /** Le salon demandé refuse le message (permissions). */
  channelFails?: boolean;
};

/**
 * Fausse interaction `/get-adhesion` : chaque réponse et chaque MP passent
 * dans `trace`. Le cache des membres est complet : aucune récupération.
 * @param trace Trace ordonnée des sorties.
 * @param setup Rôle visé et options.
 * @returns L'interaction.
 */
function fakeInteraction(trace: string[], setup: Setup): ChatInputCommandInteraction {
  const record = (kind: string) => async (payload: { content?: string } | string) => {
    trace.push(kind + " " + (typeof payload === "string" ? payload : payload.content ?? ""));
    return { id: "m-" + trace.length };
  };
  const closed = async () => { throw new Error("Cannot send messages to this user"); };
  const users = Array.from({ length: setup.members ?? 0 }, (_, i) => ({
    user: { id: "u" + i, bot: false, send: setup.firstMemberClosed && i === 0 ? closed : record("dm:u" + i) },
  }));
  const cache = new Map(users.map((m) => [m.user.id, m]));
  const fetch = async () => {
    setup.fetches = (setup.fetches ?? 0) + 1;
    if (setup.fetchFails) throw new Error("Members didn't arrive in time.");
  };
  const incomplete = setup.fetchFails || setup.incompleteCache;
  const guild = { id: "guild-1", memberCount: cache.size + (incomplete ? 1 : 0), members: { cache, fetch } };
  const role = {
    id: setup.everyone ? "guild-1" : "role-1",
    name: setup.everyone ? "@everyone" : "Membres",
    guild,
    members: { values: () => users.values() },
  };
  const author = { id: setup.admin === false ? "author" : "owner-1", send: record("dm:author") };
  return {
    guild,
    user: author,
    member: author,
    channel: null,
    locale: setup.locale,
    client: {} as Client,
    reply: record("reply"),
    followUp: record("followUp"),
    options: {
      getString: (name: string) => {
        if (name === "interval") return setup.interval ?? null;
        if (name === "message") return setup.message ?? null;
        return null;
      },
      getChannel: () => (setup.channel ? { name: "general", guild, send: setup.channelFails ? closed : record("channel:general") } : null),
      getMember: () => null,
      getRole: () => role,
    },
  } as unknown as ChatInputCommandInteraction;
}

// Fichiers d'adhésion valides : un envoi qui part va jusqu'au bout.
fs.writeFileSync(path.join(TMP_DIR, "adhesion.pdf"), "adhesion");
fs.writeFileSync(path.join(TMP_DIR, "statut.pdf"), "statut");
fs.writeFileSync(path.join(TMP_DIR, "paths.json"), JSON.stringify({
  adhesion: path.join(TMP_DIR, "adhesion.pdf"), adhesionName: "adhesion.pdf",
  status: path.join(TMP_DIR, "statut.pdf"), statusName: "statut.pdf",
}));
const PAPERS = "Voici les papiers pour l'adhésion à l'association BlueGenji :";
const PERMISSION_WARNING = "\nVous n'avez pas les permissions pour envoyer un message ailleurs que dans vos MP !";

/** Nombre de rappels enregistrés dans la base jetable. */
async function rappelsEnregistres(): Promise<number> {
  const bdd = await getBddInstance();
  return (await bdd.raw<{ n: number }>("SELECT COUNT(*) AS n FROM AdhesionInterval", []))[0].n;
}

// Chaque cas part d'un quota vide : tout envoi du staff y compte.
beforeEach(() => resetStaffDmQuotaForTests());

const quietClient = { users: { fetch: async () => ({ send: async () => ({}) }) }, channels: { fetch: async () => ({ send: async () => ({}) }) } } as unknown as Client;

test("@everyone refusé à l'envoi : réponse claire, aucun MP", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { everyone: true }));
  assert.deepEqual(trace, [PENDING, "followUp " + EVERYONE_NOTICE]);
});

test("@everyone refusé à la création d'un rappel : rien n'est enregistré ni envoyé", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { everyone: true, interval: "30" }));
  assert.deepEqual(trace, [PENDING, "followUp " + EVERYONE_NOTICE]);
  assert.equal(await rappelsEnregistres(), 0);
});

test("rappel vers un rôle de 51 membres : refusé avant tout envoi, rien n'est enregistré", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { members: 51, interval: "30" }));
  assert.deepEqual(trace, [PENDING, "followUp Envoi en message privé refusé : Le rôle « Membres » compte 51 membres, " +
    "au-delà de la limite de 50 messages privés par envoi. Aucun membre n'a reçu les adhésions en message privé. " +
    "Visez un rôle plus restreint, ou envoyez-les dans un salon ! Aucun rappel n'a été enregistré."]);
  assert.equal(await rappelsEnregistres(), 0);
});

test("sans permission, @everyone n'est pas refusé : l'auteur reçoit sa propre copie", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { everyone: true, admin: false }));
  assert.deepEqual(trace, [PENDING, "dm:author " + PAPERS + PERMISSION_WARNING, "followUp Envoi réussi !"]);
});

test("intervalle illisible : aucun rappel, l'envoi immédiat suit son cours sans refus de plafond", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { members: 51, interval: "abc" }));
  // Le plafond est vérifié à l'envoi même : refus en MP, aucun rappel.
  assert.equal(trace.some((t) => t.includes("Aucun rappel")), false);
  assert.equal(trace.some((t) => t.startsWith("dm:u")), false);
  assert.ok(trace.some((t) => t.startsWith("dm:author Envoi en message privé refusé")));
  // La réponse à la commande répète le refus : l'auteur aux MP fermés le voit.
  assert.ok((trace.at(-1) ?? "").startsWith("followUp Échec de l'envoi !\nEnvoi en message privé refusé : Le rôle « Membres » compte 51 membres"));
});

test("rappel vers un rôle illisible : refusé, rien n'est enregistré ni envoyé", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { members: 3, interval: "30", fetchFails: true }));
  assert.deepEqual(trace, [PENDING, "followUp Echec de l'envoi des adhésions en message privé aux membres du rôle « Membres » : " +
    "Discord n'a pas permis de les lire, aucun ne les a reçus. Réessayez plus tard en ne visant que ce rôle ! " +
    "Aucun rappel n'a été enregistré."]);
  assert.equal(await rappelsEnregistres(), 0);
});

test("@everyone avec un salon : refusé en entier, l'avis dit que le salon n'a rien reçu", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { everyone: true, channel: true }));
  assert.deepEqual(trace, [PENDING, "followUp " + EVERYONE_NOTICE +
    " Rien n'est parti, pas même dans le salon demandé : relancez la commande sans ce rôle."]);
});

test("rôle de 50 membres : tous servis, envoi réussi", async () => {
  const trace: string[] = [];
  await getAdhesion(quietClient, fakeInteraction(trace, { members: 50, interval: null }));
  assert.equal(trace.filter((t) => t.startsWith("dm:u")).length, 50);
  assert.equal(trace.at(-1), "followUp Envoi réussi !");
});

// Dernier du fichier : le rappel accepté écrit dans la base jetable.
test("rappel accepté : les membres lus pour le plafond servent à l'envoi, sans seconde récupération", async () => {
  const trace: string[] = [];
  const setup: Setup = { members: 3, interval: "30", incompleteCache: true };
  await getAdhesion(quietClient, fakeInteraction(trace, setup));
  assert.equal(setup.fetches, 1);
  assert.equal(trace.filter((t) => t.startsWith("dm:u")).length, 3);
  assert.ok(trace.includes("followUp Envoi réussi !"));
});

test("getAdhesion_staffMessageToRoleOverQuota_refusedNoDm", async () => {
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT; i++) reserveStaffDm("owner-1");
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2, message: "Texte libre" }));

  assert.equal(trace.length, 2);
  assert.match(trace[1], /^followUp Limite de 10 envois par heure atteinte/);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_staffRoleWithoutMessageOverQuota_refusedNoDm", async () => {
  // Texte par défaut compris : un envoi du staff à un rôle compte.
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT; i++) reserveStaffDm("owner-1");
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2 }));

  assert.equal(trace.filter((t) => t.startsWith("dm:u")).length, 0);
  assert.match(trace[1], /^followUp Limite de 10 envois par heure atteinte/);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_roleSendPartlyFailed_quotaNotReleased", async () => {
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");
  await getAdhesion(quietClient, fakeInteraction([], { members: 3, message: "Texte libre", firstMemberClosed: true }));
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 3, message: "Texte libre" }));

  assert.match(trace[1], /^followUp Limite de 10 envois par heure atteinte/);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_englishLocale_repliesInEnglish", async () => {
  resetStaffDmQuotaForTests();
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2, locale: "en-US" }));

  assert.equal(trace[0], "reply Sending the membership papers...");
  assert.ok(trace.includes("followUp Sent successfully!"));
});

test("getAdhesion_memberDmDeliveredChannelFailed_quotaKept", async () => {
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");
  await getAdhesion(quietClient, fakeInteraction([], { members: 2, message: "Texte libre", channel: true, channelFails: true }));
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2, message: "Texte libre" }));

  assert.match(trace[1], /^followUp Limite de 10 envois par heure atteinte/);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_roleOverCapImmediateSend_quotaReleased", async () => {
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");
  await getAdhesion(quietClient, fakeInteraction([], { members: 51, message: "Texte libre" }));
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2, message: "Texte libre" }));

  assert.equal(trace.filter((t) => t.startsWith("dm:u")).length, 2);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_memberDmFailed_quotaReleased", async () => {
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");
  await getAdhesion(quietClient, fakeInteraction([], { members: 1, message: "Texte libre", firstMemberClosed: true }));
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2, message: "Texte libre" }));

  assert.equal(trace.filter((t) => t.startsWith("dm:u")).length, 2);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_englishLocaleRoleOverCapReminderWithChannel_refusalInEnglish", async () => {
  resetStaffDmQuotaForTests();
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 51, interval: "7", channel: true, locale: "en-US" }));

  assert.equal(trace.length, 2);
  assert.match(trace[1], /^followUp DM sending refused: The role “Membres” has 51 members/);
  assert.match(trace[1], / No reminder was saved\. Nothing was sent, not even in the requested channel/);
});

test("getAdhesion_englishLocaleImmediateOverCap_refusalInEnglish", async () => {
  resetStaffDmQuotaForTests();
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 51, locale: "en-US" }));

  const reply = trace.find((t) => t.startsWith("followUp Sending failed!"));
  assert.match(reply ?? "", /\nDM sending refused: The role “Membres” has 51 members/);
});

test("getAdhesion_overQuotaRoleReminder_refusedBeforeMemberFetch", async () => {
  // Au bout du quota, la liste des membres du serveur n'est plus relue chez
  // Discord : le refus du quota vient avant la lecture du rôle.
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT; i++) reserveStaffDm("owner-1");
  const trace: string[] = [];
  const setup: Setup = { members: 3, interval: "7", incompleteCache: true };

  await getAdhesion(quietClient, fakeInteraction(trace, setup));

  assert.equal(setup.fetches ?? 0, 0);
  assert.match(trace[1], /^followUp Limite de 10 envois par heure atteinte/);
  resetStaffDmQuotaForTests();
});

test("getAdhesion_roleRefusedByCheck_sendReleasedAttemptKept", async () => {
  // Un rôle refusé (51 membres) n'envoie rien : l'envoi est rendu, l'essai
  // reste compté (le compte peut encore envoyer ; il ne relit pas sans fin).
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");
  await getAdhesion(quietClient, fakeInteraction([], { members: 51, interval: "30" }));
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 2, message: "Texte libre" }));

  assert.doesNotMatch(trace[1] ?? "", /Limite de/);
  resetStaffDmQuotaForTests();
});

/** Donne à l'auteur `owner-1` le plafond de rappels récurrents, sur un autre serveur. */
async function remplirPlafond(): Promise<void> {
  const bdd = await getBddInstance();
  for (let i = 0; i < MAX_RECURRING_REMINDERS; i++) {
    await bdd.write(
      "INSERT INTO AdhesionInterval (message, guild_id, channel_id, member_id, role_id, author_id, interval_days, nextTransmission, iteration) "
        + "VALUES ('', 'guild-2', NULL, 'm-1', NULL, 'owner-1', 7, '2026-10-01 08:00:00', -1)",
      [],
    );
  }
}

/** Retire les rappels de `owner-1` posés par {@link remplirPlafond} ou par un cas précédent. */
async function viderRappels(): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.write("DELETE FROM AdhesionInterval WHERE author_id = 'owner-1'", []);
}

test("getAdhesion_authorAtCapRoleReminder_refusedBeforeQuotaFetchAndSend", async () => {
  await viderRappels();
  await remplirPlafond();
  const trace: string[] = [];
  const setup: Setup = { members: 3, interval: "7", incompleteCache: true };

  await getAdhesion(quietClient, fakeInteraction(trace, setup));

  assert.deepEqual(trace, [PENDING, "followUp " + RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS.fr + " Rien n'a été envoyé."]);
  assert.equal(setup.fetches ?? 0, 0);
  // Quota intact : les STAFF_DM_LIMIT envois de l'heure restent disponibles.
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");
  assert.equal(reserveStaffDm("owner-1").allowed, true);
  assert.equal(await rappelsEnregistres(), MAX_RECURRING_REMINDERS);
});

test("getAdhesion_authorAtCapEnglishLocale_refusalInEnglish", async () => {
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 3, interval: "7", locale: "en-US" }));

  assert.equal(trace[1], "followUp " + RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS.en + " Nothing was sent.");
});

test("getAdhesion_authorAtCapWithoutInterval_immediateSendProceeds", async () => {
  const trace: string[] = [];

  await getAdhesion(quietClient, fakeInteraction(trace, { members: 3, interval: null }));

  assert.equal(trace.filter((t) => t.startsWith("dm:u")).length, 3);
  assert.equal(trace.at(-1), "followUp Envoi réussi !");
  await viderRappels();
});

test("getAdhesion_closeDatabase", async () => {
  assert.equal(await resetBddInstance(), true);
});
