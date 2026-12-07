import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import http, { type Server } from "node:http";
import { randomUUID } from "node:crypto";

/**
 * Contrat site ↔ bot : chaque route `/internal/*` exercée par une vraie requête
 * HTTP sur un serveur monté par `startInternalApi`, avec une base SQLite
 * jetable et un client Discord simulé.
 *
 * Ce que le site lit (codes d'erreur, champs des réponses, plages d'activité)
 * est épinglé ici : un champ renommé ou un code changé casse ce fichier avant
 * de casser l'administration du site.
 */

const TMP_DIR = path.join(os.tmpdir(), `bgenji-internal-api-${randomUUID()}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
const DB_FILE = path.join(TMP_DIR, "bot.sqlite");
process.env.BDD_PATH = DB_FILE;
process.env.OWNER_ID = "900000000000000001";
process.env.PRESIDENT = "900000000000000002";
process.env.INFO_SERV = "800000000000000001";
process.env.INTERNAL_API_PORT = "0";
process.env.INTERNAL_API_HOST = "127.0.0.1";
process.env.INTERNAL_API_TOKEN = "jeton-de-test-0123456789abcdef0123456789abcdef0123456789abcdef01";
process.env.GUILD_ID = "700000000000000001";
process.env.CLIENT_ID = "600000000000000001";

import { MessageFlags, type Client } from "discord.js";

/** `NODE_ENV` du lanceur, rendu avant chaque test (l'échappatoire sans jeton exige `development`). */
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

/** Développement local qui a demandé l'API sans jeton (`INTERNAL_API_ALLOW_NO_TOKEN`). */
function allowNoTokenForDev(): void {
  process.env.INTERNAL_API_ALLOW_NO_TOKEN = "1";
  process.env.NODE_ENV = "development";
}
import { clearStatsCache, internalErrorThrottleKey, resetInternalErrorReports, resetLegacyLoginCodeWarning, shouldReportInternalError, startInternalApi, startupUnwrappedRoutes } from "../../internalApi.js";
import { GATEWAY_PARTNER_SEARCHES_PER_MINUTE, MAX_HANDLE_LENGTH, RESOLVE_PER_MINUTE, SEND_CODE_PER_ACCOUNT, SEND_CODE_PER_MINUTE, resetAuthQuotas, takeGatewayPartnerSearches } from "../../internalApi/authQuotas.js";
import { DEFAULT_ROUTE_REQUESTS_PER_MINUTE, DM_RECIPIENTS_PER_WINDOW, DM_RECIPIENTS_WINDOW_MS, FAILED_AUTH_PER_MINUTE, MAX_FEED_STREAMS, OTHER_ROUTES_REQUESTS_PER_MINUTE, ROUTE_LIMITS, STAFF_ALERT_DMS_PER_WINDOW, acquireFeedStream, chargeStaffAlertDms, resetRouteQuotas, takeDmRecipients, takeFailedAuthSlot, takeRouteSlot } from "../../internalApi/routeQuotas.js";
import { getBddInstance, resetBddInstance } from "../../bdd/Bdd.js";
import { recordEvent } from "../../feed/feedBus.js";
import { readSiteVisitStats } from "../../siteVisits/siteVisits.js";
import { RESOLVE_BUDGET_MS } from "../../notifications/resolveHandle.js";
import { liveAnnouncementNonce, resetLiveLogThrottle } from "../../notifications/liveAnnouncement.js";

const TOKEN = "jeton-de-test-0123456789abcdef0123456789abcdef0123456789abcdef01";
const OWNER = process.env.OWNER_ID as string;
const PRESIDENT = process.env.PRESIDENT as string;

type FakeMember = {
  id: string;
  user: { username: string; discriminator: string; bot: boolean };
  send: (text: string) => Promise<{ id: string }>;
};

type FakeGuild = {
  id: string;
  name: string;
  memberCount: number;
  members: { fetch: (arg: unknown) => Promise<unknown> };
  roles: { fetch: (roleId: string) => Promise<unknown> };
};

/** Ce que le client simulé a vu passer, et les pannes qu'on lui impose. */
const state = {
  ready: true as boolean | "throw",
  ping: 42,
  logs: [] as string[],
  dms: [] as string[],
  unknownUsers: new Set<string>(),
  closedDms: new Set<string>(),
  abortedDms: new Set<string>(),
  /** Destinataires dont l'ouverture du salon privé échoue (avant tout message). */
  dmOpenFails: new Set<string>(),
  /** Membres des serveurs « maison » (notify/dm), par identifiant. */
  homeMembers: new Map<string, FakeMember>(),
  /** La recherche par pseudo ne répond jamais (expiration). */
  searchHangs: false,
  /** Appelé à chaque recherche par pseudo. */
  onSearch: () => {},
  /** Lire le cache des serveurs lève (panne de résolution). */
  cacheThrows: false,
  /** L'envoi d'une annonce de live (message à options) lève cette erreur. */
  liveSendError: null as Error | null,
  /** Envois au canal de logs refusés avant le premier qui passe (API surchargée : rien n'est parti). */
  logSendFailures: 0,
  /** `allowedMentions` de chaque signalement envoyé avec options. */
  logMentions: [] as ({ parse: string[] } | null)[],
  /** `flags` de chaque signalement envoyé avec options (`null` : aucun). */
  logFlags: [] as (number | null)[],
};

function member(id: string, username: string): FakeMember {
  return {
    id,
    user: { username, discriminator: "0", bot: false },
    send: async (raw: string | { content: string }) => { const text = typeof raw === "string" ? raw : raw.content;
      if (state.closedDms.has(id)) { throw Object.assign(new Error("Cannot send messages to this user"), { code: 50007 }); }
      state.dms.push(`${id}: ${text}`);
      return { id: "dm" };
    },
  };
}

function guild(id: string, name: string, memberCount: number): FakeGuild {
  return {
    id,
    name,
    memberCount,
    members: {
      fetch: async (arg: unknown) => {
        if (typeof arg === "string") {
          const found = state.homeMembers.get(arg);
          if (!found) { throw new Error("Unknown Member"); }
          return found;
        }
        state.onSearch();
        if (state.searchHangs) { return new Promise(() => {}); }
        const query = (arg as { query: string }).query.toLowerCase();
        return [...state.homeMembers.values()].filter((m) => m.user.username.toLowerCase() === query);
      },
    },
    roles: { fetch: async () => null },
  };
}

/** Serveurs rejoints : ce que voient `/internal/servers`, `/kpis` et les modules. */
const ALPHA = guild("111111111111111111", "alpha", 120);
const BETA = guild("222222222222222222", "beta", 30);
const joined = new Map<string, FakeGuild>([[ALPHA.id, ALPHA], [BETA.id, BETA]]);
/** Serveur « maison », joignable par `guilds.fetch` seulement (notify/dm). */
const HOME = guild(process.env.GUILD_ID as string, "BlueGenji", 500);

const fakeClient = {
  isReady: () => {
    if (state.ready === "throw") { throw new Error("client détruit"); }
    return state.ready;
  },
  ws: { get ping() { return state.ping; }, shards: { size: 1 } },
  shard: null,
  users: {
    fetch: async (id: string) => {
      if (state.unknownUsers.has(id)) { throw new Error("Unknown User"); }
      const send = async (raw: string | { content: string }) => { const text = typeof raw === "string" ? raw : raw.content;
        if (state.closedDms.has(id)) { throw Object.assign(new Error("Cannot send messages to this user"), { code: 50007 }); }
        if (state.abortedDms.has(id)) { throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" }); }
        state.dms.push(`${id}: ${text}`);
        return { id: "dm" };
      };
      return {
        id,
        send,
        createDM: async () => {
          if (state.dmOpenFails.has(id)) { throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" }); }
          return { send };
        },
      };
    },
  },
  channels: {
    fetch: async () => ({
      send: async (payload: string | { content: string; nonce?: string; allowedMentions?: { parse: string[] }; flags?: number }) => {
        // L'annonce porte un jeton d'unicité ; un signalement au canal de logs non.
        const live = typeof payload !== "string" && payload.nonce !== undefined;
        if (live && state.liveSendError) { throw state.liveSendError; }
        if (!live && state.logSendFailures > 0) {
          state.logSendFailures--;
          throw Object.assign(new Error("API resource overloaded"), { code: 130000 });
        }
        if (!live && typeof payload !== "string") {
          state.logMentions.push(payload.allowedMentions ?? null);
          state.logFlags.push(payload.flags ?? null);
          state.logs.push(payload.content);
        } else {
          state.logs.push(payload as string);
        }
        return { id: "log" };
      },
    }),
  },
  guilds: {
    get cache() {
      if (state.cacheThrows) { throw new Error("cache illisible"); }
      return joined;
    },
    fetch: async (id: string) => {
      if (id !== HOME.id) { throw new Error("Unknown Guild"); }
      return HOME;
    },
  },
} as unknown as Client;

let server: Server;
let baseUrl: string;

/** Lignes d'erreur écrites au démarrage de l'API (routes enveloppées d'office). */
const startupErrors: string[] = [];

test.before(async () => {
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { startupErrors.push(args.map(String).join(" ")); };
  try {
    server = startInternalApi(fakeClient);
  } finally {
    console.error = consoleError;
  }
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.beforeEach(() => {
  state.ready = true;
  state.ping = 42;
  state.logs.length = 0;
  state.logMentions.length = 0;
  state.logFlags.length = 0;
  state.dms.length = 0;
  state.unknownUsers.clear();
  state.closedDms.clear();
  state.abortedDms.clear();
  state.dmOpenFails.clear();
  state.homeMembers.clear();
  state.searchHangs = false;
  state.onSearch = () => {};
  state.cacheThrows = false;
  state.liveSendError = null;
  state.logSendFailures = 0;
  resetLiveLogThrottle();
  resetInternalErrorReports();
  resetAuthQuotas();
  resetRouteQuotas();
  clearStatsCache();
  resetLegacyLoginCodeWarning();
  process.env.INTERNAL_API_TOKEN = TOKEN;
  delete process.env.INTERNAL_API_ALLOW_NO_TOKEN;
  if (ORIGINAL_NODE_ENV === undefined) { delete process.env.NODE_ENV; } else { process.env.NODE_ENV = ORIGINAL_NODE_ENV; }
  delete process.env.SITE_INTERNAL_TOKEN;
  process.env.INTERNAL_API_HOST = "127.0.0.1";
  process.env.CLIENT_ID = "600000000000000001";
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await resetBddInstance();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

type CallOptions = { method?: string; body?: unknown; token?: string | null; headers?: Record<string, string> };

/** Méthode, en-têtes et corps d'un appel : une seule construction pour les deux transports. */
function buildRequest(options: CallOptions): { method: string; headers: Record<string, string>; payload: string | undefined } {
  const headers: Record<string, string> = { ...options.headers };
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) { headers["x-internal-token"] = token; }
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (payload !== undefined) { headers["content-type"] = "application/json"; }
  return { method: options.method ?? (payload === undefined ? "GET" : "POST"), headers, payload };
}

async function call(route: string, options: CallOptions = {}): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const { method, headers, payload } = buildRequest(options);
  const response = await fetch(baseUrl + route, { method, headers, body: payload });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, headers: response.headers };
}

/**
 * Appel sous horloge simulée, par `node:http` sans connexion gardée plutôt que `fetch` :
 * undici arme ses minuteries internes au premier appel, et un `setTimeout` simulé
 * à ce moment-là déréglait les délais d'en-têtes des appels suivants
 * (`UND_ERR_HEADERS_TIMEOUT` intermittent). Les sockets de `node:http` ne lisent
 * pas l'horloge simulée.
 */
function callUnderMockedClock(route: string, options: CallOptions = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { method, headers, payload } = buildRequest(options);
  return new Promise((resolve, reject) => {
    const req = http.request(baseUrl + route, { method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        // Un corps qui n'est pas du JSON (page d'erreur, réponse tronquée) rejette
        // l'appel au lieu de lever dans l'écouteur, hors du test.
        try {
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} });
        } catch (error) {
          reject(new Error(`réponse ${res.statusCode ?? 0} illisible : ${String(error)}`));
        }
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

async function sql(query: string, values: unknown[] = []): Promise<void> {
  const bdd = await getBddInstance();
  await bdd.raw(query, values);
}

async function clearActivity(): Promise<void> {
  for (const table of ["ChannelPartner", "DPMsg", "OGMsg", "Scrim", "Recrute", "ActivityDaily", "DailySnapshot", "ServerModule", "AdhesionInterval", "RefereeRole"]) {
    await sql(`DELETE FROM ${table}`);
  }
}

/** Mois-jour UTC d'il y a `days` jours, comme les étiquettes de `/internal/activity`. */
function label(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(5, 10);
}

// --- Authentification -------------------------------------------------------

test("auth : sans jeton ou avec un mauvais jeton, 401 UNAUTHORIZED", async () => {
  for (const token of [null, "mauvais", ""]) {
    const res = await call("/internal/invite", { token });
    assert.equal(res.status, 401, `jeton ${String(token)}`);
    assert.deepEqual(res.body, { error: "UNAUTHORIZED" });
  }
});

test("auth : le refus précède la route, même inconnue", async () => {
  const res = await call("/internal/route-inexistante", { token: null });
  assert.equal(res.status, 401);
});

test("auth : le bon jeton passe", async () => {
  const res = await call("/internal/invite");
  assert.equal(res.status, 200);
});

test("authorize_absentTokenNoOptIn_returns503OnLoopback", async () => {
  delete process.env.INTERNAL_API_TOKEN;
  const res = await call("/internal/invite", { token: null });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("authorize_absentTokenOptIn_loopbackPasses", async () => {
  delete process.env.INTERNAL_API_TOKEN;
  allowNoTokenForDev();
  const res = await call("/internal/invite", { token: null });
  assert.equal(res.status, 200);
});

test("authorize_absentTokenOptInWithoutNodeEnv_returns503", async () => {
  // La production du bot ne définit pas NODE_ENV : l'option seule n'ouvre rien.
  delete process.env.INTERNAL_API_TOKEN;
  delete process.env.NODE_ENV;
  process.env.INTERNAL_API_ALLOW_NO_TOKEN = "1";
  const res = await call("/internal/invite", { token: null });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("authorize_base64TokenOf44Chars_accepted", async () => {
  const base64Token = "Zm9vYmFyYmF6cXV4K0FCQ0RFRkdISUpLTE1OT1BRUlM=";
  process.env.INTERNAL_API_TOKEN = base64Token;
  const res = await call("/internal/invite", { token: base64Token });
  assert.equal(res.status, 200);
});

test("limitInternalRoutes_caseVariants_shareTheRouteQuota", async () => {
  const limit = ROUTE_LIMITS["POST /internal/announce/live"] ?? 0;
  for (let i = 0; i < limit; i++) { await call("/internal/announce/live", { body: {} }); }
  const res = await call("/internal/Announce/LIVE", { body: {} });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "RATE_LIMITED" });
});

test("internalStats_overDefaultRouteLimit_neverRefusedAndServedFromCache", async () => {
  // Suivie par la page publique /bot du site : jamais de 429 (il ouvrirait le
  // coupe-circuit du site), coût borné par le cache.
  for (let i = 0; i < DEFAULT_ROUTE_REQUESTS_PER_MINUTE; i++) { takeRouteSlot("GET /internal/stats"); }
  await clearActivity();
  const first = await call("/internal/stats");
  assert.equal(first.status, 200);
  await sql("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('c-cache', ?)", [ALPHA.id]);
  const second = await call("/internal/stats");
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
});

test("authorize_shortToken_returns503", async () => {
  // Pas que de l'hexadécimal : 43 caractères exigés.
  process.env.INTERNAL_API_TOKEN = TOKEN.slice(0, 42);
  const res = await call("/internal/invite", { token: TOKEN.slice(0, 42) });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("authorize_shortHexToken_returns503", async () => {
  const hexToken = "ab".repeat(30);
  process.env.INTERNAL_API_TOKEN = hexToken;
  const res = await call("/internal/invite", { token: hexToken });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("authorize_tokenEqualsSiteToken_returns503", async () => {
  process.env.SITE_INTERNAL_TOKEN = TOKEN;
  const res = await call("/internal/invite");
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("limitInternalRoutes_overLimit_returns429RateLimitedWithRetryAfter", async () => {
  const limit = ROUTE_LIMITS["POST /internal/announce/live"] ?? 0;
  for (let i = 0; i < limit; i++) { await call("/internal/announce/live", { body: {} }); }
  const res = await call("/internal/announce/live", { body: { message: "Alpha contre Beta", streamUrl: "https://www.twitch.tv/bluegenji" } });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "RATE_LIMITED" });
  assert.ok(Number(res.headers.get("retry-after")) >= 1);
});

/** Requête en forme absolue (`POST http://hôte/chemin`), qu'Express route comme la forme ordinaire. */
function callAbsoluteForm(route: string, body: unknown): Promise<number> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(baseUrl, {
      method: "POST",
      path: `http://localhost${route}`,
      headers: { "x-internal-token": TOKEN, "content-type": "application/json" },
      agent: false,
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("limitInternalRoutes_absoluteFormTarget_sharesRouteQuota", async () => {
  const limit = ROUTE_LIMITS["POST /internal/announce/live"] ?? 0;
  for (let i = 0; i < limit; i++) { await call("/internal/announce/live", { body: {} }); }
  assert.equal(await callAbsoluteForm("/internal/announce/live", {}), 429);
});

test("notifyDm_nothingSent_budgetRefunded", async () => {
  // Une place restante, prise par un envoi dont rien n'est parti (destinataire
  // introuvable) : elle est rendue, un nouvel essai passe.
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW - 1);
  const delivered = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "444444444444444444" }] } });
  assert.equal(delivered.status, 200);
  assert.deepEqual(delivered.body, { sent: 0, unresolved: ["444444444444444444"], failed: [] });
  const next = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "444444444444444444" }] } });
  assert.equal(next.status, 200);
});

