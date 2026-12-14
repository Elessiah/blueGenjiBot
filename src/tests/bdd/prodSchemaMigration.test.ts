import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { open } from "sqlite";
import sqlite3 from "sqlite3";

import { Bdd } from "../../bdd/Bdd.js";
import { PROD_BOT_SCHEMA } from "../fixtures/prodBotSchema.js";

/**
 * Migration d'une base au schéma de la production (bâti en partie à la main) :
 * le code l'ouvre sans perdre une ligne, y ajoute ses index et le journal WAL,
 * et une seconde ouverture ne change plus rien.
 */

const TMP_DIR = path.join(os.tmpdir(), `bgenji-prod-migration-${randomUUID()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
test.after(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }));

/** Une ligne synthétique par table (deux pour les tables de relais), aucune donnée réelle. */
const SYNTHETIC_ROWS = [
  "INSERT INTO ChannelPartner (id_channel, id_guild, region) VALUES ('c-1', 'g-1', 8), ('c-2', 'g-1', 0)",
  "INSERT INTO Service (name) VALUES ('lfs')",
  "INSERT INTO ChannelPartnerService (id_channel, id_service) VALUES ('c-1', 1)",
  "INSERT INTO MessageService (id_msg, id_service) VALUES ('m-1', 1), ('m-orphan', 1)",
  "INSERT INTO Ban (id_user, id_moderator, id_reason, id_reason_owner, id_notice_admin, id_notice_user, notice_user_at) VALUES ('u-1', 'mod-1', 'motif', 'u-1', 'n-a', 'n-u', 1)",
  "INSERT INTO OGMsg (id_msg, id_author, date) VALUES ('m-1', 'a-1', '2026-12-13 10:00:00')",
  "INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('d-1', 'c-1', 'm-1', '2026-12-13 10:00:01'), ('d-2', 'c-2', 'm-1', '2026-12-13 10:00:02')",
  "INSERT INTO Ranks (name) VALUES ('gold')",
  "INSERT INTO ChannelPartnerRank (id_channel, id_rank) VALUES ('c-1', 1), ('c-gone', 1)",
  "INSERT INTO AdhesionInterval (message, guild_id, channel_id, member_id, role_id, author_id, interval_days, iteration) VALUES ('rappel', 'g-1', 'c-1', NULL, 'r-1', 'a-1', 30, 2)",
  "INSERT INTO RoleAdmin (guild_id, role_id) VALUES ('g-1', 'r-admin')",
  "INSERT INTO ServerModule (id_guild, module_key, enabled) VALUES ('g-1', 'announcements', 0)",
  "INSERT INTO FeedEvent (type, source, target, summary) VALUES ('relay', 'g-1', 'c-1', 'lfs vers 2 salon(s)')",
  "INSERT INTO DailySnapshot (date, servers_count, channels_count, messages_count, relays_count) VALUES ('2026-12-13', 1, 2, 1, 2)",
  "INSERT INTO Scrim (id_author, game, level, id_guild) VALUES ('a-1', 'ow', 'gold', 'g-1')",
  "INSERT INTO Recrute (id_author, role, id_guild) VALUES ('a-1', 'tank', 'g-1')",
  "INSERT INTO ServerInvite (id_guild, invite_url, set_by) VALUES ('g-1', 'https://discord.gg/abc', 'a-1')",
  "INSERT INTO SiteVisit (id, total_visits, unique_visitors) VALUES (1, 10, 4)",
  "INSERT INTO RefereeRole (id_guild, id_role, set_by) VALUES ('g-1', 'r-ref', 'a-1')",
  "INSERT INTO ActivityDaily (kind, day, id_guild, detail, count) VALUES ('scrim', '2026-11-01', 'g-1', 'gold', 3)",
  "INSERT INTO BotOwner (id, application_id) VALUES (1, 'app-1')",
  "INSERT INTO TournamentLink (kind, url) VALUES ('ow', 'https://example.test/t')",
  "INSERT INTO MatchVoiceChannel (channel_id, voice_key, created_at) VALUES ('v-1', 'k-1', 1)",
  "INSERT INTO BanNoticeWithdrawal (id_user, id_message, queued_at) VALUES ('u-1', 'n-u', 1)",
  "INSERT INTO Absence (id_user, id_guild, start_date, end_date) VALUES ('u-2', 'g-1', '2026-12-20', '2026-12-24')",
];

/** Tables que l'ouverture sème (services, rangs) : leurs lignes d'origine restent, d'autres s'ajoutent. */
const SEEDED_TABLES = new Set(["Service", "Ranks"]);

type Snapshot = Map<string, unknown[]>;

async function snapshot(file: string): Promise<Snapshot> {
  const db = await open({ filename: file, driver: sqlite3.Database });
  try {
    const tables = await db.all<{ name: string }[]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence' ORDER BY name",
    );
    const rows: Snapshot = new Map();
    for (const { name } of tables) {
      rows.set(name, await db.all(`SELECT * FROM "${name}" ORDER BY rowid`));
    }
    return rows;
  } finally {
    await db.close();
  }
}

async function schemaOf(file: string): Promise<unknown[]> {
  const db = await open({ filename: file, driver: sqlite3.Database });
  try {
    return await db.all("SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
  } finally {
    await db.close();
  }
}

/** Base au schéma de la production, garnie des lignes synthétiques. */
async function prodDatabase(): Promise<string> {
  const file = path.join(TMP_DIR, `${randomUUID()}.sqlite`);
  const db = await open({ filename: file, driver: sqlite3.Database });
  try {
    await db.exec(PROD_BOT_SCHEMA);
    for (const sql of SYNTHETIC_ROWS) {
      await db.exec(sql);
    }
  } finally {
    await db.close();
  }
  return file;
}

/** Ouvre la base par le code (remise à niveau du schéma), puis la ferme. */
async function openWithCode(file: string): Promise<void> {
  const log = console.log;
  console.log = () => {};
  try {
    await (await Bdd.create(file)).close();
  } finally {
    console.log = log;
  }
}

test("open_prodSchemaWithRows_everyRowSurvives", async () => {
  const file = await prodDatabase();
  const before = await snapshot(file);

  await openWithCode(file);

  const after = await snapshot(file);
  for (const [table, rows] of before) {
    if (SEEDED_TABLES.has(table)) {
      for (const row of rows) {
        assert.ok((after.get(table) ?? []).some((kept) => JSON.stringify(kept) === JSON.stringify(row)), `${table} : ligne perdue`);
      }
    } else {
      assert.deepEqual(after.get(table), rows, `${table} : lignes modifiées`);
    }
  }
});

test("open_prodSchema_addsReadIndexesAndWal", async () => {
  const file = await prodDatabase();

  await openWithCode(file);

  const db = await open({ filename: file, driver: sqlite3.Database });
  try {
    const indexes = await db.all<{ name: string }[]>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name");
    assert.deepEqual(indexes.map((row) => row.name), [
      "idx_channelpartner_guild",
      "idx_dpmsg_channel_date",
      "idx_dpmsg_date",
      "idx_dpmsg_id_og",
      "idx_recrute_author_date",
      "idx_scrim_author_date",
    ]);
    const journal = await db.get<{ journal_mode: string }>("PRAGMA journal_mode");
    assert.equal(journal?.journal_mode, "wal");
  } finally {
    await db.close();
  }
});

test("open_twice_sameSchemaAndRows", async () => {
  const file = await prodDatabase();
  await openWithCode(file);
  const schemaAfterFirst = await schemaOf(file);
  const rowsAfterFirst = await snapshot(file);

  await openWithCode(file);

  assert.deepEqual(await schemaOf(file), schemaAfterFirst);
  assert.deepEqual(await snapshot(file), rowsAfterFirst);
});

test("open_freshDatabase_regionCheckAcceptsUpTo8", async () => {
  const file = path.join(TMP_DIR, `${randomUUID()}.sqlite`);
  await openWithCode(file);
  const db = await open({ filename: file, driver: sqlite3.Database });
  try {
    await db.run("INSERT INTO ChannelPartner (id_channel, id_guild, region) VALUES ('c-8', 'g', 8)");
    await assert.rejects(
      db.run("INSERT INTO ChannelPartner (id_channel, id_guild, region) VALUES ('c-9', 'g', 9)"),
      /CHECK constraint failed/,
    );
  } finally {
    await db.close();
  }
});
