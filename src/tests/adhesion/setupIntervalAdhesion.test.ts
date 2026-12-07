import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

// Base jetable designee **avant** l'import : le singleton l'ouvre a son premier
// appel. Meme montage que `tests/check/checkBan.test.ts`.
const TMP_DIR = path.join(os.tmpdir(), "bgenji-setup-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.OWNER_ID = "owner-1";
process.env.INFO_SERV = "admin-channel-1";

import { getBddInstance, resetBddInstance, setBddRestoring } from "../../bdd/Bdd.js";
import { setupIntervalAdhesion } from "../../adhesion/setupIntervalAdhesion.js";
import { ITERATION_UNLIMITED } from "../../adhesion/iteration.js";
import { nextTransmissionAfter } from "../../adhesion/nextTransmission.js";
import {
  RECURRING_REMINDER_CAP_TEXTS,
  RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS,
  MAX_RECURRING_REMINDERS,
  recurringReminderCapReached,
  recurringReminderCapText,
} from "../../adhesion/setupIntervalAdhesion.js";
import type { ChatInputCommandInteraction, Client, GuildMember, TextChannel } from "discord.js";

/**
 * Ce que la pose d'un rappel **ecrit**, et ce qu'elle refuse d'ecrire.
 *
 * Les deux refus testes ici ont la meme forme et la meme raison d'etre a cet
 * endroit precis : `setupIntervalAdhesion` est le point de passage unique de
 * toute ecriture de rappel, alors que ses appelants sont deux et seront trois.
 * Un controle place chez l'appelant serait a refaire au suivant.
 */

/** Les reponses faites a l'auteur de la commande. */
type Trace = { followUps: string[] };

function fakeInteraction(trace: Trace): ChatInputCommandInteraction {
  const client = {
    users: { fetch: async (id: string) => ({ id, send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async () => ({ id: "log" }) }) },
  } as unknown as Client;
  return {
    client,
    guild: { id: "guild-1" },
    user: { id: "auteur-1" },
    followUp: async (payload: { content?: string }) => {
      trace.followUps.push(String(payload?.content ?? ""));
      return { id: "followup-" + trace.followUps.length };
    },
  } as unknown as ChatInputCommandInteraction;
}

function fakeClient(): Client {
  return {
    users: { fetch: async (id: string) => ({ id, send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async () => ({ id: "log" }) }) },
  } as unknown as Client;
}

type Row = { id: number, iteration: number, interval_days: number, nextTransmission: string };

async function tousLesRappels(): Promise<Row[]> {
  const bdd = await getBddInstance();
  return bdd.raw<Row>("SELECT * FROM AdhesionInterval", []);
}

/** Pose un rappel avec les valeurs par defaut, et rend ce qui a ete repondu. */
async function poser(nextTransmission: Date, iteration?: number): Promise<Trace> {
  const trace: Trace = { followUps: [] };
  await setupIntervalAdhesion(
    fakeClient(),
    fakeInteraction(trace),
    { message: "Pense a ton adhesion", channel: null, member: null, role: null },
    { intInterval: 14, nextTransmission, iteration },
  );
  return trace;
}

test("un rappel sans nombre d'envois est inscrit sans terme", async () => {
  await poser(new Date("2026-07-15T08:00:00Z"));

  const rows = await tousLesRappels();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].iteration, ITERATION_UNLIMITED);
  assert.equal(rows[0].nextTransmission, "2026-07-15 08:00:00");
});

test("un nombre d'envois est inscrit tel quel", async () => {
  const avant = (await tousLesRappels()).length;

  await poser(new Date("2026-08-01T08:00:00Z"), 3);

  const rows = await tousLesRappels();
  assert.equal(rows.length, avant + 1);
  assert.equal(rows[rows.length - 1].iteration, 3);
});

test("zero envoi n'ecrit rien, et le dit", async () => {
  // Sans ce refus, `iteration ? iteration : -1` inscrivait la sentinelle :
  // demander aucun envoi posait un rappel perpetuel.
  const avant = (await tousLesRappels()).length;

  const trace = await poser(new Date("2026-08-01T08:00:00Z"), 0);

  assert.equal((await tousLesRappels()).length, avant);
  assert.ok(trace.followUps.some((m) => m.includes("aucun envoi")));
});

