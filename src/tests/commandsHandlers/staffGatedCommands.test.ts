import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

const TMP_DIR = path.join(os.tmpdir(), "bgenji-staff-gate-" + randomUUID());
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.ADHESIONS_PATH = TMP_DIR;
process.env.OWNER_ID = "owner-1";
process.env.PRESIDENT = "president-1";
process.env.INFO_SERV = "log-channel";
process.env.SERV_GENJI = "guild-genji";
process.env.SERV_RIVALS = "guild-rivals";

import type { ChatInputCommandInteraction, Client } from "discord.js";
import { closeBddInstance, getBddInstance } from "../../bdd/Bdd.js";
import { adhesionPerimee } from "../../commandsHandlers/adhesions/adhesionPerimee.js";
import { deleteSetupAdhesion, DELETE_REMINDER_TEXTS } from "../../commandsHandlers/adhesions/deleteSetupAdhesion.js";
import { displaySetupAdhesion, REMINDERS_UNAVAILABLE_TEXT } from "../../commandsHandlers/adhesions/displaySetupAdhesion.js";
import { adhesionValide } from "../../commandsHandlers/adhesions/adhesionValide.js";
import { loadAdhesionFiles } from "../../commandsHandlers/adhesions/loadAdhesionFiles.js";
import { banlist, BANLIST_REFUSAL, BANLIST_UNAVAILABLE, canReadBanList } from "../../commandsHandlers/ban/banlist.js";
import { resetStaffGateLogForTests, STAFF_ONLY_REFUSAL } from "../../check/requireStaff.js";
import { ADHESION_PERIMEE_MESSAGE_MAX, fillBlueCommands } from "../../config/fillBlueCommands.js";
import { reserveStaffDm, resetStaffDmQuotaForTests, STAFF_DM_LIMIT } from "../../check/staffDmQuota.js";

/** Épuise le quota des messages privés du staff de `authorId`. */
function exhaustStaffDmQuota(authorId: string): void {
  for (let i = 0; i < STAFF_DM_LIMIT; i++) reserveStaffDm(authorId);
}

type Sent = { content?: string };

/** Faux client : les lignes du journal Discord vont dans `logs`. */
function fakeClient(logs: string[]): Client {
  return {
    users: { fetch: async () => ({ username: "x", send: async () => ({ id: "dm" }) }) },
    channels: { fetch: async () => ({ send: async (p: Sent) => { logs.push(p.content ?? ""); return { id: "log" }; } }) },
    guilds: { fetch: async () => ({ name: "g" }) },
  } as unknown as Client;
}

type Options = {
  authorId?: string;
  guildId?: string | null;
  locale?: string;
  integer?: number | null;
  /** Auteur administrateur du serveur : `checkPermissions` l'accepte. */
  serverAdmin?: boolean;
  /** Le message privé à la cible échoue (messages privés fermés). */
  dmFails?: boolean;
  /** Descriptions des embeds envoyés en réponse. */
  embeds?: string[];
  /** Valeurs des options texte, par nom. */
  strings?: Record<string, string>;
  /** `deferReply` lève (interaction expirée). */
  deferFails?: boolean;
  /** La cible désignée n'est pas membre du serveur. */
  noMember?: boolean;
  /** Une pièce jointe est donnée à l'option `adhesion`. */
  attachment?: boolean;
};

/**
 * Fausse interaction. Sans `authorId` propriétaire, `checkPermissions` refuse
 * (ni membre en cache, ni salon).
 */
function fakeInteraction(replies: string[], dms: string[], opts: Options = {}): ChatInputCommandInteraction {
  const authorId = opts.authorId ?? "123456789012345678";
  const target = {
    id: "target-1",
    toString: () => "<@target-1>",
    send: async (p: Sent | string) => {
      if (opts.dmFails) { throw new Error("Cannot send messages to this user"); }
      dms.push(typeof p === "string" ? p : p.content ?? "");
      return { id: "dm" };
    },
  };
  const record = async (p: Sent & { embeds?: { data: { description?: string } }[] }) => {
    replies.push(p.content ?? "");
    for (const embed of p.embeds ?? []) { opts.embeds?.push(embed.data.description ?? ""); }
    return {};
  };
  const guildId = opts.guildId ?? "guild-genji";
  const guild = opts.serverAdmin
    ? { id: guildId, members: { cache: { get: () => ({ guild: { id: guildId }, roles: { cache: { get: () => undefined } } }) } } }
    : null;
  const channel = opts.serverAdmin ? { permissionsFor: () => ({ has: () => true }) } : null;
  return {
    user: { id: authorId },
    member: { id: authorId },
    guildId,
    guild,
    channel,
    locale: opts.locale ?? "fr",
    client: fakeClient([]),
    reply: record,
    editReply: record,
    followUp: record,
    deferReply: async () => {
      if (opts.deferFails) { throw new Error("Unknown interaction"); }
      return {};
    },
    options: {
      getUser: () => target,
      getMember: () => (opts.noMember ? null : { user: target }),
      getString: (name: string) => opts.strings?.[name] ?? null,
      getInteger: () => opts.integer ?? null,
      getAttachment: (name: string) => (opts.attachment && name === "adhesion" ? { url: "https://cdn.example/attestation.pdf" } : null),
    },
  } as unknown as ChatInputCommandInteraction;
}