test("authorize_wrongTokenBeyondFailedAuthLimit_returns429", async () => {
  for (let i = 0; i < FAILED_AUTH_PER_MINUTE; i++) { takeFailedAuthSlot(); }
  const res = await call("/internal/invite", { token: "jeton-faux" });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "RATE_LIMITED" });
});

test("authorize_rightTokenWhileFailedAuthLimitFull_allowed", async () => {
  for (let i = 0; i < FAILED_AUTH_PER_MINUTE; i++) { takeFailedAuthSlot(); }
  const res = await call("/internal/invite");
  assert.equal(res.status, 200);
});

test("authorize_wrongTokenBelowFailedAuthLimit_returns401", async () => {
  const res = await call("/internal/invite", { token: "jeton-faux" });
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: "UNAUTHORIZED" });
});

test("notifyReferees_staffBudgetExhausted_returns429NoAlert", async () => {
  chargeStaffAlertDms(STAFF_ALERT_DMS_PER_WINDOW);
  const res = await call("/internal/notify/referees", { body: { message: "x", context: "test" } });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "RATE_LIMITED" });
  assert.deepEqual(state.logs, []);
});

test("notifyLeadership_staffBudgetExhausted_returns429", async () => {
  chargeStaffAlertDms(STAFF_ALERT_DMS_PER_WINDOW);
  const res = await call("/internal/notify/leadership", { body: { message: "x", context: "test" } });
  assert.equal(res.status, 429);
});

test("limitInternalRoutes_unknownRoutes_shareOneBucketWithoutStarvingRealRoutes", async () => {
  for (let i = 0; i < OTHER_ROUTES_REQUESTS_PER_MINUTE; i++) {
    const res = await call(`/internal/route-inventee-${i}`);
    assert.equal(res.status, 404);
  }
  const refused = await call("/internal/route-inventee-neuve");
  assert.equal(refused.status, 429);
  // Une vraie route jamais appelée garde son quota propre.
  const real = await call("/internal/invite");
  assert.equal(real.status, 200);
});

test("auth : sans INTERNAL_API_TOKEN, l'annonce @everyone est refusée même sur la boucle locale", async () => {
  delete process.env.INTERNAL_API_TOKEN;
  // Option de développement ouverte : c'est la garde de la route qui refuse.
  allowNoTokenForDev();
  const res = await call("/internal/announce/live", {
    token: null,
    body: { message: "Alpha contre Beta", streamUrl: "https://www.twitch.tv/bluegenji" },
  });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("authorize_blankToken_returns503EvenOnLoopback", async () => {
  process.env.INTERNAL_API_TOKEN = "   ";
  for (const [route, body] of [
    ["/internal/invite", undefined],
    ["/internal/announce/live", { message: "Alpha contre Beta", streamUrl: "https://www.twitch.tv/bluegenji" }],
    ["/internal/auth/send-code", { discordId: "123456789012345678", code: "7K3QX9MD" }],
  ] as const) {
    const res = await call(route, { token: null, body });
    assert.equal(res.status, 503, route);
    assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
  }
  assert.deepEqual(state.dms, []);
});

test("auth : sans INTERNAL_API_TOKEN sur une interface publique, tout est refusé en 503", async () => {
  delete process.env.INTERNAL_API_TOKEN;
  process.env.INTERNAL_API_HOST = "0.0.0.0";
  const res = await call("/internal/invite", { token: "peu-importe" });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "INTERNAL_API_TOKEN_NOT_CONFIGURED" });
});

test("hors de /internal, aucune garde ni route ; aucune version de framework annoncée", async () => {
  const res = await fetch(baseUrl + "/ailleurs");
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-powered-by"), null);
});

// --- Santé, état, invitation ------------------------------------------------

test("/internal/health : client prêt et base lisible, 200 healthy", async () => {
  const res = await call("/internal/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "healthy", checks: { discord: "ok", latency: 42, database: "ok" } });
});

test("/internal/health?scope=discord : client seul, sans sonde de la base", async () => {
  const res = await call("/internal/health?scope=discord");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "healthy", checks: { discord: "ok", latency: 42 } });
});

test("/internal/health?scope=discord : client non prêt, 503 discord down", async () => {
  state.ready = false;
  const res = await call("/internal/health?scope=discord");
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { status: "unhealthy", checks: { discord: "down", latency: 42 } });
});

