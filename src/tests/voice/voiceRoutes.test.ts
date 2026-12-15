import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { resetInternalErrorReports, startInternalApi } from "../../internalApi.js";
import { resetRouteQuotas } from "../../internalApi/routeQuotas.js";
import { getBddInstance, resetBddInstance } from "../../bdd/Bdd.js";
import { DEFAULT_VOICE_CATEGORY_ID, resetVoiceState } from "../../voice/matchVoice.js";
import { addVoice, discordError, fakeVoiceClient, resetWorld, world } from "./fakeVoiceClient.js";

/**
 * Contrat site ↔ bot des routes `/internal/voice/*` : vraies requêtes HTTP
 * sur `startInternalApi`, base jetable, client Discord simulé.
 */

const TMP_DIR = path.join(os.tmpdir(), `bgenji-voice-routes-${randomUUID()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.BDD_PATH = path.join(TMP_DIR, "bot.sqlite");
process.env.OWNER_ID = "900000000000000001";
process.env.INFO_SERV = "800000000000000001";
process.env.INTERNAL_API_PORT = "0";
process.env.INTERNAL_API_HOST = "127.0.0.1";
process.env.INTERNAL_API_TOKEN = "jeton-de-test-0123456789abcdef0123456789abcdef0123456789abcdef01";
delete process.env.VOICE_CATEGORY_ID;

const TOKEN = "jeton-de-test-0123456789abcdef0123456789abcdef0123456789abcdef01";
const UNTRACKED = "400000000000000001";
const client = fakeVoiceClient(DEFAULT_VOICE_CATEGORY_ID, process.env.INFO_SERV);

let server: Server;
let baseUrl: string;

test.before(async () => {
  server = startInternalApi(client);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.beforeEach(async () => {
  resetInternalErrorReports();
  resetRouteQuotas();
  resetWorld();
  resetVoiceState();
  await (await getBddInstance()).raw("DELETE FROM MatchVoiceChannel");
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await resetBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

type Reply = { status: number; body: Record<string, unknown> };

async function call(route: string, options: { method?: string; body?: unknown; token?: string | null } = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) { headers["x-internal-token"] = token; }
  if (options.body !== undefined) { headers["content-type"] = "application/json"; }
  const response = await fetch(baseUrl + route, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

const create = (body: unknown, token?: string | null): Promise<Reply> =>
  call("/internal/voice/channels", { body, token });

test("createVoiceChannel_noToken_returns401", async () => {
  const reply = await create({ key: "match:1:team:2", name: "Les Genji" }, null);
  assert.equal(reply.status, 401);
  assert.deepEqual(world.creations, []);
});

test("releaseVoiceChannel_noToken_returns401", async () => {
  const reply = await call(`/internal/voice/channels/${UNTRACKED}/release`, { method: "POST", token: null });
  assert.equal(reply.status, 401);
});

test("createVoiceChannel_invalidKey_returns400", async () => {
  const reply = await create({ key: "match 1", name: "Les Genji" });
  assert.deepEqual(reply, { status: 400, body: { error: "INVALID_VOICE_KEY" } });
});

test("createVoiceChannel_missingName_returns400", async () => {
  const reply = await create({ key: "match:1:team:2" });
  assert.deepEqual(reply, { status: 400, body: { error: "INVALID_VOICE_CHANNEL_NAME" } });
});

test("createVoiceChannel_firstCall_returns201WithChannelId", async () => {
  const reply = await create({ key: "match:1:team:2", name: "**Les Genji**" });

  assert.equal(reply.status, 201);
  assert.deepEqual(Object.keys(reply.body), ["channelId"]);
  assert.equal(world.creations[0].name, "Les Genji");
});

test("createVoiceChannel_sameKeyAgain_returns200WithSameChannel", async () => {
  const first = await create({ key: "match:1:team:2", name: "Les Genji" });
  const second = await create({ key: "match:1:team:2", name: "Les Genji" });

  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
});

test("createVoiceChannel_missingPermissions_returns503", async () => {
  world.createError = discordError(50013, "Missing Permissions");
  const reply = await create({ key: "match:1:team:2", name: "Les Genji" });
  assert.deepEqual(reply, { status: 503, body: { error: "VOICE_MISSING_PERMISSIONS" } });
});

test("createVoiceChannel_discordErrorQuotingName_logsCodeOnly", async () => {
  world.createError = discordError(50035, "Invalid Form Body name: Equipe Bleue");

  const reply = await create({ key: "match:1:team:2", name: "Equipe Bleue" });

  assert.deepEqual(reply, { status: 502, body: { error: "VOICE_DISCORD_ERROR" } });
  // Le message de Discord recopie le nom reçu : seul le code part au salon de logs.
  assert.equal(world.logs.length, 1);
  assert.match(world.logs[0], /code 50035/);
  assert.doesNotMatch(world.logs[0], /Equipe/);
});

test("createVoiceChannel_discordRateLimitedTwice_loggedOnceOnDiscord", async (t) => {
  // Limite de débit de Discord : chaque passe du site la reçoit, le salon de logs une seule fois.
  const warned = t.mock.method(console, "warn", () => undefined);
  world.createError = Object.assign(new Error("You are being rate limited"), { status: 429 });

  const first = await create({ key: "match:1:team:2", name: "Les Genji" });
  const second = await create({ key: "match:1:team:3", name: "Les Genji" });

  assert.deepEqual([first.status, second.status], [503, 503]);
  assert.equal(world.logs.length, 1);
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [["[voice] POST /internal/voice/channels : VOICE_DISCORD_UNAVAILABLE"]]);
});

test("createVoiceChannel_sameChannelErrorTwice_loggedOnceOnDiscord", async (t) => {
  // Même refus pour chaque salon (limite de salons du serveur) : une ligne au salon de logs, le reste à pm2.
  const warned = t.mock.method(console, "warn", () => undefined);
  world.createError = discordError(30013, "Maximum number of guild channels reached");

  await create({ key: "match:1:team:2", name: "Les Genji" });
  await create({ key: "match:1:team:3", name: "Les Genji" });

  assert.equal(world.logs.length, 1);
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [["[voice] POST /internal/voice/channels : VOICE_DISCORD_ERROR"]]);
});

test("createVoiceChannel_differentChannelErrors_eachLoggedOnDiscord", async () => {
  world.createError = discordError(30013, "Maximum number of guild channels reached");
  await create({ key: "match:1:team:2", name: "Les Genji" });
  world.createError = discordError(50035, "Invalid Form Body");
  await create({ key: "match:1:team:3", name: "Les Genji" });

  assert.equal(world.logs.length, 2);
});

test("createVoiceChannel_categoryMissing_returns503", async () => {
  world.category = "missing";
  const reply = await create({ key: "match:1:team:2", name: "Les Genji" });
  assert.deepEqual(reply, { status: 503, body: { error: "VOICE_CATEGORY_UNAVAILABLE" } });
});

test("createVoiceChannel_clientNotReady_returns503", async () => {
  world.ready = false;
  const reply = await create({ key: "match:1:team:2", name: "Les Genji" });
  assert.deepEqual(reply, { status: 503, body: { error: "DISCORD_NOT_READY" } });
});

test("countVoiceChannel_routeRemoved_returns404WithCode", async () => {
  // EF-43 : le site ne demande plus jamais combien de personnes sont dans un salon.
  const { body } = await create({ key: "match:1:team:2", name: "Les Genji" });

  const reply = await call(`/internal/voice/channels/${String(body.channelId)}/count`);

  // Un code JSON, jamais la page HTML d'Express qui recopie le chemin.
  assert.deepEqual(reply, { status: 404, body: { error: "INTERNAL_ROUTE_NOT_FOUND" } });
});

test("countVoiceChannel_postOnRemovedRoute_returns404Code", async () => {
  const reply = await call(`/internal/voice/channels/${UNTRACKED}/count`, { method: "POST", body: {} });

  assert.deepEqual(reply, { status: 404, body: { error: "INTERNAL_ROUTE_NOT_FOUND" } });
});

test("unknownRouteOutsideInternal_returns404Code", async () => {
  const reply = await call("/foo", { token: null });

  // Hors de `/internal`, le code ne désigne pas l'API.
  assert.deepEqual(reply, { status: 404, body: { error: "NOT_FOUND" } });
});

/** Corps JSON illisible : envoyé tel quel, sans passer par `JSON.stringify`. */
async function postMalformed(token: string | null): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) { headers["x-internal-token"] = token; }
  const response = await fetch(`${baseUrl}/internal/voice/channels`, { method: "POST", headers, body: "{bad" });
  return { status: response.status, body: JSON.parse(await response.text()) };
}

test("createVoiceChannel_malformedJson_returns400InvalidJson", async () => {
  const reply = await postMalformed(TOKEN);

  // Un code, jamais la page d'erreur d'Express (pile d'appel, chemins).
  assert.deepEqual(reply, { status: 400, body: { error: "INVALID_JSON" } });
  assert.deepEqual(world.creations, []);
});

test("createVoiceChannel_malformedJson_logsCodeOnlyAsWarning", async (t) => {
  // Refus du client : niveau avertissement, le journal d'erreurs relu après déploiement reste propre.
  const logged = t.mock.method(console, "warn", () => undefined);

  await postMalformed(TOKEN);

  // Le message d'un JSON illisible recopie le corps : seul le code part au journal.
  assert.deepEqual(logged.mock.calls.map((c) => c.arguments), [["[internalApi] INVALID_JSON"]]);
});

test("unknownRouteOutsideInternal_malformedBodyNoToken_returns404Code", async () => {
  const response = await fetch(`${baseUrl}/foo`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{bad",
  });

  // Hors de `/internal`, le corps n'est jamais lu.
  assert.deepEqual(
    { status: response.status, body: JSON.parse(await response.text()) },
    { status: 404, body: { error: "NOT_FOUND" } },
  );
});

/** POST brut vers la création, avec le jeton : seul le corps et son type varient. */
async function postRaw(contentType: string, body: string): Promise<Reply> {
  const headers = { "content-type": contentType, "x-internal-token": TOKEN };
  const response = await fetch(`${baseUrl}/internal/voice/channels`, { method: "POST", headers, body });
  return { status: response.status, body: JSON.parse(await response.text()) };
}

test("createVoiceChannel_oversizedBody_returns413", async (t) => {
  t.mock.method(console, "error", () => undefined);

  const reply = await postRaw("application/json", JSON.stringify({ pad: "x".repeat(200_000) }));

  assert.deepEqual(reply, { status: 413, body: { error: "PAYLOAD_TOO_LARGE" } });
});

test("createVoiceChannel_unknownCharset_returns415", async (t) => {
  t.mock.method(console, "error", () => undefined);

  const reply = await postRaw("application/json; charset=foo", "{}");

  assert.deepEqual(reply, { status: 415, body: { error: "UNSUPPORTED_ENCODING" } });
});

test("createVoiceChannel_malformedJsonNoToken_returns401", async () => {
  const reply = await postMalformed(null);

  // La garde passe avant la lecture du corps.
  assert.deepEqual(reply, { status: 401, body: { error: "UNAUTHORIZED" } });
});

test("unknownInternalRoute_noToken_returns401", async () => {
  const reply = await call("/internal/unknown", { token: null });

  assert.deepEqual(reply, { status: 401, body: { error: "UNAUTHORIZED" } });
});

test("clearVoiceChannel_noToken_returns401", async () => {
  const reply = await call(`/internal/voice/channels/${UNTRACKED}/clear`, { method: "POST", token: null });
  assert.deepEqual(reply, { status: 401, body: { error: "UNAUTHORIZED" } });
});

test("clearVoiceChannel_invalidId_returns400", async () => {
  const reply = await call("/internal/voice/channels/12/clear", { method: "POST" });
  assert.deepEqual(reply, { status: 400, body: { error: "INVALID_CHANNEL_ID" } });
});

test("clearVoiceChannel_trackedOccupied_returnsClearedWithoutCount", async () => {
  const { body } = await create({ key: "match:1:team:2", name: "Les Genji" });
  world.voices.get(String(body.channelId))!.members.size = 2;

  const reply = await call(`/internal/voice/channels/${String(body.channelId)}/clear`, { method: "POST" });

  assert.deepEqual(reply, { status: 200, body: { cleared: true } });
  assert.equal(world.disconnects.length, 2);
});

test("clearVoiceChannel_untrackedChannel_returns404AndTouchesNothing", async () => {
  addVoice(UNTRACKED, 2, DEFAULT_VOICE_CATEGORY_ID);

  const reply = await call(`/internal/voice/channels/${UNTRACKED}/clear`, { method: "POST" });

  assert.deepEqual(reply, { status: 404, body: { error: "VOICE_CHANNEL_NOT_TRACKED" } });
  assert.deepEqual(world.disconnects, []);
});

test("releaseVoiceChannel_invalidId_returns400", async () => {
  const reply = await call("/internal/voice/channels/12/release", { method: "POST" });
  assert.deepEqual(reply, { status: 400, body: { error: "INVALID_CHANNEL_ID" } });
});

test("releaseVoiceChannel_emptyChannel_returnsDeletedTrue", async () => {
  const { body } = await create({ key: "match:1:team:2", name: "Les Genji" });

  const reply = await call(`/internal/voice/channels/${String(body.channelId)}/release`, { method: "POST" });

  assert.deepEqual(reply, { status: 200, body: { released: true } });
  assert.deepEqual(world.deletions, [body.channelId]);
});

test("releaseVoiceChannel_occupiedChannel_returnsDeletedFalse", async () => {
  const { body } = await create({ key: "match:1:team:2", name: "Les Genji" });
  world.voices.get(String(body.channelId))!.members.size = 3;

  const reply = await call(`/internal/voice/channels/${String(body.channelId)}/release`, { method: "POST" });

  assert.deepEqual(reply, { status: 200, body: { released: true } });
  assert.deepEqual(world.deletions, []);
});

test("releaseVoiceChannel_untrackedChannel_returns200DeletedTrueAndNothingDeleted", async () => {
  addVoice(UNTRACKED, 0, DEFAULT_VOICE_CATEGORY_ID);

  const reply = await call(`/internal/voice/channels/${UNTRACKED}/release`, { method: "POST" });

  assert.deepEqual(reply, { status: 200, body: { released: true } });
  assert.deepEqual(world.deletions, []);
});

test("releaseVoiceKey_trackedKey_returns200AndDeletesEmptyChannel", async () => {
  const { body } = await create({ key: "match:1:team:2", name: "Les Genji" });

  const reply = await call("/internal/voice/keys/release", { body: { key: "match:1:team:2" } });

  assert.deepEqual(reply, { status: 200, body: { released: true } });
  assert.deepEqual(world.deletions, [body.channelId]);
});

test("releaseVoiceKey_untrackedKey_returns200AndNothingDeleted", async () => {
  const reply = await call("/internal/voice/keys/release", { body: { key: "match:9:team:9" } });

  assert.deepEqual(reply, { status: 200, body: { released: true } });
  assert.deepEqual(world.deletions, []);
});

test("releaseVoiceKey_invalidKey_returns400", async () => {
  const reply = await call("/internal/voice/keys/release", { body: { key: "clé invalide" } });

  assert.deepEqual(reply, { status: 400, body: { error: "INVALID_VOICE_KEY" } });
});

test("releaseVoiceKey_noToken_returns401", async () => {
  const reply = await call("/internal/voice/keys/release", { body: { key: "match:1:team:2" }, token: null });

  assert.equal(reply.status, 401);
});

test("createVoiceChannel_nameWithoutDisplayableChar_bilingualFallbackWithTeamNumber", async () => {
  const reply = await create({ key: "match:1:team:2", name: "@@**" });

  assert.equal(reply.status, 201);
  assert.equal(world.creations[0]?.name, "Salon d'équipe / Team channel 2");
});


test("createVoiceChannel_corruptGzipBody_returns400InvalidBody", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const headers = { "content-type": "application/json", "content-encoding": "gzip", "x-internal-token": TOKEN };

  const response = await fetch(`${baseUrl}/internal/voice/channels`, { method: "POST", headers, body: "pas du gzip" });

  assert.deepEqual({ status: response.status, body: JSON.parse(await response.text()) }, { status: 400, body: { error: "INVALID_BODY" } });
});

test("createVoiceChannel_fallbackFalseWithFallbackLikeName_keepsTeamName", async () => {
  const reply = await create({ key: "match:1:team:2", name: "Salon d'équipe", fallback: false });

  assert.equal(reply.status, 201);
  assert.equal(world.creations[0].name, "Salon d'équipe");
});

test("createVoiceChannel_fallbackTrue_returnsNumberedLabel", async () => {
  const reply = await create({ key: "match:1:team:2", name: "Salon d'équipe", fallback: true });

  assert.equal(reply.status, 201);
  assert.equal(world.creations[0].name, "Salon d'équipe / Team channel 2");
});

test("createVoiceChannel_nothingDisplayableWithFallbackFalse_returnsNumberedLabel", async () => {
  const reply = await create({ key: "match:1:team:2", name: "@@@", fallback: false });

  assert.equal(reply.status, 201);
  assert.equal(world.creations[0].name, "Salon d'équipe / Team channel 2");
});