beforeEach(() => resetStaffGateLogForTests());

after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

async function insertReminder(guildId = "guild-genji"): Promise<number> {
  const bdd = await getBddInstance();
  const rows = await bdd.writeReturning<{ id: number }>(
    "INSERT INTO AdhesionInterval (message, guild_id, member_id, author_id, interval_days) VALUES ('m', ?, 'target-1', 'owner-1', 30) RETURNING id", [guildId]);
  return rows[0].id;
}

async function reminderExists(id: number): Promise<boolean> {
  const bdd = await getBddInstance();
  return (await bdd.raw("SELECT 1 FROM AdhesionInterval WHERE id = ?", [id])).length === 1;
}

test("adhesionPerimee_member_refusedAndNoDirectMessage", async () => {
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.fr]);
  assert.deepEqual(dms, []);
});

test("adhesionPerimee_owner_sendsDirectMessage", async () => {
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms, { authorId: "owner-1" }));

  assert.equal(dms.length, 1);
  assert.deepEqual(replies, ["Message d'adhésion périmée envoyé à <@target-1> !"]);
});

test("adhesionPerimee_eleventhMessageWithinHour_refusedByQuota", async () => {
  const dms: string[] = [];
  for (let i = 0; i < 10; i++) {
    await adhesionPerimee(fakeClient([]), fakeInteraction([], dms, { authorId: "president-1" }));
  }
  const replies: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms, { authorId: "president-1", locale: "en-US" }));

  assert.equal(dms.length, 10);
  assert.match(replies[0], /^Limit of 10 sends per hour reached: try again in \d+ min\.$/);
});

test("deleteSetupAdhesion_member_refusedAndReminderKept", async () => {
  const id = await insertReminder();
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { integer: id }));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.fr]);
  assert.equal(await reminderExists(id), true);
});

test("deleteSetupAdhesion_owner_deletesReminder", async () => {
  const id = await insertReminder();
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1", integer: id }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.fr.deleted(id)]);
  assert.equal(await reminderExists(id), false);
});

test("deleteSetupAdhesion_ownerUnknownId_repliesNotFound", async () => {
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1", integer: 999_999, locale: "en-GB" }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.en.notFound(999_999)]);
});

test("displaySetupAdhesion_member_refusedWithoutList", async () => {
  await insertReminder();
  const replies: string[] = [];

  await displaySetupAdhesion(fakeClient([]), fakeInteraction(replies, []));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.fr]);
});

test("adhesionValide_member_repliesRefusalInsteadOfSilence", async () => {
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionValide(fakeClient([]), fakeInteraction(replies, dms, { locale: "en-US" }));

  assert.deepEqual(replies, [STAFF_ONLY_REFUSAL.en]);
  assert.deepEqual(dms, []);
});

test("loadAdhesionFiles_member_discordLogNamesNoAccount", async () => {
  const logs: string[] = [];
  const replies: string[] = [];

  await loadAdhesionFiles(fakeClient(logs), fakeInteraction(replies, []));

  assert.deepEqual(replies, ["Tu n'as pas le droit de charger les fichiers d'adhésion."]);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /123456789012345678/);
});

test("canReadBanList_ownerFromPartnerGuild_allowed", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { authorId: "owner-1", guildId: "partner" }), async () => false);

  assert.equal(actual, true);
});

test("canReadBanList_presidentFromPartnerGuild_allowed", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { authorId: "president-1", guildId: "partner" }), async () => false);

  assert.equal(actual, true);
});