test("/internal/health : client non prêt ou latence > 1 s, 503 unhealthy", async () => {
  state.ready = false;
  let res = await call("/internal/health");
  assert.equal(res.status, 503);
  assert.equal(res.body.status, "unhealthy");
  assert.equal((res.body.checks as Record<string, unknown>).discord, "down");

  state.ready = true;
  state.ping = 1500;
  res = await call("/internal/health");
  assert.equal(res.status, 503);
  assert.equal((res.body.checks as Record<string, unknown>).latency, 1500);
});

test("/internal/health : latence négative bornée à 0, client en panne signalé en error", async () => {
  state.ping = -1;
  let res = await call("/internal/health");
  assert.equal((res.body.checks as Record<string, unknown>).latency, 0);

  state.ready = "throw";
  res = await call("/internal/health");
  assert.equal(res.status, 503);
  assert.equal((res.body.checks as Record<string, unknown>).discord, "error");
});

/**
 * `/internal/status` mesure le CPU sur 100 ms (`setTimeout`) : l'horloge est
 * simulée et avancée jusqu'à la réponse, plutôt que d'attendre en vrai.
 */
async function callStatus(t: test.TestContext): Promise<Awaited<ReturnType<typeof callUnderMockedClock>>> {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    let settled = false;
    const pending = callUnderMockedClock("/internal/status").finally(() => { settled = true; });
    for (let i = 0; i < 1000 && !settled; i++) {
      t.mock.timers.tick(10);
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(settled, "/internal/status n'a pas répondu sous l'horloge simulée");
    return await pending;
  } finally {
    t.mock.timers.reset();
  }
}

test("/internal/status : forme de la réponse et état OPERATIONAL / DEGRADED / DOWN", { timeout: 5000 }, async (t) => {
  let res = await callStatus(t);
  assert.equal(res.status, 200);
  for (const field of ["startupTs", "uptimeMs", "version", "buildHash", "buildDate", "gatewayLatency", "cpuUsage", "ramUsage"]) {
    assert.ok(field in res.body, `${field} absent`);
  }
  assert.deepEqual(res.body.shardCount, { active: 1, total: 1 });
  assert.equal(res.body.gatewayLatency, 42);
  assert.ok((res.body.cpuUsage as number) >= 0 && (res.body.cpuUsage as number) <= 100);
  assert.equal(res.body.status, "OPERATIONAL");

  state.ping = 600;
  res = await callStatus(t);
  assert.equal(res.body.status, "DEGRADED");

  state.ready = false;
  res = await callStatus(t);
  assert.equal(res.body.status, "DOWN");
});

test("/internal/status : client en panne, 500 INTERNAL_STATUS_ERROR et détail au journal", { timeout: 5000 }, async (t) => {
  state.ready = "throw";
  const res = await callStatus(t);
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: "INTERNAL_STATUS_ERROR" });
  // Type et code seuls : le message de l'exception ne part pas au journal.
  assert.ok(state.logs.some((l) => l.startsWith("/internal/status error: Error, code")), JSON.stringify(state.logs));
  assert.ok(state.logs.every((l) => !l.includes("client détruit")));
});

test("/internal/invite : lien d'autorisation OAuth2 du bot", async () => {
  const res = await call("/internal/invite");
  assert.deepEqual(res.body, {
    url: "https://discord.com/api/oauth2/authorize?client_id=600000000000000001&permissions=1099511627776&scope=bot%20applications.commands",
    permissions: "1099511627776",
    scopes: ["bot", "applications.commands"],
  });
});

test("/internal/invite : sans CLIENT_ID, 500 CLIENT_ID_NOT_CONFIGURED", async () => {
  delete process.env.CLIENT_ID;
  const res = await call("/internal/invite");
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: "CLIENT_ID_NOT_CONFIGURED" });
});

// --- Statistiques -----------------------------------------------------------

test("/internal/stats : compteurs sur la fenêtre de conservation", async () => {
  await clearActivity();
  await sql("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('c1', ?), ('c2', ?), ('c3', ?)", [ALPHA.id, ALPHA.id, BETA.id]);
  await sql("INSERT INTO OGMsg (id_msg, id_author, date) VALUES ('o1', 'u1', datetime('now')), ('o2', 'u1', datetime('now', '-1 day')), ('o3', 'u2', datetime('now', '-2 day')), ('o-old', 'u3', datetime('now', '-20 day'))");
  await sql("INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('d1', 'c1', 'o1', datetime('now')), ('d-old', 'c1', 'o-old', datetime('now', '-20 day'))");

  const res = await call("/internal/stats");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    affiliatedServers: 2,
    affiliatedChannels: 3,
    messagesLast7Days: 3,
    relayedMessagesLast7Days: 1,
    uniqueUsersLast7Days: 2,
    windowDays: 7,
  });
});

test("/internal/kpis : sans instantané, delta nul et séries plates à la valeur courante", async () => {
  await clearActivity();
  await sql("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('c1', ?)", [ALPHA.id]);
  await sql("INSERT INTO OGMsg (id_msg, id_author, date) VALUES ('o1', 'u1', datetime('now')), ('o2', 'u1', datetime('now', '-3 day'))");
  await sql("INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('d1', 'c1', 'o1', datetime('now'))");

  const res = await call("/internal/kpis");
  assert.equal(res.status, 200);
  const servers = res.body.servers as { value: number; delta: string; series: number[] };
  const channels = res.body.channels as { value: number; delta: string; series: number[] };
  const messages = res.body.messages as { value: number; delta: null; series: number[] };
  const relays = res.body.relays as { value: number; delta: null; series: number[] };
  assert.deepEqual(servers, { value: 2, delta: "+0", series: new Array(12).fill(2) });
  assert.deepEqual(channels, { value: 1, delta: "+0", series: new Array(12).fill(1) });
  assert.equal(messages.value, 2);
  assert.equal(messages.delta, null);
  assert.equal(messages.series.length, 12);
  assert.equal(messages.series[11], 1, "message du jour dans le dernier point");
  assert.equal(messages.series.reduce((a, b) => a + b, 0), 2);
  assert.equal(relays.value, 1);
  assert.equal(relays.series[11], 1);
  assert.equal(res.body.windowDays, 7);
});

test("/internal/kpis : l'instantané d'il y a 30 jours donne le delta, les instantanés la série", async () => {
  await clearActivity();
  await sql("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('c1', ?), ('c2', ?), ('c3', ?)", [ALPHA.id, ALPHA.id, BETA.id]);
  await sql("INSERT INTO DailySnapshot (date, servers_count, channels_count) VALUES (date('now', '-30 day'), 5, 1), (date('now'), 2, 3)");

  const res = await call("/internal/kpis");
  const servers = res.body.servers as { delta: string; series: number[] };
  const channels = res.body.channels as { delta: string; series: number[] };
  assert.equal(servers.delta, "-3");
  assert.equal(channels.delta, "+2");
  assert.equal(servers.series[0], 5, "le plus ancien instantané ouvre la série");
  assert.equal(servers.series[11], 2, "le plus récent la ferme");
  assert.equal(channels.series.length, 12);
});

test("/internal/servers : serveurs triés par relais, statut, sparkline et couleur", async () => {
  await clearActivity();
  await sql("INSERT INTO ChannelPartner (id_channel, id_guild) VALUES ('ca', ?), ('cb', ?)", [ALPHA.id, BETA.id]);
  await sql("INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('d1', 'ca', 'o', datetime('now')), ('d2', 'ca', 'o', datetime('now')), ('d3', 'ca', 'o', datetime('now', '-3 day')), ('d4', 'cb', 'o', datetime('now', '-3 day'))");

  const res = await call("/internal/servers");
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 2);
  assert.equal(res.body.limit, 8);
  assert.equal(res.body.offset, 0);
  assert.equal(res.body.windowDays, 7);
  const [first, second] = res.body.servers as Array<Record<string, unknown>>;
  assert.equal(first.id, ALPHA.id);
  assert.equal(first.name, "alpha");
  assert.equal(first.memberCount, 120);
  assert.equal(first.relays7j, 3);
  assert.equal(first.status, "ok");
  assert.equal(first.sigil, "A");
  assert.match(first.accentColor as string, /^hsl\(\d+, 65%, 50%\)$/);
  assert.equal((first.sparkline as number[]).length, 10);
  assert.equal((first.sparkline as number[])[9], 2);
  assert.equal(second.id, BETA.id);
  assert.equal(second.relays7j, 1);
  assert.equal(second.status, "lag", "dernier relais il y a trois jours");
});

test("/internal/servers : un serveur sans relais est « off »", async () => {
  await clearActivity();
  const res = await call("/internal/servers");
  for (const s of res.body.servers as Array<Record<string, unknown>>) {
    assert.equal(s.status, "off");
    assert.equal(s.relays7j, 0);
    assert.deepEqual(s.sparkline, new Array(10).fill(0));
  }
});

test("/internal/servers : pagination et bornes de limit/offset", async () => {
  await clearActivity();
  let res = await call("/internal/servers?limit=1&offset=1");
  assert.equal((res.body.servers as unknown[]).length, 1);
  assert.equal(res.body.limit, 1);
  assert.equal(res.body.offset, 1);

  res = await call("/internal/servers?limit=500");
  assert.equal(res.body.limit, 100);
  res = await call("/internal/servers?limit=0&offset=-4");
  assert.equal(res.body.limit, 1);
  assert.equal(res.body.offset, 0);
});

test("/internal/servers : limit/offset illisibles retombent sur les valeurs par défaut", async () => {
  const res = await call("/internal/servers?limit=abc&offset=xyz");
  assert.equal(res.status, 200);
  assert.equal(res.body.limit, 8);
  assert.equal(res.body.offset, 0);
  assert.equal((res.body.servers as unknown[]).length, 2);

  const empty = await call("/internal/servers?limit=&offset=%20");
  assert.equal(empty.body.limit, 8, "paramètre vide : défaut, pas 0 borné à 1");
  assert.equal(empty.body.offset, 0);

  const fraction = await call("/internal/servers?limit=1.9");
  assert.equal(fraction.body.limit, 1, "fraction tronquée");
});

// --- Activité (plages 7j / 30j / 90j) ---------------------------------------

test("/internal/activity : plage inconnue, 400 INVALID_RANGE avec les plages admises", async () => {
  const res = await call("/internal/activity?range=1an");
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_RANGE", allowed: ["7j", "30j", "90j"] });
});

test("/internal/activity : 7j par défaut, jour par jour jusqu'à aujourd'hui", async () => {
  await clearActivity();
  await sql("INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('d1', 'c', 'o', datetime('now')), ('d2', 'c', 'o', datetime('now')), ('d3', 'c', 'o', datetime('now', '-2 day')), ('d-old', 'c', 'o', datetime('now', '-20 day'))");
  await sql("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES ('u', 'ow', 'gold', ?, datetime('now'))", [ALPHA.id]);

  const res = await call("/internal/activity");
  assert.equal(res.status, 200);
  assert.equal(res.body.range, "7j");
  const labels = res.body.labels as string[];
  const relays = res.body.relays as number[];
  const scrims = res.body.scrims as number[];
  assert.equal(labels.length, 7);
  assert.equal(labels[6], label(0));
  assert.equal(labels[0], label(6));
  assert.equal(relays[6], 2);
  assert.equal(relays[4], 1);
  assert.equal(relays.reduce((a, b) => a + b, 0), 3, "relais hors fenêtre exclus");
  assert.equal(scrims[6], 1);
  assert.equal(res.body.avgPerDay, Number((3 / 7).toFixed(2)));
  assert.equal(res.body.windowDays, 7);
});

