import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { ChatInputCommandInteraction, Client, User } from "discord.js";

const TMP_DIR = path.join(os.tmpdir(), `bgenji-ban-${randomUUID()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.OWNER_ID = "900000000000000001";
process.env.INFO_SERV = "800000000000000001";
process.env.SERV_GENJI = "700000000000000001";
process.env.SERV_RIVALS = "700000000000000002";

import { ban } from "../../commandsHandlers/ban/ban.js";
import { closeBddInstance, getBddInstance, resetBddInstance, setBddRestoring } from "../../bdd/Bdd.js";
import { isBddRestoringError } from "../../bdd/restoringError.js";
import { bindGetiRelay } from "../../geti/getiRelay.js";

/**
 * `/ban` : préconditions (serveur, taille, droits), verdict déjà banni ou
 * indisponible, écriture de l'exclusion avec les identifiants des messages
 * du journal, effacement des relais du joueur, et retrait des messages
 * publiés quand l'écriture échoue.
 */

const OWNER = process.env.OWNER_ID as string;
const TARGET = "500000000000000001";
const MODERATOR = "400000000000000001";

type World = { replies: string[]; logs: string[]; ownerDms: string[]; trace: string[]; reasonLogFails?: boolean; ownerDmsClosed?: boolean };

function fakeClient(world: World): Client {
  let next = 0;
  return {
    users: {
      fetch: async (id: string) => ({
        id,
        send: async (raw: string | { content: string }) => {
          if (world.ownerDmsClosed) throw Object.assign(new Error("Cannot send messages to this user"), { code: 50007 });
          const text = typeof raw === "string" ? raw : raw.content; world.ownerDms.push(text); return { id: `owner-msg-${++next}` };
        },
        createDM: async () => ({ messages: { delete: async (msgId: string) => { world.trace.push(`dm-delete ${msgId}`); } } }),
      }),
    },
    channels: {
      fetch: async (id: string) => {
        if (id === process.env.INFO_SERV) {
          return {
            send: async (raw: string | { content: string }) => {
              const text = typeof raw === "string" ? raw : raw.content;
              if (world.reasonLogFails && text.startsWith("**Reason:**")) throw new Error("Discord unavailable");
              world.logs.push(text);
              return { id: `admin-msg-${++next}` };
            },
            messages: { delete: async (msgId: string) => { world.trace.push(`admin-delete ${msgId}`); } },
          };
        }
        return {
          messages: {
            fetch: async (msgId: string) => ({ delete: async () => { world.trace.push(`relay-delete ${id}/${msgId}`); } }),
          },
        };
      },
    },
  } as unknown as Client;
}

type Setup = { guild?: { id: string; memberCount: number } | null; memberId?: string; locale?: string; reasonLogFails?: boolean; ownerDmsClosed?: boolean };

function run(setup: Setup = {}): { world: World; call: () => Promise<boolean> } {
  const world: World = { replies: [], logs: [], ownerDms: [], trace: [], reasonLogFails: setup.reasonLogFails, ownerDmsClosed: setup.ownerDmsClosed };
  const client = fakeClient(world);
  const memberId = setup.memberId ?? OWNER;
  const guild = setup.guild === undefined ? { id: "600000000000000001", memberCount: 80 } : setup.guild;
  const interaction = {
    client,
    locale: setup.locale ?? "en-US",
    deferReply: async () => {},
    editReply: async ({ content }: { content: string }) => { world.replies.push(content); },
    guild: guild && { ...guild, members: { cache: new Map() } },
    user: { id: memberId },
    member: { id: memberId },
    channel: {},
  } as unknown as ChatInputCommandInteraction;
  const target = { id: TARGET } as User;
  return { world, call: () => ban(client, interaction, target, "triche avérée") };
}

async function sql<T = unknown>(query: string, values: unknown[] = []): Promise<T[]> {
  const bdd = await getBddInstance();
  return bdd.raw<T>(query, values);
}

test.beforeEach(async () => {
  await sql("DELETE FROM Ban");
  await sql("DELETE FROM OGMsg");
  await sql("DELETE FROM DPMsg");
  await sql("DROP TRIGGER IF EXISTS refuse_ban");
});

test.after(async () => {
  await closeBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

test("hors serveur : refus sans rien écrire", async () => {
  const { world, call } = run({ guild: null });
  assert.equal(await call(), false);
  assert.match(world.replies[0], /Guild was not into the interaction/);
  assert.deepEqual(await sql("SELECT * FROM Ban"), []);
});

test("serveur de moins de 50 membres : refus, sauf serveurs BlueGenji", async () => {
  let { world, call } = run({ guild: { id: "600000000000000009", memberCount: 49 } });
  assert.equal(await call(), false);
  assert.match(world.replies[0], /^Your server doesn't have enough members/);

  for (const id of [process.env.SERV_GENJI as string, process.env.SERV_RIVALS as string]) {
    await sql("DELETE FROM Ban");
    ({ world, call } = run({ guild: { id, memberCount: 3 } }));
    assert.equal(await call(), true, `serveur ${id}`);
    assert.deepEqual(world.replies, ["Member has been successfully banned !"]);
  }
});

test("sans droit de modération : refus sans rien écrire", async () => {
  const { world, call } = run({ memberId: MODERATOR });
  assert.equal(await call(), false);
  assert.match(world.replies[0], /^You don't have permission to ban users/);
  assert.deepEqual(await sql("SELECT * FROM Ban"), []);
  assert.deepEqual(world.logs, []);
});

test("joueur déjà banni : rien de republié, succès", async () => {
  await sql("INSERT INTO Ban (id_user, id_moderator, id_reason) VALUES (?, 'm', 'r')", [TARGET]);
  const { world, call } = run();
  assert.equal(await call(), true);
  assert.deepEqual(world.replies, ["This user has been already banned."]);
  assert.deepEqual(world.logs, []);
});

test("exclusion : avis et motif au journal sans pseudo, identifiants gardés, relais effacés", async () => {
  await sql("INSERT INTO OGMsg (id_msg, id_author) VALUES ('og-1', ?), ('og-2', 'autre')", [TARGET]);
  await sql("INSERT INTO DPMsg (id_msg, id_channel, id_og) VALUES ('dp-1', 'chan-a', 'og-1'), ('dp-2', 'chan-b', 'og-1'), ('dp-3', 'chan-c', 'og-2')");
  const { world, call } = run();
  assert.equal(await call(), true);

  assert.deepEqual(world.logs, [
    `*Un joueur (id ${TARGET}) a été exclu par un modérateur (id ${OWNER}).*`,
    "**Reason:** triche avérée",
  ]);
  assert.deepEqual(world.ownerDms, ["**Reason:** triche avérée"], "l'avis ne part qu'au salon, le motif aussi au propriétaire");
  const [row] = await sql<Record<string, string | null>>("SELECT id_user, id_moderator, id_reason, id_reason_owner, id_notice_admin FROM Ban");
  assert.deepEqual(row, {
    id_user: TARGET,
    id_moderator: OWNER,
    id_reason: "admin-msg-3",
    id_reason_owner: "owner-msg-2",
    id_notice_admin: "admin-msg-1",
  });
  assert.deepEqual(world.trace.sort(), ["relay-delete chan-a/dp-1", "relay-delete chan-b/dp-2"], "seuls les relais du joueur");
  assert.deepEqual(world.replies, ["Member has been successfully banned !"]);
});

test("écriture refusée : messages publiés retirés, échec annoncé", async () => {
  await sql("CREATE TRIGGER refuse_ban BEFORE INSERT ON Ban BEGIN SELECT RAISE(ABORT, 'base verrouillee'); END");
  const { world, call } = run();
  assert.equal(await call(), false);
  assert.deepEqual(await sql("SELECT * FROM Ban"), []);
  assert.deepEqual(world.trace.sort(), ["admin-delete admin-msg-1", "admin-delete admin-msg-3", "dm-delete owner-msg-2"]);
  assert.match(world.logs[world.logs.length - 1], /^Error while register ban : .*base verrouillee/);
  assert.deepEqual(world.replies, ["Ban could not be recorded, please try again in a moment."]);
});

/** Relais GETI simulé : compte les rattrapages demandés par `/ban`. */
function boundResyncs(): { count: () => number } {
  let backfills = 0;
  bindGetiRelay({ forgetExclusions: () => undefined, backfill: async () => { backfills += 1; } });
  return { count: () => backfills };
}

test("ban_recorded_requestsGetiResync", async () => {
  const resyncs = boundResyncs();
  try {
    const { call } = run();
    assert.equal(await call(), true);
  } finally {
    bindGetiRelay(null);
  }

  assert.equal(resyncs.count(), 1);
});

test("ban_relayCleanupThrows_resyncAlreadyRequested", async () => {
  await sql("INSERT INTO OGMsg (id_msg, id_author) VALUES ('og-1', ?)", [TARGET]);
  // Table des copies illisible : le ménage des relais lève après l'écriture de l'exclusion.
  await sql("ALTER TABLE DPMsg RENAME TO DPMsg_hors_ligne");
  const resyncs = boundResyncs();
  try {
    const { call } = run();
    await assert.rejects(call());
  } finally {
    bindGetiRelay(null);
    await sql("ALTER TABLE DPMsg_hors_ligne RENAME TO DPMsg");
  }

  assert.equal(resyncs.count(), 1);
});

test("ban_reasonLogFails_refusedAndNoticeRemoved", async () => {
  const { world, call } = run({ reasonLogFails: true });

  const actual = await call();

  assert.equal(actual, false);
  assert.deepEqual(await sql("SELECT * FROM Ban"), []);
  assert.ok(world.trace.includes("admin-delete admin-msg-1"), "l'avis déjà publié est retiré");
  assert.deepEqual(world.replies, ["The reason could not be written to the moderation log: nothing was recorded, please try again in a moment."]);
});

test("ban_bddOpenFails_repliesUnavailableWithoutBan", async () => {
  const { world, call } = run();
  await resetBddInstance();
  const previous = process.env.BDD_PATH;
  // Un dossier à la place du fichier : SQLite refuse de l'ouvrir.
  process.env.BDD_PATH = TMP_DIR;
  let actual: boolean;
  try {
    actual = await call();
  } finally {
    process.env.BDD_PATH = previous;
  }

  assert.equal(actual, false);
  assert.deepEqual(world.replies, ["Ban database unreachable, please try again in a moment."]);
  assert.ok(world.logs.every((line) => !line.includes("exclu")));
  assert.deepEqual(await sql("SELECT * FROM Ban"), []);
});

test("ban_bddRestoring_rethrownForMain", async () => {
  const { world, call } = run();
  await resetBddInstance();
  setBddRestoring(true);
  try {
    await assert.rejects(call(), (error: unknown) => isBddRestoringError(error));
  } finally {
    setBddRestoring(false);
  }

  assert.deepEqual(world.replies, []);
  assert.deepEqual(await sql("SELECT * FROM Ban"), []);
});

test("ban_ownerDmsClosed_reasonStillLoggedAndBanRecorded", async () => {
  const { world, call } = run({ ownerDmsClosed: true });

  const actual = await call();

  assert.equal(actual, true);
  assert.deepEqual(world.logs, [
    `*Un joueur (id ${TARGET}) a été exclu par un modérateur (id ${OWNER}).*`,
    "**Reason:** triche avérée",
  ]);
  const [row] = await sql<Record<string, string | null>>("SELECT id_reason, id_reason_owner FROM Ban");
  assert.deepEqual(row, { id_reason: "admin-msg-2", id_reason_owner: null });
  assert.deepEqual(world.replies, ["Member has been successfully banned !"]);
});

test("ban_reasonLogFailsFrenchLocale_refusedInFrench", async () => {
  const { world, call } = run({ reasonLogFails: true, locale: "fr" });

  await call();

  assert.deepEqual(world.replies, ["Le motif n'a pas pu être consigné au journal de modération : rien n'a été enregistré, réessaie dans un instant."]);
});

test("ban_frenchLocale_confirmedInFrench", async () => {
  const { world, call } = run({ locale: "fr" });

  assert.equal(await call(), true);

  assert.deepEqual(world.replies, ["Le membre a bien été exclu !"]);
});

test("ban_frenchLocaleWithoutPermission_refusedInFrench", async () => {
  const { world, call } = run({ memberId: MODERATOR, locale: "fr" });

  assert.equal(await call(), false);

  assert.match(world.replies[0], /^Tu n'as pas la permission d'exclure un utilisateur/);
});

test("verdict indisponible (base fermée) : refus sans rien publier", async () => {
  await closeBddInstance();
  const { world, call } = run();
  assert.equal(await call(), false);
  assert.deepEqual(world.replies, ["Ban database unreachable, please try again in a moment."]);
  assert.ok(world.logs.every((l) => !l.startsWith("*Un joueur")), "aucun avis d'exclusion");
  assert.ok(world.logs.some((l) => l.startsWith("Failed to check ban : ")));
});