test("canReadBanList_partnerGuildAdmin_refusedWithoutCheckingRole", async () => {
  let checked = false;

  const actual = await canReadBanList(fakeInteraction([], [], { guildId: "partner" }), async () => { checked = true; return true; });

  assert.equal(actual, false);
  assert.equal(checked, false);
});

test("canReadBanList_blueGenjiStaff_allowed", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { guildId: "guild-rivals" }), async () => true);

  assert.equal(actual, true);
});

test("canReadBanList_blueGenjiMember_refused", async () => {
  const actual = await canReadBanList(fakeInteraction([], [], { guildId: "guild-genji" }), async () => false);

  assert.equal(actual, false);
});

test("banlist_partnerGuildAdmin_repliesRefusal", async () => {
  const replies: string[] = [];

  await banlist(fakeClient([]), fakeInteraction(replies, [], { guildId: "partner", locale: "en-US" }));

  assert.deepEqual(replies, [BANLIST_REFUSAL.en]);
});

test("fillBlueCommands_reminderAndExpiryCommands_hiddenFromNonAdminsByDefault", async () => {
  const commands = await fillBlueCommands(fakeClient([]));

  assert.equal(commands["adhesion-perimee"].parameters.default_member_permissions, "0");
  assert.equal(commands["delete-rappel-adhesion"].parameters.default_member_permissions, "0");
  assert.equal(commands["show-rappel-adhesion"].parameters.default_member_permissions, "0");
});

test("fillBlueCommands_deleteReminderOption_pointsToShowCommand", async () => {
  const commands = await fillBlueCommands(fakeClient([]));

  assert.match(commands["delete-rappel-adhesion"].parameters.options[0].description, /\/show-rappel-adhesion/);
});

test("fillBlueCommands_expiryMessage_cappedBelowDiscordLimit", async () => {
  const commands = await fillBlueCommands(fakeClient([]));

  assert.equal(commands["adhesion-perimee"].parameters.options[1].max_length, ADHESION_PERIMEE_MESSAGE_MAX);
});

test("adhesionPerimee_failedDirectMessages_doNotConsumeQuota", async () => {
  for (let i = 0; i < 10; i++) {
    await adhesionPerimee(fakeClient([]), fakeInteraction([], [], { authorId: "staff-dm", serverAdmin: true, dmFails: true }));
  }
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionPerimee(fakeClient([]), fakeInteraction(replies, dms, { authorId: "staff-dm", serverAdmin: true }));

  assert.equal(dms.length, 1);
  assert.deepEqual(replies, ["Message d'adhésion périmée envoyé à <@target-1> !"]);
});

test("displaySetupAdhesion_serverStaff_seesOnlyOwnGuildReminders", async () => {
  const genjiId = await insertReminder("guild-genji");
  const rivalsId = await insertReminder("guild-rivals");
  const embeds: string[] = [];

  await displaySetupAdhesion(fakeClient([]), fakeInteraction([], [], { authorId: "staff-1", serverAdmin: true, guildId: "guild-rivals", embeds }));

  assert.equal(embeds.length, 1);
  assert.ok(embeds[0].includes(`N°**#${rivalsId}**`));
  assert.ok(!embeds[0].includes(`N°**#${genjiId}**`));
});

test("displaySetupAdhesion_owner_seesEveryGuild", async () => {
  // Pages de 5 : la liste repart vide pour que les deux rappels tiennent sur la première.
  await (await getBddInstance()).write("DELETE FROM AdhesionInterval");
  const genjiId = await insertReminder("guild-genji");
  const rivalsId = await insertReminder("guild-rivals");
  const embeds: string[] = [];

  await displaySetupAdhesion(fakeClient([]), fakeInteraction([], [], { authorId: "owner-1", guildId: "partner", embeds }));

  assert.ok(embeds[0].includes(`N°**#${genjiId}**`));
  assert.ok(embeds[0].includes(`N°**#${rivalsId}**`));
});

test("deleteSetupAdhesion_serverStaffOtherGuildReminder_notFoundAndKept", async () => {
  const id = await insertReminder("guild-genji");
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "staff-1", serverAdmin: true, guildId: "guild-rivals", integer: id }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.fr.notFound(id)]);
  assert.equal(await reminderExists(id), true);
});

test("deleteSetupAdhesion_serverStaffOwnGuildReminder_deleted", async () => {
  const id = await insertReminder("guild-rivals");
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "staff-1", serverAdmin: true, guildId: "guild-rivals", integer: id }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.fr.deleted(id)]);
  assert.equal(await reminderExists(id), false);
});