test("/internal/activity : 30j et 90j, relais bornés à la conservation, scrims repliés comptés", async () => {
  await clearActivity();
  await sql("INSERT INTO DPMsg (id_msg, id_channel, id_og, date) VALUES ('d1', 'c', 'o', datetime('now')), ('d-old', 'c', 'o', datetime('now', '-20 day'))");
  await sql("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES ('u', 'ow', 'gold', ?, datetime('now', '-10 day'))", [ALPHA.id]);
  await sql("INSERT INTO ActivityDaily (kind, day, id_guild, detail, count) VALUES ('scrim', date('now', '-60 day'), '', '', 4), ('recrute', date('now', '-60 day'), '', '', 9)");

  const month = await call("/internal/activity?range=30j");
  assert.equal((month.body.labels as string[]).length, 30);
  assert.equal((month.body.relays as number[]).reduce((a, b) => a + b, 0), 1, "relais d'il y a 20 jours hors conservation");
  assert.equal((month.body.scrims as number[])[19], 1);
  assert.equal((month.body.scrims as number[]).reduce((a, b) => a + b, 0), 1, "le repli d'il y a 60 jours sort de la plage");
  assert.equal(month.body.avgPerDay, Number((1 / 7).toFixed(2)), "moyenne sur les jours conservés");

  const quarter = await call("/internal/activity?range=90j");
  const scrims = quarter.body.scrims as number[];
  assert.equal(scrims.length, 90);
  assert.equal(scrims[29], 4, "compteur journalier ActivityDaily");
  assert.equal(scrims.reduce((a, b) => a + b, 0), 5, "les recrutements repliés ne comptent pas");
});

// --- Modules par serveur ----------------------------------------------------

test("/internal/servers/:id/modules : identifiant invalide 400, serveur non rejoint 404", async () => {
  let res = await call("/internal/servers/abc/modules");
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_GUILD_ID" });
  res = await call("/internal/servers/333333333333333333/modules");
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: "GUILD_NOT_JOINED" });
});

test("/internal/servers/:id/modules : modules actifs par défaut avec leurs compteurs sur 30 jours", async () => {
  await clearActivity();
  await sql("INSERT INTO Scrim (id_author, game, level, id_guild, date) VALUES ('u', 'ow', 'gold', ?, datetime('now')), ('u', 'ow', 'gold', ?, datetime('now', '-40 day')), ('u', 'ow', 'gold', ?, datetime('now'))", [ALPHA.id, ALPHA.id, BETA.id]);
  await sql("INSERT INTO Recrute (id_author, role, id_guild, date) VALUES ('u', 'tank', ?, datetime('now'))", [ALPHA.id]);
  await sql("INSERT INTO AdhesionInterval (message, guild_id, author_id, interval_days) VALUES ('m', ?, 'a', 7), ('m', ?, 'a', 7)", [ALPHA.id, ALPHA.id]);

  const res = await call(`/internal/servers/${ALPHA.id}/modules`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    guildId: ALPHA.id,
    modules: [
      { key: "annonces", enabled: true, count30j: 2 },
      { key: "scrims", enabled: true, count30j: 1 },
      { key: "recrutement", enabled: true, count30j: 1 },
    ],
  });
});

test("PUT /internal/servers/:id/modules/:key : validations", async () => {
  let res = await call("/internal/servers/abc/modules/scrims", { method: "PUT", body: { enabled: false } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_GUILD_ID" });
  res = await call(`/internal/servers/${ALPHA.id}/modules/inconnu`, { method: "PUT", body: { enabled: false } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_MODULE_KEY", allowed: ["annonces", "scrims", "recrutement"] });
  res = await call("/internal/servers/333333333333333333/modules/scrims", { method: "PUT", body: { enabled: false } });
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: "GUILD_NOT_JOINED" });
});

test("PUT /internal/servers/:id/modules/:key : bascule lue par la route GET", async () => {
  await clearActivity();
  let res = await call(`/internal/servers/${ALPHA.id}/modules/scrims`, { method: "PUT", body: { enabled: false } });
  assert.deepEqual(res.body, { guildId: ALPHA.id, module: "scrims", enabled: false });
  const read = await call(`/internal/servers/${ALPHA.id}/modules`);
  assert.equal((read.body.modules as Array<{ key: string; enabled: boolean }>).find((m) => m.key === "scrims")?.enabled, false);

  for (const enabled of [true, 1, "true"]) {
    res = await call(`/internal/servers/${ALPHA.id}/modules/scrims`, { method: "PUT", body: { enabled } });
    assert.equal(res.body.enabled, true, `valeur ${JSON.stringify(enabled)}`);
  }
  for (const enabled of ["oui", 0, null]) {
    res = await call(`/internal/servers/${ALPHA.id}/modules/scrims`, { method: "PUT", body: { enabled } });
    assert.equal(res.body.enabled, false, `valeur ${JSON.stringify(enabled)}`);
  }
  res = await call(`/internal/servers/${ALPHA.id}/modules/scrims`, { method: "PUT" });
  assert.equal(res.body.enabled, false, "corps absent : désactivé");
});

// --- Connexion par code -----------------------------------------------------

test("/internal/auth/resolve : handle absent, 400 INVALID_PAYLOAD", async () => {
  for (const body of [{}, { handle: "   " }]) {
    const res = await call("/internal/auth/resolve", { body });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "INVALID_PAYLOAD" });
  }
});

test("/internal/auth/resolve : un identifiant numérique est rendu tel quel", async () => {
  const res = await call("/internal/auth/resolve", { body: { handle: "123456789012345678" } });
  assert.deepEqual(res.body, { discordId: "123456789012345678", matchedBy: "id" });
});

test("/internal/auth/resolve : pseudo trouvé dans un serveur rejoint, sinon 404", async () => {
  state.homeMembers.set("555555555555555555", member("555555555555555555", "Joueur"));
  let res = await call("/internal/auth/resolve", { body: { handle: "@joueur" } });
  assert.deepEqual(res.body, { discordId: "555555555555555555", matchedBy: "tag" });

  res = await call("/internal/auth/resolve", { body: { handle: "personne" } });
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: "DISCORD_USER_NOT_FOUND" });
});

test("resolve_partnerBudgetExhausted_returns503BusyNot404", async () => {
  // Les serveurs rejoints de ce double sont des partenaires (la maison n'est
  // joignable que par `guilds.fetch`).
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE);
  const res = await call("/internal/auth/resolve", { body: { handle: "personne" } });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "BOT_RESOLVE_BUSY" });
});

test("/internal/auth/resolve : panne de résolution, 500 sans le pseudo au journal", async () => {
  state.cacheThrows = true;
  const res = await call("/internal/auth/resolve", { body: { handle: "pseudo-secret" } });
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: "INTERNAL_RESOLVE_ERROR" });
  assert.equal(state.logs.length, 1);
  assert.ok(!state.logs[0].includes("pseudo-secret"), "le pseudo ne part pas au journal");
});

test("/internal/auth/resolve : serveurs muets, 504 BOT_RESOLVE_TIMEOUT sans journal Discord", async (t) => {
  t.mock.method(console, "warn", () => {});
  // Horloge simulée : l'échéance de 2,5 s tombe sur commande, pas en vrai.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let searched = 0;
  state.searchHangs = true;
  state.onSearch = () => { searched++; };
  const pending = callUnderMockedClock("/internal/auth/resolve", { body: { handle: "lent" } });
  for (let i = 0; i < 1000 && searched < joined.size; i++) { await new Promise((r) => setImmediate(r)); }
  assert.equal(searched, joined.size, "chaque serveur rejoint interrogé");
  t.mock.timers.tick(RESOLVE_BUDGET_MS);
  const res = await pending;
  assert.equal(res.status, 504);
  assert.deepEqual(res.body, { error: "BOT_RESOLVE_TIMEOUT" });
  assert.deepEqual(state.logs, []);
});

test("authorize_envTokenWithTrailingNewline_acceptsTrimmedHeader", async () => {
  process.env.INTERNAL_API_TOKEN = `${TOKEN}\n`;
  const res = await call("/internal/health?scope=discord");
  assert.equal(res.status, 200);
});

test("health_dbProbeReturnsNothing_503DatabaseError", async (t) => {
  const bdd = await getBddInstance();
  t.mock.method(bdd, "get", async () => undefined);
  const res = await call("/internal/health");
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { status: "unhealthy", checks: { discord: "ok", latency: 42, database: "error" } });
});

test("health_scopeDiscordUppercase_skipsDatabase", async () => {
  const res = await call("/internal/health?scope=Discord");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "healthy", checks: { discord: "ok", latency: 42 } });
});

test("resolve_handle64Chars_notRejectedAsInvalid", async () => {
  const res = await call("/internal/auth/resolve", { body: { handle: "a".repeat(MAX_HANDLE_LENGTH) } });
  assert.equal(res.status, 404);
});

test("resolve_handle65Chars_400InvalidPayload", async () => {
  let searched = 0;
  state.onSearch = () => { searched++; };
  const res = await call("/internal/auth/resolve", { body: { handle: "a".repeat(MAX_HANDLE_LENGTH + 1) } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_PAYLOAD" });
  assert.equal(searched, 0, "aucune requête à la passerelle");
});

test("resolve_quotaExhausted_503BotResolveBusy", async () => {
  for (let i = 0; i < RESOLVE_PER_MINUTE; i++) {
    await call("/internal/auth/resolve", { body: { handle: "123456789012345678" } });
  }
  const res = await call("/internal/auth/resolve", { body: { handle: "123456789012345678" } });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "BOT_RESOLVE_BUSY" });
});

test("sendCode_eleventhToSameRecipient_429NoDm", async () => {
  const body = { discordId: "123456789012345678", code: "7K3QX9MD", locale: "fr" };
  for (let i = 0; i < SEND_CODE_PER_ACCOUNT; i++) { await call("/internal/auth/send-code", { body }); }
  state.dms.length = 0;
  const res = await call("/internal/auth/send-code", { body });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "TOO_MANY_CODE_REQUESTS" });
  assert.deepEqual(state.dms, []);
});

test("sendCode_legacySixDigit_warnsOnceWithoutCodeOrId", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "042137" } });
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "042138" } });
  const lines = warn.mock.calls.map((c) => String(c.arguments[0])).filter((line) => line.includes("6 chiffres"));
  assert.equal(lines.length, 1, "une ligne par heure au plus");
  assert.ok(!lines[0].includes("042137") && !lines[0].includes("123456789012345678"));
});

test("sendCode_dmRefusedWithCode_keepsSlot", async () => {
  // Message lancé puis refusé avec un code JSON : le refus peut suivre un
  // premier essai qui a écrit (discord.js réessaie), la place reste prise.
  const body = { discordId: "123456789012345678", code: "7K3QX9MD" };
  state.closedDms.add(body.discordId);
  for (let i = 0; i < SEND_CODE_PER_ACCOUNT; i++) { await call("/internal/auth/send-code", { body }); }
  state.closedDms.delete(body.discordId);
  const res = await call("/internal/auth/send-code", { body });
  assert.equal(res.status, 429);
});