test("une echeance incomprise n'ecrit rien, et le dit", async () => {
  // Le cas reel : `/adhesion-valide` attend `jj/mm/aaaa` et fabrique la date
  // sans la verifier. Une saisie en ISO — celle qu'on tape par habitude —
  // produit une date invalide, sur laquelle `toSQLiteDate` levait un
  // `RangeError` **apres** que le membre a recu « votre adhesion est
  // validee ». Aucun rappel de peremption n'etait pose, et rien ne le disait.
  const avant = (await tousLesRappels()).length;

  const trace = await poser(new Date("pas une date"), 1);

  assert.equal((await tousLesRappels()).length, avant);
  assert.ok(trace.followUps.some((m) => m.includes("jj/mm/aaaa")));
});

test("une cadence hors de portee n'ecrit rien non plus", async () => {
  // L'autre bout : l'option `interval` de `/get-adhesion` est du texte libre
  // que rien ne borne. Une cadence assez grande sort de ce que `Date` sait
  // representer, et le calcul de l'echeance levait alors dans `Intl` — donc
  // **avant** la garde ci-dessus, qu'il court-circuitait.
  const avant = (await tousLesRappels()).length;

  const trace = await poser(nextTransmissionAfter(new Date(), 999999999), 1);

  assert.equal((await tousLesRappels()).length, avant);
  assert.ok(trace.followUps.some((m) => m.includes("invalide")));
});

test("la confirmation annonce la date, pas « dans 0 jours »", async () => {
  // La visibilite : `/adhesion-valide` pose un rappel a cadence nulle, dont
  // l'echeance est une date de peremption. Le message annoncait pourtant la
  // cadence, donc « dans 0 jours ».
  const trace = await poser(new Date("2026-09-30T08:00:00Z"), 1);

  const unix = Math.floor(Date.parse("2026-09-30T08:00:00Z") / 1000);
  assert.ok(trace.followUps.some((m) => m.includes("<t:" + unix + ":F>")));
  assert.ok(!trace.followUps.some((m) => m.includes("0 jours")));
});

test("un rappel sans terme annonce sa cadence", async () => {
  const trace = await poser(new Date("2026-09-30T08:00:00Z"));

  assert.ok(trace.followUps.some((m) => m.includes("tous les **14 jours**")));
});

/** Rappel vers un membre, pour un auteur et un serveur donnés. */
type Cible = { author: string; guild: string; message: string | null; iteration?: number; locale?: string; intInterval?: number };

async function poserVersMembre(cible: Cible): Promise<Trace> {
  const trace: Trace = { followUps: [] };
  const interaction = {
    ...fakeInteraction(trace),
    guild: { id: cible.guild },
    user: { id: cible.author },
    locale: cible.locale,
  } as unknown as ChatInputCommandInteraction;
  await setupIntervalAdhesion(
    fakeClient(),
    interaction,
    { message: cible.message, channel: null, member: { id: "membre-1" } as unknown as GuildMember, role: null },
    { intInterval: cible.intInterval ?? 7, nextTransmission: new Date("2026-10-01T08:00:00Z"), iteration: cible.iteration },
  );
  return trace;
}

async function rappelsDe(author: string, guild: string): Promise<{ message: string }[]> {
  const bdd = await getBddInstance();
  return bdd.raw<{ message: string }>("SELECT message FROM AdhesionInterval WHERE author_id = ? AND guild_id = ?", [author, guild]);
}

test("setupIntervalAdhesion_nullMessage_savedAsEmptyString", async () => {
  await poserVersMembre({ author: "auteur-vide", guild: "guild-1", message: null });

  assert.deepEqual(await rappelsDe("auteur-vide", "guild-1"), [{ message: "" }]);
});

test("setupIntervalAdhesion_sixthRecurringCustomDmReminder_refusedFrNotSaved", async () => {
  for (let i = 0; i < MAX_RECURRING_REMINDERS; i++) {
    await poserVersMembre({ author: "auteur-cap", guild: "guild-1", message: "Texte libre" });
  }

  const trace = await poserVersMembre({ author: "auteur-cap", guild: "guild-1", message: "Texte libre" });

  assert.equal((await rappelsDe("auteur-cap", "guild-1")).length, MAX_RECURRING_REMINDERS);
  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.fr]);
});

test("setupIntervalAdhesion_capReachedEnglishLocale_refusalInEnglish", async () => {
  const trace = await poserVersMembre({ author: "auteur-cap", guild: "guild-1", message: "Texte libre", locale: "en-US" });

  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.en]);
});