test("banlist_deferReplyFails_answersNothingAndDoesNotThrow", async () => {
  const bdd = await getBddInstance();
  await bdd.write("INSERT OR IGNORE INTO Ban (id_user, id_moderator, id_reason) VALUES ('banned-1', 'mod-1', 'reason-1')");
  const replies: string[] = [];
  const interaction = fakeInteraction(replies, [], { authorId: "owner-1" });
  (interaction as unknown as { deferReply: () => Promise<never> }).deferReply = async () => { throw new Error("Unknown interaction"); };

  await banlist(fakeClient([]), interaction);

  assert.deepEqual(replies, []);
});

// Base fermée (restauration) : en dernier, rien ne la rouvre ensuite.
test("deleteSetupAdhesion_databaseClosed_repliesUnavailable", async () => {
  await closeBddInstance();
  const replies: string[] = [];

  await deleteSetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1", integer: 1, locale: "en-US" }));

  assert.deepEqual(replies, [DELETE_REMINDER_TEXTS.en.unavailable]);
});

test("displaySetupAdhesion_databaseClosed_repliesUnavailable", async () => {
  await closeBddInstance();
  const replies: string[] = [];

  await displaySetupAdhesion(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1" }));

  assert.deepEqual(replies, [REMINDERS_UNAVAILABLE_TEXT.fr]);
});

test("banlist_databaseClosed_repliesUnavailable", async () => {
  await closeBddInstance();
  const replies: string[] = [];

  await banlist(fakeClient([]), fakeInteraction(replies, [], { authorId: "owner-1", locale: "en-US" }));

  assert.deepEqual(replies, [BANLIST_UNAVAILABLE.en]);
});

test("adhesionValide_customTextOverQuota_refusedAndNoDm", async () => {
  exhaustStaffDmQuota("owner-1");
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionValide(fakeClient([]), fakeInteraction(replies, dms, {
    authorId: "owner-1", locale: "en-US",
    strings: { "date-peremption": "31/12/2027", "message-valide": "Texte libre" },
  }));

  assert.deepEqual(dms, []);
  assert.match(replies[0], /^Limit of 10 sends per hour reached/);
});

test("adhesionValide_defaultText_notSubjectToQuota", async () => {
  exhaustStaffDmQuota("owner-1");
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionValide(fakeClient([]), fakeInteraction(replies, dms, {
    authorId: "owner-1",
    strings: { "date-peremption": "31/12/2027" },
  }));

  assert.equal(dms.length, 1);
});

test("adhesionValide_deferReplyThrows_quotaReleased", async () => {
  resetStaffDmQuotaForTests();
  for (let i = 0; i < STAFF_DM_LIMIT - 1; i++) reserveStaffDm("owner-1");

  await assert.rejects(adhesionValide(fakeClient([]), fakeInteraction([], [], {
    authorId: "owner-1", deferFails: true,
    strings: { "date-peremption": "31/12/2027", "message-valide": "Texte libre" },
  })));

  assert.equal(reserveStaffDm("owner-1").allowed, true);
  resetStaffDmQuotaForTests();
});

test("adhesionValide_englishLocaleNoMember_repliesInEnglish", async () => {
  const replies: string[] = [];

  await adhesionValide(fakeClient([]), fakeInteraction(replies, [], {
    authorId: "owner-1", locale: "en-US", noMember: true,
    strings: { "date-peremption": "31/12/2027" },
  }));

  assert.deepEqual(replies, ["Member not found"]);
});

test("loadAdhesionFiles_repeatedRefusals_singleDiscordLogLine", async () => {
  const logs: string[] = [];

  await loadAdhesionFiles(fakeClient(logs), fakeInteraction([], []));
  await loadAdhesionFiles(fakeClient(logs), fakeInteraction([], []));

  assert.equal(logs.length, 1);
});

test("adhesionValide_attachmentOnlyOverQuota_refusedAndNoDm", async () => {
  resetStaffDmQuotaForTests();
  exhaustStaffDmQuota("owner-1");
  const replies: string[] = [];
  const dms: string[] = [];

  await adhesionValide(fakeClient([]), fakeInteraction(replies, dms, {
    authorId: "owner-1", attachment: true,
    strings: { "date-peremption": "31/12/2027" },
  }));

  assert.deepEqual(dms, []);
  assert.match(replies[0], /^Limite de 10 envois par heure atteinte/);
  resetStaffDmQuotaForTests();
});