test("sendCode_dmChannelOpenFails_refundsSlot", async () => {
  // Échec à l'ouverture du salon privé : aucun message n'est parti, la place est rendue.
  const body = { discordId: "123456789012345678", code: "7K3QX9MD" };
  state.dmOpenFails.add(body.discordId);
  for (let i = 0; i < SEND_CODE_PER_ACCOUNT; i++) {
    const res = await call("/internal/auth/send-code", { body });
    assert.equal(res.status, 500);
  }
  state.dmOpenFails.delete(body.discordId);
  const res = await call("/internal/auth/send-code", { body });
  assert.equal(res.status, 200);
  assert.equal(state.dms.length, 1);
});

test("sendCode_dmFails_globalPlaceNotRefunded", async () => {
  // Le quota global compte les appels à Discord, envois ratés compris.
  for (let i = 0; i < SEND_CODE_PER_MINUTE; i++) {
    const id = String(100000000000000000n + BigInt(i));
    state.closedDms.add(id);
    await call("/internal/auth/send-code", { body: { discordId: id, code: "7K3QX9MD" } });
  }
  const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "7K3QX9MD" } });
  assert.equal(res.status, 429);
});

test("sendCode_legacyRefusedByQuota_notCounted", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const body = { discordId: "123456789012345678", code: "7K3QX9MD" };
  for (let i = 0; i < SEND_CODE_PER_ACCOUNT; i++) { await call("/internal/auth/send-code", { body }); }
  const refused = await call("/internal/auth/send-code", { body: { ...body, code: "042137" } });
  assert.equal(refused.status, 429);
  const lines = warn.mock.calls.map((c) => String(c.arguments[0])).filter((line) => line.includes("6 chiffres"));
  assert.deepEqual(lines, []);
});

test("warnLegacyLoginCode_afterSuppressed_lineCarriesCount", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "042137" } });
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "042138" } });
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "042139" } });
  t.mock.timers.tick(60 * 60 * 1000);
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "042140" } });
  const lines = warn.mock.calls.map((c) => String(c.arguments[0])).filter((line) => line.includes("6 chiffres"));
  assert.equal(lines.length, 2);
  assert.ok(lines[1].includes("(+2 identiques tues)"), lines[1]);
});

test("sendCode_eightChar_noLegacyWarning", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "7K3QX9MD" } });
  assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).includes("6 chiffres")).length, 0);
});

test("/internal/auth/send-code : identifiant ou code invalide, 400", async () => {
  const bodies = [
    { discordId: "123", code: "123456" },
    { discordId: "12345678901234567890123456789012", code: "123456" },
    { discordId: "123456789012345678", code: "12345" },
    { discordId: "123456789012345678", code: "abcdef" },
    { discordId: "123456789012345678" },
  ];
  for (const body of bodies) {
    const res = await call("/internal/auth/send-code", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(res.body, { error: "INVALID_PAYLOAD" });
  }
  assert.deepEqual(state.dms, []);
});

test("/internal/auth/send-code : code envoyé en MP et inscrit au flux sans nommer le joueur", async () => {
  const res = await call("/internal/auth/send-code", { body: { discordId: " 123456789012345678 ", code: "042137" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true });
  // Sans `locale` (site plus ancien, ou compte inconnu) : un seul message bilingue.
  assert.deepEqual(state.dms, [
    "123456789012345678: BlueGenji - Code de connexion: **042137** (valide 10 minutes)." +
      "\n\n**— English —**\nBlueGenji - Login code: **042137** (valid for 10 minutes).",
  ]);
  const bdd = await getBddInstance();
  const [last] = await bdd.raw<{ type: string; summary: string; target: string | null }>("SELECT type, summary, target FROM FeedEvent ORDER BY id DESC LIMIT 1");
  assert.equal(last.type, "auth");
  assert.equal(last.target, null);
  assert.ok(!last.summary.includes("123456789012345678"));
});

test("sendCode_eightCharCode_sendsDm200", async () => {
  const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "7K3QX9MD", locale: "fr" } });
  assert.equal(res.status, 200);
  assert.deepEqual(state.dms, ["123456789012345678: BlueGenji - Code de connexion: **7K3QX9MD** (valide 10 minutes)."]);
});

test("sendCode_invalidNewFormatCode_returns400", async () => {
  for (const code of ["7K3QX9MO", "7K3QX9MDA"]) {
    const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code } });
    assert.equal(res.status, 400, code);
    assert.deepEqual(res.body, { error: "INVALID_PAYLOAD" });
  }
  assert.deepEqual(state.dms, []);
});

test("/internal/auth/send-code : la langue du compte choisit le message, une valeur inconnue le rend bilingue", async () => {
  const cases: Array<[unknown, string]> = [
    ["fr", "BlueGenji - Code de connexion: **123123** (valide 10 minutes)."],
    ["en", "BlueGenji - Login code: **123123** (valid for 10 minutes)."],
    [null, "BlueGenji - Code de connexion: **123123** (valide 10 minutes).\n\n**— English —**\nBlueGenji - Login code: **123123** (valid for 10 minutes)."],
    ["de", "BlueGenji - Code de connexion: **123123** (valide 10 minutes).\n\n**— English —**\nBlueGenji - Login code: **123123** (valid for 10 minutes)."],
  ];
  for (const [locale, expected] of cases) {
    state.dms.length = 0;
    const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "123123", locale } });
    assert.equal(res.status, 200, String(locale));
    assert.deepEqual(state.dms, [`123456789012345678: ${expected}`], String(locale));
  }
});

test("sendCode_discordIdOutsideSnowflakeLength_returns400", async () => {
  for (const discordId of ["1".repeat(16), "1".repeat(21)]) {
    const res = await call("/internal/auth/send-code", { body: { discordId, code: "123456" } });
    assert.equal(res.status, 400, discordId);
    assert.deepEqual(res.body, { error: "INVALID_PAYLOAD" });
  }
  assert.deepEqual(state.dms, []);
});

test("sendCode_discordIdAtSnowflakeBounds_sent", async () => {
  for (const discordId of ["1".repeat(17), "1".repeat(20)]) {
    const res = await call("/internal/auth/send-code", { body: { discordId, code: "123456", locale: "fr" } });
    assert.equal(res.status, 200, discordId);
  }
  assert.equal(state.dms.length, 2);
});

test("sendCode_purposeHandle_sendsHandleVerificationText", async () => {
  const res = await call("/internal/auth/send-code", {
    body: { discordId: "123456789012345678", code: "654321", locale: "en", purpose: "handle" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(state.dms, [
    "123456789012345678: BlueGenji - Verification code for your Discord tag: **654321** (valid for 10 minutes). It links this tag to a BlueGenji account; it does not sign you in. If you did not request it, ignore this message and never share this code.",
  ]);
});

test("sendCode_discordErrorWithCode_logsCodeOnly", async () => {
  const users = (fakeClient as unknown as { users: { fetch: unknown } }).users;
  const savedFetch = users.fetch;
  users.fetch = async (id: string) => {
    if (id !== "123456789012345678") { return (savedFetch as (id: string) => Promise<unknown>)(id); }
    throw Object.assign(new Error("Invalid Form Body 123456789012345678 is not snowflake"), { code: 50035 });
  };
  try {
    const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "111111" } });
    assert.equal(res.status, 500);
    assert.ok(state.logs.includes("Failed to send auth code to a player: Error, code 50035"), JSON.stringify(state.logs));
    assert.ok(state.logs.every((l) => !l.includes("snowflake")), "le texte de Discord ne part pas au journal");
  } finally {
    users.fetch = savedFetch;
  }
});

test("sendCode_errorWithoutCode_logsUnknownCode", async () => {
  state.abortedDms.add("123456789012345678");
  await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "111111" } });
  assert.ok(state.logs.includes("Failed to send auth code to a player: AbortError, code inconnu"), JSON.stringify(state.logs));
});

test("sendCode_sendAborted_keepsRecipientSlot", async () => {
  // Coupé en route, le message a pu partir : la place reste prise, et un même
  // compte ne reçoit pas plus de SEND_CODE_PER_ACCOUNT codes par quart d'heure.
  const body = { discordId: "123456789012345678", code: "7K3QX9MD" };
  state.abortedDms.add(body.discordId);
  for (let i = 0; i < SEND_CODE_PER_ACCOUNT; i++) {
    const res = await call("/internal/auth/send-code", { body });
    assert.equal(res.status, 502);
  }
  state.abortedDms.delete(body.discordId);
  const res = await call("/internal/auth/send-code", { body });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "TOO_MANY_CODE_REQUESTS" });
});

test("sendCode_sendAbortedWithoutDiscordCode_returns502Uncertain", async () => {
  // Message lancé, perdu sans refus net de Discord : il a pu arriver, le site
  // doit garder le défi.
  state.abortedDms.add("123456789012345678");

  const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "7K3QX9MD" } });

  assert.equal(res.status, 502);
  assert.deepEqual(res.body, { error: "DISCORD_DM_UNCERTAIN" });
});

test("sendCode_fetchFailsBeforeSend_refundsSlot", async () => {
  // Échec avant l'envoi (utilisateur introuvable) : rien n'est parti, la place est rendue.
  const body = { discordId: "123456789012345678", code: "7K3QX9MD" };
  state.unknownUsers.add(body.discordId);
  for (let i = 0; i < SEND_CODE_PER_ACCOUNT; i++) { await call("/internal/auth/send-code", { body }); }
  state.unknownUsers.delete(body.discordId);
  const res = await call("/internal/auth/send-code", { body });
  assert.equal(res.status, 200);
});

test("/internal/auth/send-code : MP fermés, 500 DISCORD_DM_FAILED", async () => {
  state.closedDms.add("123456789012345678");
  const res = await call("/internal/auth/send-code", { body: { discordId: "123456789012345678", code: "111111" } });
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: "DISCORD_DM_FAILED" });
  assert.ok(state.logs.some((l) => l.includes("Failed to send auth code")));
  assert.ok(state.logs.every((l) => !l.includes("111111")), "le code ne part pas au journal");
  assert.ok(state.logs.every((l) => !l.includes("123456789012345678")), "ni l'identifiant Discord du joueur");
});

// --- Journal et fréquentation -----------------------------------------------

test("/internal/log : message vide 400 MISSING_MESSAGE, sinon relayé préfixé", async () => {
  let res = await call("/internal/log", { body: { message: "  " } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "MISSING_MESSAGE" });

  res = await call("/internal/log", { body: { message: " sauvegarde faite " } });
  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logs, ["[AppBlueGenji] sauvegarde faite"]);
});

test("internalLog_kindLog_sentSilent", async () => {
  const res = await call("/internal/log", { body: { message: "action staff", kind: "log" } });

  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logs, ["[AppBlueGenji] action staff"]);
  assert.deepEqual(state.logFlags, [MessageFlags.SuppressNotifications]);
});