test("setupIntervalAdhesion_capReachedOtherGuild_refusedNotSaved", async () => {
  // Le plafond vaut tous serveurs confondus : un second serveur BlueGenji ne
  // le double pas.
  const trace = await poserVersMembre({ author: "auteur-cap", guild: "guild-2", message: "Texte libre" });

  assert.equal((await rappelsDe("auteur-cap", "guild-2")).length, 0);
  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.fr]);
});

test("setupIntervalAdhesion_capReachedFiniteRecurringReminder_refused", async () => {
  // Un rappel à nombre d'envois fini mais à cadence est récurrent : compté.
  const trace = await poserVersMembre({ author: "auteur-cap", guild: "guild-1", message: "Texte libre", iteration: 1 });

  assert.equal((await rappelsDe("auteur-cap", "guild-1")).length, MAX_RECURRING_REMINDERS);
  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.fr]);
});

test("setupIntervalAdhesion_capReachedExpiryReminderWithoutInterval_saved", async () => {
  // Le rappel de péremption de /adhesion-valide (cadence 0, un envoi) n'est
  // pas récurrent : jamais refusé par le plafond.
  await poserVersMembre({ author: "auteur-cap", guild: "guild-1", message: "Texte libre", intInterval: 0, iteration: 1 });

  assert.equal((await rappelsDe("auteur-cap", "guild-1")).length, MAX_RECURRING_REMINDERS + 1);
});

test("setupIntervalAdhesion_capReachedDefaultTextToMember_refusedNotSaved", async () => {
  // Le texte par défaut vers un membre ou un rôle (jusqu'à 50 messages privés
  // par envoi) est récurrent comme un autre : compté.
  const trace = await poserVersMembre({ author: "auteur-cap", guild: "guild-1", message: null });

  assert.equal((await rappelsDe("auteur-cap", "guild-1")).length, MAX_RECURRING_REMINDERS + 1);
  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.fr]);
});

test("setupIntervalAdhesion_capReachedChannelOnlyReminder_refusedNotSaved", async () => {
  // Un rappel récurrent vers un salon seul n'échappe plus au plafond.
  const trace: Trace = { followUps: [] };
  const interaction = {
    ...fakeInteraction(trace),
    guild: { id: "guild-3" },
    user: { id: "auteur-cap" },
  } as unknown as ChatInputCommandInteraction;
  await setupIntervalAdhesion(
    fakeClient(),
    interaction,
    { message: "spam", channel: { id: "salon-1" } as unknown as TextChannel, member: null, role: null },
    { intInterval: 1, nextTransmission: new Date("2026-10-01T08:00:00Z") },
  );

  assert.equal((await rappelsDe("auteur-cap", "guild-3")).length, 0);
  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.fr]);
});

test("setupIntervalAdhesion_capCountsChannelAndDefaultTextReminders", async () => {
  // Rappels récurrents mêlés (texte par défaut ou personnalisé) : le sixième, sur un autre serveur, est refusé.
  for (let i = 0; i < MAX_RECURRING_REMINDERS; i++) {
    await poserVersMembre({ author: "auteur-mixte", guild: "guild-1", message: i % 2 === 0 ? null : "Texte" });
  }

  const trace = await poserVersMembre({ author: "auteur-mixte", guild: "guild-2", message: null });

  assert.equal((await rappelsDe("auteur-mixte", "guild-2")).length, 0);
  assert.deepEqual(trace.followUps, [RECURRING_REMINDER_CAP_TEXTS.fr]);
});

test("setupIntervalAdhesion_capRefusal_namesOtherServersInBothLanguages", () => {
  assert.match(RECURRING_REMINDER_CAP_TEXTS.fr, /tous serveurs confondus/);
  assert.match(RECURRING_REMINDER_CAP_TEXTS.fr, /serveur où il a été posé/);
  assert.match(RECURRING_REMINDER_CAP_TEXTS.en, /across all servers/);
  assert.match(RECURRING_REMINDER_CAP_TEXTS.en, /server where it was set/);
});

test("setupIntervalAdhesion_expiryRemindersWithoutInterval_doNotUseSlots", async () => {
  // Des rappels de péremption à texte (cadence 0) ne prennent pas de place :
  // l'auteur pose encore un rappel récurrent.
  for (let i = 0; i < MAX_RECURRING_REMINDERS; i++) {
    await poserVersMembre({ author: "auteur-peremption", guild: "guild-1", message: "Péremption", intInterval: 0, iteration: 1 });
  }

  const trace = await poserVersMembre({ author: "auteur-peremption", guild: "guild-1", message: "Texte libre" });

  assert.equal((await rappelsDe("auteur-peremption", "guild-1")).length, MAX_RECURRING_REMINDERS + 1);
  assert.ok(!trace.followUps.includes(RECURRING_REMINDER_CAP_TEXTS.fr));
});