test("internalLog_kindAlert_notifies", async () => {
  const res = await call("/internal/log", { body: { message: "signalement", kind: "alert" } });

  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logFlags, [null]);
});

test("internalLog_kindAbsent_notifiesAsAlert", async () => {
  const res = await call("/internal/log", { body: { message: "ancien site" } });

  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logFlags, [null]);
  assert.deepEqual(state.logMentions, [{ parse: [] }]);
});

test("internalLog_unknownKindString_notifiesAsAlert", async () => {
  const res = await call("/internal/log", { body: { message: "x", kind: "LOG" } });

  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logs, ["[AppBlueGenji] x"]);
  assert.deepEqual(state.logFlags, [null]);
});

test("internalLog_nonStringKind_notifiesAsAlert", async () => {
  const res = await call("/internal/log", { body: { message: "x", kind: 1 } });

  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logFlags, [null]);
});

test("internalLog_nullKind_notifiesAsAlert", async () => {
  const res = await call("/internal/log", { body: { message: "x", kind: null } });

  assert.deepEqual(res.body, { success: true });
  assert.deepEqual(state.logFlags, [null]);
});

test("notifyReferees_deliveryFails_failureLogNotifies", async (t) => {
  t.mock.method(console, "log", () => {});
  state.cacheThrows = true;
  try {
    const res = await call("/internal/notify/referees", { body: { message: "x", context: "test" } });

    assert.equal(res.status, 500);
    assert.ok(state.logs.some((line) => line.startsWith("notify/referees error")));
    assert.ok(state.logFlags.length > 0);
    assert.ok(state.logFlags.every((flags) => flags === null));
  } finally {
    state.cacheThrows = false;
  }
});

test("notifyReferees_failsWithAnotherContextEachCall_discordAndPm2EachWrittenOnce", async (t) => {
  // Une étiquette `context` différente à chaque appel ne fait repartir ni l'alerte ni la
  // ligne pm2 : la première part avec son étiquette, les suivantes sont comptées.
  resetInternalErrorReports();
  const errors: string[] = [];
  t.mock.method(console, "error", (line: unknown) => { errors.push(String(line)); });
  t.mock.method(console, "log", () => {});
  state.cacheThrows = true;
  try {
    for (const context of ["match-1", "match-2", "match-3"]) {
      const res = await call("/internal/notify/referees", { body: { message: "x", context } });
      assert.equal(res.status, 500);
    }

    assert.equal(state.logs.filter((line) => line.startsWith("notify/referees error")).length, 1, JSON.stringify(state.logs));
    const pm2Lines = errors.filter((line) => line.includes("notify/referees error"));
    assert.equal(pm2Lines.length, 1, JSON.stringify(errors));
    assert.ok(pm2Lines[0].includes("notify/referees error (match-1)"), pm2Lines[0]);
  } finally {
    state.cacheThrows = false;
    resetInternalErrorReports();
  }
});

test("notifyReferees_contextWithMarkdownOrMention_sanitizedInLog", async (t) => {
  resetInternalErrorReports();
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  state.cacheThrows = true;
  try {
    await call("/internal/notify/referees", { body: { message: "x", context: `<@123>**${"y".repeat(500)}` } });

    const line = state.logs.find((entry) => entry.startsWith("notify/referees error")) ?? "";
    assert.ok(!line.includes("<@") && !line.includes("**"), line);
    assert.ok(line.length < 400, `${line.length} caractères`);
  } finally {
    state.cacheThrows = false;
    resetInternalErrorReports();
  }
});

test("internalErrorThrottleKey_routeLineOrHandlerLine_dropsTheFinalStatus", () => {
  assert.equal(internalErrorThrottleKey("/internal/stats error: DiscordAPIError, code 0, statut 503"), "/internal/stats error: DiscordAPIError, code 0");
  assert.equal(internalErrorThrottleKey("[internalApi] INTERNAL_ERROR (DiscordAPIError, code 0, statut 429)"), "[internalApi] INTERNAL_ERROR (DiscordAPIError, code 0)");
  assert.equal(internalErrorThrottleKey("/internal/stats error: Error, code inconnu"), "/internal/stats error: Error, code inconnu");
});

test("shouldReportInternalError_routeLineOtherHttpStatus_returnsFalse", () => {
  resetInternalErrorReports();
  shouldReportInternalError("/internal/stats error: DiscordAPIError, code 0, statut 429", 1_000);

  assert.equal(shouldReportInternalError("/internal/stats error: DiscordAPIError, code 0, statut 503", 1_001), false);
  resetInternalErrorReports();
});

test("/internal/site-visits : corps inexploitable, 400 INVALID_SITE_VISIT_STATS", async () => {
  for (const body of [[], { autre: 1 }]) {
    const res = await call("/internal/site-visits", { body });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "INVALID_SITE_VISIT_STATS" });
  }
});

test("/internal/site-visits : instantané enregistré pour /stats-site", async () => {
  const res = await call("/internal/site-visits", { body: { totalVisits: 120, uniqueVisitors: 40, visitsLast7Days: 12 } });
  assert.deepEqual(res.body, { success: true });
  const stored = await readSiteVisitStats();
  assert.equal(stored?.totalVisits, 120);
  assert.equal(stored?.uniqueVisitors, 40);
  assert.equal(stored?.visitsLast7Days, 12);
  assert.equal(stored?.visitsLast24h, 0, "champ absent : 0");
});

// --- Notifications ----------------------------------------------------------

test("/internal/notify/dm : corps invalide, 400 INVALID_NOTIFICATION_PAYLOAD", async () => {
  for (const body of [{ message: "x" }, { message: "", recipients: [{ discordId: "123456789012345678" }] }, { message: "x", recipients: [{}] }]) {
    const res = await call("/internal/notify/dm", { body });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "INVALID_NOTIFICATION_PAYLOAD" });
  }
});

test("/internal/notify/dm : bilan envoyé / introuvable / injoignable et résumé au journal", async () => {
  state.homeMembers.set("555555555555555555", member("555555555555555555", "joueur"));
  state.homeMembers.set("666666666666666666", member("666666666666666666", "ferme"));
  state.closedDms.add("666666666666666666");
  const res = await call("/internal/notify/dm", {
    body: {
      message: "Votre match commence",
      context: "rappel",
      recipients: [
        { discordId: "555555555555555555", label: "A" },
        { handle: "ferme", label: "B" },
        { discordId: "777777777777777777", label: "C" },
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { sent: 1, unresolved: ["C"], failed: ["B"] });
  assert.deepEqual(state.dms, ["555555555555555555: Votre match commence"]);
  assert.deepEqual(state.logs, ["[AppBlueGenji] rappel: 1 envoye(s), 1 introuvable(s), 1 injoignable(s)."]);
});

test("/internal/notify/dm : tout envoyé, aucun journal", async () => {
  state.homeMembers.set("555555555555555555", member("555555555555555555", "joueur"));
  const res = await call("/internal/notify/dm", { body: { message: "ok", recipients: [{ discordId: "555555555555555555" }] } });
  assert.deepEqual(res.body, { sent: 1, unresolved: [], failed: [] });
  assert.deepEqual(state.logs, []);
});

test("notifyDm_recipientBudgetExhausted_returns429AndSendsNothing", async () => {
  state.homeMembers.set("555555555555555555", member("555555555555555555", "joueur"));
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW);
  const res = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "555555555555555555" }] } });
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "RATE_LIMITED" });
  assert.deepEqual(state.dms, []);
});

test("/internal/notify/dm : aucun serveur maison joignable, 503 HOME_GUILD_UNAVAILABLE", async (t) => {
  t.after(() => { process.env.GUILD_ID = HOME.id; });
  process.env.GUILD_ID = "999999999999999999";
  const res = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "555555555555555555" }] } });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "HOME_GUILD_UNAVAILABLE" });
});

test("notifyDm_homeGuildUnavailable_refundsRecipientBudget", async (t) => {
  t.after(() => { process.env.GUILD_ID = HOME.id; });
  // Un seul lot de place restante : l'échec sans envoi doit la rendre.
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW - 1);
  process.env.GUILD_ID = "999999999999999999";
  const failed = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "555555555555555555" }] } });
  assert.equal(failed.status, 503);
  process.env.GUILD_ID = HOME.id;
  state.homeMembers.set("555555555555555555", member("555555555555555555", "joueur"));
  const retried = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "555555555555555555" }] } });
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.body, { sent: 1, unresolved: [], failed: [] });
});

test("notifyDm_recipientBudgetExhausted_retryAfterIsTimeUntilPlacesFree", async () => {
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW);
  const res = await call("/internal/notify/dm", { body: { message: "x", recipients: [{ discordId: "555555555555555555" }] } });
  assert.equal(res.status, 429);
  const retryAfter = Number(res.headers.get("retry-after"));
  assert.ok(retryAfter >= 1 && retryAfter <= DM_RECIPIENTS_WINDOW_MS / 1000, String(retryAfter));
});

test("/internal/notify/referees : corps invalide 400, sinon journal préfixé et bilan", async () => {
  await clearActivity();
  let res = await call("/internal/notify/referees", { body: { context: "x" } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_NOTIFICATION_PAYLOAD" });

  await sql("INSERT INTO RefereeRole (id_guild, id_role) VALUES (?, 'role-perdu')", [ALPHA.id]);
  res = await call("/internal/notify/referees", { body: { message: "Litige match 4" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { sent: 0, unresolved: ["alpha: rôle role-perdu introuvable"], failed: [] });
  assert.deepEqual(state.logs, ["[AppBlueGenji] Litige match 4"]);
});

test("notifyReferees_dmMessage_sentPrivatelyLogStaysFrench", async () => {
  await sql("DELETE FROM RefereeRole");
  await sql("INSERT INTO RefereeRole (id_guild, id_role) VALUES (?, 'role-arbitre')", [ALPHA.id]);
  const referee = member("777777777777777777", "arbitre");
  const alpha = ALPHA as unknown as { roles: unknown; members: Record<string, unknown> };
  const savedRoles = alpha.roles;
  // Cache complet (taille ≥ memberCount) : les membres du rôle sont lus tels quels.
  alpha.members.cache = { size: 1000 };
  alpha.roles = { fetch: async () => ({ id: "role-arbitre", members: new Map([[referee.id, referee]]) }) };
  try {
    const res = await call("/internal/notify/referees", {
      body: { message: "Litige match 4", dmMessage: "Litige match 4\n\n**— English —**\nDispute on match 4" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(state.dms, ["777777777777777777: [AppBlueGenji] Litige match 4\n\n**— English —**\nDispute on match 4"]);
    assert.ok(state.logs.includes("[AppBlueGenji] Litige match 4"));
    assert.ok(state.logs.every((l) => !l.includes("English")), "le salon de logs reste en français");
  } finally {
    alpha.roles = savedRoles;
    delete alpha.members.cache;
    await sql("DELETE FROM RefereeRole");
  }
});

test("/internal/notify/leadership : propriétaire et président prévenus, échec par identifiant", async () => {
  let res = await call("/internal/notify/leadership", { body: { message: "" } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_NOTIFICATION_PAYLOAD" });

  state.closedDms.add(PRESIDENT);
  res = await call("/internal/notify/leadership", { body: { message: "Contestation reçue" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { sent: 1, unresolved: [], failed: [PRESIDENT] });
  assert.deepEqual(state.dms, [`${OWNER}: [AppBlueGenji] Contestation reçue`]);
  assert.deepEqual(state.logs, ["[AppBlueGenji] Contestation reçue"]);
});

test("/internal/notify/leadership : `dmMessage` en privé, le journal reste en français", async () => {
  const res = await call("/internal/notify/leadership", {
    body: { message: "Contestation reçue", dmMessage: "Contestation reçue\n\n**— English —**\nContest received" },
  });
  assert.equal(res.status, 200);
  assert.ok(state.dms.includes(`${OWNER}: [AppBlueGenji] Contestation reçue\n\n**— English —**\nContest received`));
  assert.ok(state.logs.includes("[AppBlueGenji] Contestation reçue"));
  assert.ok(state.logs.every((l) => !l.includes("English")), "le salon de logs reste en français");
});

test("/internal/announce/live : corps ou lien invalide 400, sinon publié avec @everyone", async () => {
  let res = await call("/internal/announce/live", { body: { message: "Alpha contre Beta" } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "INVALID_LIVE_ANNOUNCEMENT" });

  res = await call("/internal/announce/live", { body: { message: "Alpha contre Beta", streamUrl: "https://evil.example/x" } });
  assert.equal(res.status, 400);
  assert.equal(state.logs.length, 0);

  res = await call("/internal/announce/live", {
    body: { message: "Alpha contre Beta", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-1" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { posted: true, mentionEveryone: true, embedLinks: true, messageId: "log", edited: false });
  assert.deepEqual(state.logs, [
    {
      content: "@everyone Alpha contre Beta\nhttps://twitch.tv/bluegenji",
      allowedMentions: { parse: ["everyone"], roles: [] },
      nonce: liveAnnouncementNonce({
        message: "Alpha contre Beta",
        streamUrl: "https://twitch.tv/bluegenji",
        context: "live-announce match-1",
      }),
      enforceNonce: true,
    },
  ] as unknown as string[]);
});

test("/internal/announce/live : envoi refusé → 503, puis un seul signalement au staff, avec texte et lien", async () => {
  state.liveSendError = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  const body = { message: "Alpha contre Beta — Coupe", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-2" };

  let res = await call("/internal/announce/live", { body });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: "LIVE_CHANNEL_UNAVAILABLE", reason: "send-denied" });
  // Le signalement part après la réponse : on lui laisse le temps d'arriver.
  for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 1);
  assert.equal(
    state.logs[0],
    "[AppBlueGenji] Annonce de live non publiée (live-announce match-2) : Discord a refusé l'envoi faute de " +
    "permission (Error, code 50013) — vérifier les permissions du bot dans #live. Le site la réessaie seul " +
    "pendant les deux heures qui suivent le début du direct : ne pas la reposter à la main avant. Signalé au " +
    "plus une fois par heure, d'autres annonces peuvent échouer pour la même raison. Annonce concernée :" +
    "\n> Alpha contre Beta — Coupe\n<https://twitch.tv/bluegenji>",
  );

  // Le site réessaie dix secondes plus tard : pas de second signalement.
  res = await call("/internal/announce/live", { body });
  assert.equal(res.status, 503);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state.logs.length, 1);
});

test("/internal/announce/live : logMessage cité au staff, message publié dans #live", async () => {
  // Succès : #live reçoit message, aucun signalement ne cite logMessage ni message.
  let res = await call("/internal/announce/live", {
    body: { message: "Pseudo42 contre Beta", logMessage: "un joueur contre Beta", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-7" },
  });
  assert.equal(res.status, 200);
  assert.equal(state.logs.length, 1);
  assert.equal((state.logs[0] as unknown as { content: string }).content, "@everyone Pseudo42 contre Beta\nhttps://twitch.tv/bluegenji");
  state.logs.length = 0;

  // Échec : le signalement cite logMessage, jamais le pseudo.
  state.liveSendError = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  res = await call("/internal/announce/live", {
    body: { message: "Pseudo42 contre Beta", logMessage: "un joueur contre Beta", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-8" },
  });
  assert.equal(res.status, 503);
  for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 1);
  assert.ok(state.logs[0].endsWith("\n> un joueur contre Beta\n<https://twitch.tv/bluegenji>"), state.logs[0]);
  assert.doesNotMatch(state.logs[0], /Pseudo42/);
});

test("/internal/announce/live : logMessage invalide → 400, rien de publié", async () => {
  for (const logMessage of ["", 42]) {
    const res = await call("/internal/announce/live", {
      body: { message: "Pseudo42 contre Beta", logMessage, streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-9" },
    });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "INVALID_LIVE_ANNOUNCEMENT" });
  }
  assert.equal(state.logs.length, 0);
});

test("/internal/announce/live : un signalement refusé par le canal de logs n'étrangle pas le suivant", async () => {
  state.liveSendError = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  state.logSendFailures = 1;
  const body = { message: "Alpha contre Beta — Coupe", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-4" };
  const original = console.error;
  console.error = () => undefined;
  try {
    let res = await call("/internal/announce/live", { body });
    assert.equal(res.status, 503);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(state.logs.length, 0, "premier signalement perdu");
    // Nouvel essai du site : la cause est signalée, au lieu d'une heure de silence.
    res = await call("/internal/announce/live", { body });
    assert.equal(res.status, 503);
    for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(state.logs.length, 1);
  } finally {
    console.error = original;
  }
});

test("/internal/announce/live : un texte d'erreur démesuré ne fait pas déborder le signalement", async () => {
  state.liveSendError = Object.assign(new Error("x".repeat(5000)), { code: 0 });
  const body = { message: "Alpha contre Beta — Coupe", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-3" };
  const res = await call("/internal/announce/live", { body });
  assert.equal(res.status, 503);
  for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 1);
  assert.ok(state.logs[0].length <= 1900);
  assert.ok(state.logs[0].endsWith("<https://twitch.tv/bluegenji>"));
});

test("/internal/announce/live : le signalement d'une longue annonce groupée tient dans un message Discord", async () => {
  state.liveSendError = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  const lines = Array.from({ length: 40 }, (_, i) => `• ${"A".repeat(30)}${i} contre ${"B".repeat(30)}${i}`);
  const body = {
    message: ["🔴 En direct — Coupe :", ...lines].join("\n"),
    streamUrl: "https://twitch.tv/" + "c".repeat(230),
    context: "live-announce match-" + Array.from({ length: 30 }, (_, i) => 10_000 + i).join(","),
  };
  const res = await call("/internal/announce/live", { body });
  assert.equal(res.status, 503);
  for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 1);
  assert.ok(state.logs[0].length <= 1900);
  assert.ok(state.logs[0].includes(body.context), "toute la liste des matchs, sans coupe");
  assert.ok(state.logs[0].endsWith(`<${body.streamUrl}>`), "le lien reste entier");
  // La citation reste un bloc cité, coupée à l'intérieur : chaque ligne commence par « > ».
  const quote = state.logs[0].split("Annonce concernée :\n")[1].split("\n<")[0];
  assert.ok(quote.split("\n").every((line) => line.startsWith("> ")));
  assert.ok(quote.endsWith("…"));
});

test("/internal/announce/live : envoi incertain — « non confirmée », vérifier #live, pas de nouvel essai promis", async () => {
  state.liveSendError = Object.assign(new Error("Service Unavailable"), { code: 0 });
  const body = { message: "Alpha contre Beta — Coupe", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-5" };
  const res = await call("/internal/announce/live", { body });
  assert.equal(res.status, 503);
  for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 1);
  assert.ok(state.logs[0].startsWith("[AppBlueGenji] Annonce de live non confirmée (live-announce match-5)"));
  assert.ok(state.logs[0].includes("l'annonce a pu partir malgré tout (vérifier #live)"));
  assert.ok(!state.logs[0].includes("à la main seulement"), "aucune consigne de la poster à la main");
  assert.ok(state.logs[0].includes("Le site ne la réessaie pas"));
  assert.ok(!state.logs[0].includes("Le site la réessaie seul"));
  assert.ok(!state.logs[0].includes("une fois par heure"));
  assert.ok(state.logs[0].endsWith("> Alpha contre Beta — Coupe\n<https://twitch.tv/bluegenji>"));
});

test("/internal/announce/live : un refus d'AutoMod n'est pas promis au nouvel essai, et chaque annonce est signalée", async () => {
  state.liveSendError = Object.assign(new Error("Message blocked by AutoMod"), { code: 200000 });
  for (const context of ["live-announce match-8", "live-announce match-9"]) {
    const res = await call("/internal/announce/live", { body: { message: "Alpha contre Beta", streamUrl: "https://twitch.tv/bg", context } });
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: "LIVE_CHANNEL_UNAVAILABLE", reason: "automod" });
  }
  for (let i = 0; i < 50 && state.logs.length < 2; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 2);
  assert.ok(state.logs.every((log) => log.includes("Le site ne la réessaie pas : AutoMod bloquerait de nouveau le même message.")));
});

test("/internal/announce/live : chaque envoi incertain est signalé, même dans l'heure", async () => {
  state.liveSendError = Object.assign(new Error("Service Unavailable"), { code: 0 });
  const first = { message: "Alpha contre Beta — Coupe A", streamUrl: "https://twitch.tv/a", context: "live-announce match-12" };
  const second = { message: "Gamma contre Delta — Coupe B", streamUrl: "https://twitch.tv/b", context: "live-announce match-31" };
  for (const body of [first, second]) {
    const res = await call("/internal/announce/live", { body });
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: "LIVE_CHANNEL_UNAVAILABLE", reason: "discord-down" });
  }
  for (let i = 0; i < 50 && state.logs.length < 2; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 2);
  assert.ok(state.logs[0].includes("match-12") && state.logs[1].includes("match-31"));
});

test("/internal/announce/live : aucun signalement ne mentionne tout le canal de logs", async () => {
  // Le bot peut mentionner tout le serveur dans #live, donc peut-être aussi
  // dans le canal de logs : « @everyone » n'y part jamais tel quel.
  const res = await call("/internal/announce/live", {
    body: { message: "Alpha contre Beta", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-1" },
  });
  assert.equal(res.status, 200);
  state.liveSendError = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  await call("/internal/announce/live", {
    body: { message: "Alpha contre Beta", streamUrl: "https://twitch.tv/bluegenji", context: "live-announce match-2" },
  });
  for (let i = 0; i < 50 && state.logs.filter((l) => typeof l === "string").length === 0; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const reports = state.logs.filter((l): l is string => typeof l === "string");
  assert.ok(reports.length > 0);
  assert.ok(reports.every((log) => !/@(everyone|here)/.test(log)));
  // Ni rôle ni personne : le signalement part sans aucune mention autorisée.
  assert.ok(state.logMentions.length > 0);
  assert.ok(state.logMentions.every((mentions) => mentions !== null && mentions.parse.length === 0));
});

test("/internal/announce/live : le lien cité au staff reste celui de #live, même avec « @here » dans la chaîne", async () => {
  state.liveSendError = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  const streamUrl = "https://www.youtube.com/@HereForGaming/live";
  const res = await call("/internal/announce/live", {
    body: { message: "Alpha contre Beta @everyone", streamUrl, context: "live-announce match-3" },
  });
  assert.equal(res.status, 503);
  for (let i = 0; i < 50 && state.logs.length === 0; i++) { await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(state.logs.length, 1);
  const report = String(state.logs[0]);
  // Le lien, validé, garde son « @ » : sinon il mènerait à une autre chaîne.
  assert.ok(report.endsWith(`\n<${streamUrl}>`), report);
  // Le texte, lui, reste neutralisé ; aucune mention n'est autorisée.
  assert.ok(!/@(everyone|here)/i.test(report.slice(0, -streamUrl.length - 3)), report);
  assert.ok(state.logMentions.every((mentions) => mentions !== null && mentions.parse.length === 0));
});

// --- Flux SSE ---------------------------------------------------------------

/** Lit le flux jusqu'à ce que `until` soit vrai sur le texte reçu. */
async function readStream(reader: ReadableStreamDefaultReader<Uint8Array>, until: (text: string) => boolean): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  while (!until(text)) {
    const { value, done } = await reader.read();
    if (done) { break; }
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

test("/internal/feed/stream : en-têtes SSE, arriéré puis événement en direct", { timeout: 5000 }, async () => {
  await recordEvent(null, "relay", "arriere-1");
  const controller = new AbortController();
  const response = await fetch(baseUrl + "/internal/feed/stream", { headers: { "x-internal-token": TOKEN }, signal: controller.signal });
  try {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    const reader = response.body!.getReader();
    const backlog = await readStream(reader, (t) => t.includes("arriere-1"));
    assert.match(backlog, /id: \d+\nevent: feed\ndata: \{.*"summary":"arriere-1".*\}\n\n/);

    await recordEvent(null, "scrim", "en-direct-1");
    const live = await readStream(reader, (t) => t.includes("en-direct-1"));
    assert.match(live, /event: feed\ndata: \{.*"type":"scrim".*\}/);
  } finally {
    controller.abort();
  }
});

test("/internal/feed/stream : Last-Event-ID ne rejoue que la suite", { timeout: 5000 }, async () => {
  await recordEvent(null, "warn", "avant-reprise");
  const bdd = await getBddInstance();
  const [{ id }] = await bdd.raw<{ id: number }>("SELECT MAX(id) AS id FROM FeedEvent");
  await recordEvent(null, "warn", "apres-reprise");
  const controller = new AbortController();
  const response = await fetch(baseUrl + "/internal/feed/stream", {
    headers: { "x-internal-token": TOKEN, "last-event-id": String(id) },
    signal: controller.signal,
  });
  try {
    const text = await readStream(response.body!.getReader(), (t) => t.includes("apres-reprise"));
    assert.ok(!text.includes("avant-reprise"));
  } finally {
    controller.abort();
  }
});

test("feedStream_atMaxStreams_returns429", async () => {
  for (let i = 0; i < MAX_FEED_STREAMS; i++) { acquireFeedStream(); }
  const res = await call("/internal/feed/stream");
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, { error: "RATE_LIMITED" });
});

test("/internal/feed/stream : sans jeton, 401 avant toute ouverture de flux", async () => {
  const res = await call("/internal/feed/stream", { token: null });
  assert.equal(res.status, 401);
});

// --- Erreurs du serveur HTTP -----------------------------------------------

test("erreur de socket ordinaire : journalisée, le bot continue", async (t) => {
  t.mock.method(console, "error", () => {});
  server.emit("error", Object.assign(new Error("connexion coupee"), { code: "ECONNRESET" }));
  for (let i = 0; i < 50 && !state.logs.some((l) => l.includes("connexion coupee")); i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(state.logs.some((l) => l.startsWith("Internal API : ") && l.includes("connexion coupee")));
  assert.deepEqual(state.logFlags, [null], "une alerte : notifie");
});

test("port déjà pris : sortie du process pour relance par pm2", async (t) => {
  t.mock.method(console, "error", () => {});
  const exits: Array<number | string | null | undefined> = [];
  t.mock.method(process, "exit", ((code?: number) => { exits.push(code); }) as typeof process.exit);
  const previousPort = process.env.INTERNAL_API_PORT;
  process.env.INTERNAL_API_PORT = String((server.address() as AddressInfo).port);
  try {
    const second = startInternalApi(fakeClient);
    await once(second, "error").catch(() => {});
    assert.deepEqual(exits, [1]);
  } finally {
    process.env.INTERNAL_API_PORT = previousPort;
  }
});

// --- Base indisponible : codes 500 stables ----------------------------------
// En dernier : la base est remplacée par un chemin qu'SQLite ne peut ouvrir.

test("base injoignable : chaque route répond son code d'erreur stable", async (t) => {
  t.mock.method(console, "log", () => {});
  await resetBddInstance();
  process.env.BDD_PATH = TMP_DIR; // un dossier : l'ouverture échoue à chaque essai

  const expectations: Array<[string, CallOptions, number, string]> = [
    ["/internal/stats", {}, 500, "INTERNAL_STATS_ERROR"],
    ["/internal/kpis", {}, 500, "INTERNAL_KPIS_ERROR"],
    ["/internal/servers", {}, 500, "INTERNAL_SERVERS_ERROR"],
    ["/internal/activity", {}, 500, "INTERNAL_ACTIVITY_ERROR"],
    [`/internal/servers/${ALPHA.id}/modules`, {}, 500, "INTERNAL_MODULES_ERROR"],
    [`/internal/servers/${ALPHA.id}/modules/scrims`, { method: "PUT", body: { enabled: true } }, 500, "INTERNAL_MODULE_TOGGLE_ERROR"],
    ["/internal/site-visits", { body: { totalVisits: 1 } }, 500, "SITE_VISIT_STATS_SAVE_FAILED"],
    ["/internal/notify/referees", { body: { message: "x" } }, 500, "NOTIFICATION_DELIVERY_FAILED"],
  ];
  for (const [route, options, status, code] of expectations) {
    const res = await call(route, options);
    assert.equal(res.status, status, route);
    assert.deepEqual(res.body, { error: code }, route);
  }

  const health = await call("/internal/health");
  assert.equal(health.status, 503);
  assert.equal((health.body.checks as Record<string, unknown>).database, "error");
  // Le contrôle du site avant un code de connexion ne lit pas la base : il reste vert.
  const discordOnly = await call("/internal/health?scope=discord");
  assert.equal(discordOnly.status, 200);
  assert.equal((discordOnly.body.checks as Record<string, unknown>).database, undefined);

  // Le flux a déjà envoyé ses en-têtes : il se ferme au lieu de répondre 500.
  const stream = await fetch(baseUrl + "/internal/feed/stream", { headers: { "x-internal-token": TOKEN } });
  assert.equal(stream.status, 200);
  assert.equal(await stream.text(), "");
  assert.ok(state.logs.some((l) => l.startsWith("/internal/feed/stream error:")));

  // Aucun message d'exception (chemin, SQL) ne part à l'appelant.
  assert.ok(state.logs.some((l) => l.startsWith("/internal/stats error:")));
});

test("shouldReportInternalError_sameLineWithinCooldown_returnsFalse", () => {
  resetInternalErrorReports();
  const line = "[internalApi] INTERNAL_ERROR (Error)";

  assert.equal(shouldReportInternalError(line, 1_000), true);
  assert.equal(shouldReportInternalError(line, 1_000 + 10 * 60 * 1000 - 1), false);
});

test("shouldReportInternalError_afterCooldown_returnsTrue", () => {
  resetInternalErrorReports();
  const line = "[internalApi] INTERNAL_ERROR (Error)";
  shouldReportInternalError(line, 1_000);

  assert.equal(shouldReportInternalError(line, 1_000 + 10 * 60 * 1000), true);
});

test("shouldReportInternalError_otherLine_returnsTrue", () => {
  resetInternalErrorReports();
  shouldReportInternalError("[internalApi] INTERNAL_ERROR (Error)", 1_000);

  assert.equal(shouldReportInternalError("[internalApi] INTERNAL_ERROR (TypeError)", 1_001), true);
});

test("startInternalApi_everyRoute_wrappedInAsyncRoute", () => {
  // Express 4 laisse un rejet sans réponse : chaque route passe par `asyncRoute` dans
  // le code, sans compter sur l'enveloppe posée d'office au démarrage.
  // `startupUnwrappedRoutes` est la liste relevée **avant** l'enveloppe d'office : relire la
  // pile après le démarrage ne prouverait rien, tout y est déjà enveloppé.
  assert.deepEqual(startupUnwrappedRoutes, []);
  assert.deepEqual(startupErrors, []);
});

test("shouldReportInternalError_sameFailureOtherHttpStatus_returnsFalse", () => {
  resetInternalErrorReports();
  shouldReportInternalError("[internalApi] INTERNAL_ERROR (DiscordAPIError, code 0, statut 429)", 1_000);

  assert.equal(shouldReportInternalError("[internalApi] INTERNAL_ERROR (DiscordAPIError, code 0, statut 503)", 1_001), false);
});

test("shouldReportInternalError_otherCodeSameStatus_returnsTrue", () => {
  resetInternalErrorReports();
  shouldReportInternalError("[internalApi] INTERNAL_ERROR (DiscordAPIError, code 0, statut 500)", 1_000);

  assert.equal(shouldReportInternalError("[internalApi] INTERNAL_ERROR (DiscordAPIError, code 50013, statut 500)", 1_001), true);
});

test("POST /internal/sancturai/notify : DM au propriétaire, jeton exigé, corps validé", async () => {
  const body = { kind: "log", text: "boot @everyone" };
  assert.equal((await call("/internal/sancturai/notify", { body, token: null })).status, 401);
  assert.equal((await call("/internal/sancturai/notify", { body, token: "faux" })).status, 401);
  assert.equal((await call("/internal/sancturai/notify", { body: { kind: "evil", text: "x" } })).status, 400);
  assert.equal((await call("/internal/sancturai/notify", { body: { kind: "agent_message", text: "x", short_id: "nope" } })).status, 400);
  assert.deepEqual(state.dms, []);

  const ok = await call("/internal/sancturai/notify", { body });
  assert.equal(ok.status, 200);
  assert.deepEqual(state.dms, [`${OWNER}: [SancturAI] journal :\n> boot \\@everyone`]);

  state.closedDms.add(OWNER);
  assert.equal((await call("/internal/sancturai/notify", { body })).status, 502);
});

test("sancturaiNotify_tokenWithTrailingNewline_acceptsTrimmedHeader", async () => {
  process.env.INTERNAL_API_TOKEN = `${TOKEN}\n`;
  const res = await call("/internal/sancturai/notify", { body: { kind: "log", text: "boot" } });
  assert.equal(res.status, 200);
});

test("POST /internal/sancturai/notify refuse sans INTERNAL_API_TOKEN, même en boucle locale", async () => {
  delete process.env.INTERNAL_API_TOKEN;
  // Option de développement ouverte : c'est la garde de la route qui refuse.
  allowNoTokenForDev();
  const res = await call("/internal/sancturai/notify", { body: { kind: "log", text: "x" }, token: null });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, "INTERNAL_API_TOKEN_NOT_CONFIGURED");
  assert.deepEqual(state.dms, []);
});