test("setupIntervalAdhesion_englishLocaleScheduled_confirmationInEnglish", async () => {
  const trace = await poserVersMembre({ author: "auteur-en", guild: "guild-1", message: null, locale: "en-US" });

  assert.equal(trace.followUps.length, 1);
  assert.match(trace.followUps[0], /^Reminder scheduled\. Next send <t:\d+:F>/);
  assert.match(trace.followUps[0], /then every \*\*7 days\*\*/);
});

test("setupIntervalAdhesion_databaseUnavailableUncapped_repliesFailureWithoutThrow", async () => {
  await resetBddInstance();
  setBddRestoring(true);
  try {
    const trace = await poserVersMembre({ author: "auteur-restore", guild: "guild-1", message: null });

    assert.deepEqual(trace.followUps, ["Echec de la programmation ! Veuillez réessayer !"]);
  } finally {
    setBddRestoring(false);
    await getBddInstance();
  }
});

/** Écrit directement un rappel de `author` (cadence `intervalDays`) sur `guild`. */
async function rappelBrut(author: string, guild: string, intervalDays: number): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.write(
    "INSERT INTO AdhesionInterval (message, guild_id, channel_id, member_id, role_id, author_id, interval_days, nextTransmission, iteration) "
      + "VALUES ('', ?, NULL, 'm-1', NULL, ?, ?, '2026-10-01 08:00:00', -1)",
    [guild, author, intervalDays],
  );
}

test("recurringReminderCapReached_fourRecurringReminders_returnsFalse", async () => {
  for (let i = 0; i < MAX_RECURRING_REMINDERS - 1; i++) await rappelBrut("pre-quatre", "guild-1", 7);

  const actual = await recurringReminderCapReached("pre-quatre");

  assert.equal(actual, false);
});

test("recurringReminderCapReached_fiveRecurringRemindersAcrossServers_returnsTrue", async () => {
  for (let i = 0; i < 3; i++) await rappelBrut("pre-cinq", "guild-1", 7);
  for (let i = 0; i < 2; i++) await rappelBrut("pre-cinq", "guild-2", 30);

  const actual = await recurringReminderCapReached("pre-cinq");

  assert.equal(actual, true);
});

test("recurringReminderCapReached_onlyExpiryReminders_returnsFalse", async () => {
  for (let i = 0; i < MAX_RECURRING_REMINDERS; i++) await rappelBrut("pre-peremption", "guild-1", 0);

  const actual = await recurringReminderCapReached("pre-peremption");

  assert.equal(actual, false);
});

test("recurringReminderCapReached_databaseRestoring_returnsFalse", async () => {
  await resetBddInstance();
  setBddRestoring(true);
  try {
    const actual = await recurringReminderCapReached("pre-cinq");

    assert.equal(actual, false);
  } finally {
    setBddRestoring(false);
    await getBddInstance();
  }
});

test("recurringReminderCapText_ownerOrPresident_allServersText", () => {
  assert.equal(recurringReminderCapText("owner-1", "fr"), RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS.fr);
  assert.equal(recurringReminderCapText("owner-1", "en"), RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS.en);
  assert.match(RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS.fr, /tous les serveurs/);
  assert.match(RECURRING_REMINDER_CAP_TEXTS_ALL_SERVERS.en, /every server/);
});

test("recurringReminderCapText_otherStaff_currentServerTextPointsToOwnerOrPresidency", () => {
  assert.equal(recurringReminderCapText("auteur-1", "fr"), RECURRING_REMINDER_CAP_TEXTS.fr);
  assert.match(RECURRING_REMINDER_CAP_TEXTS.fr, /titulaire du bot ou à la présidence/);
  assert.match(RECURRING_REMINDER_CAP_TEXTS.en, /bot's owner or the presidency/);
});

test("ferme la base a la fin de la suite", async () => {
  // `resetBddInstance` attend que SQLite relâche le fichier : le dossier
  // temporaire peut alors être effacé, y compris sous Windows.
  assert.equal(await resetBddInstance(), true);
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  assert.equal(fs.existsSync(TMP_DIR), false);
});
