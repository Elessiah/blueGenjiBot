import test from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { createBulkWindowBudget } from "../../internalApi/authQuotas.js";
import {
  CACHED_ROUTES,
  CACHED_ROUTE_REQUESTS_PER_MINUTE,
  DEFAULT_ROUTE_REQUESTS_PER_MINUTE,
  DM_RECIPIENTS_PER_WINDOW,
  DM_RECIPIENTS_WINDOW_MS,
  INTERNAL_REQUESTS_PER_MINUTE,
  MAX_FEED_STREAMS,
  OTHER_ROUTES_KEY,
  ROUTE_WINDOW_MS,
  FAILED_AUTH_PER_MINUTE,
  OTHER_ROUTES_REQUESTS_PER_MINUTE,
  STAFF_ALERT_DMS_PER_WINDOW,
  acquireFeedStream,
  chargeStaffAlertDms,
  checkStaffAlertDms,
  clearRegisteredRouteKeys,
  limitInternalRoutes,
  registerRouteKeys,
  takeFailedAuthSlot,
  openFeedStreamCount,
  resetRouteQuotas,
  routeLimitFor,
  routeQuotaKey,
  routedPath,
  takeDmRecipients,
  takeRouteSlot,
} from "../../internalApi/routeQuotas.js";

/** Quotas propres du bot sur toutes les routes `/internal/*`. */

const T0 = 5_000_000;
const STATS = "GET /internal/stats";
const DM = "POST /internal/notify/dm";

/** Consomme `count` requêtes de `key` à l'instant `now`. */
function useRoute(key: string, count: number, now: number): void {
  for (let i = 0; i < count; i++) { takeRouteSlot(key, now); }
}

test.beforeEach(() => {
  resetRouteQuotas();
  clearRegisteredRouteKeys();
});

test("routeQuotaKey_numericSegments_replacedByIdAndTrailingSlashDropped", () => {
  assert.equal(routeQuotaKey("post", "/internal/voice/channels/123456789012345678/release/"), "POST /internal/voice/channels/:id/release");
});

test("routeLimitFor_listedRoute_returnsOwnLimit", () => {
  assert.equal(routeLimitFor(DM), 120);
});

test("routeLimitFor_unlistedRoute_returnsDefault", () => {
  assert.equal(routeLimitFor(STATS), DEFAULT_ROUTE_REQUESTS_PER_MINUTE);
});

test("takeRouteSlot_lastPlaceOfRoute_allowed", () => {
  useRoute(STATS, DEFAULT_ROUTE_REQUESTS_PER_MINUTE - 1, T0);
  assert.deepEqual(takeRouteSlot(STATS, T0), { allowed: true });
});

test("takeRouteSlot_routeLimitReached_refusedWithRetryAfter", () => {
  useRoute(STATS, DEFAULT_ROUTE_REQUESTS_PER_MINUTE, T0);
  const verdict = takeRouteSlot(STATS, T0);
  assert.equal(verdict.allowed, false);
  assert.ok(!verdict.allowed && verdict.retryAfterMs > 0);
});

test("takeRouteSlot_routeLimitReached_otherRouteStillAllowed", () => {
  useRoute(DM, 120, T0);
  assert.equal(takeRouteSlot(DM, T0).allowed, false);
  assert.equal(takeRouteSlot(STATS, T0).allowed, true);
});

test("takeRouteSlot_globalLimitReached_refusedOnAnyRoute", () => {
  for (let i = 0; i < INTERNAL_REQUESTS_PER_MINUTE; i++) { takeRouteSlot(`GET /internal/route-${i % 10}`, T0); }
  assert.equal(takeRouteSlot("GET /internal/health", T0).allowed, false);
});

test("takeRouteSlot_routeRefused_globalSlotRefunded", () => {
  useRoute(DM, 120, T0);
  // Les refus de la route ne prennent rien au quota global.
  useRoute(DM, INTERNAL_REQUESTS_PER_MINUTE, T0);
  assert.equal(takeRouteSlot(STATS, T0).allowed, true);
});

test("takeRouteSlot_windowElapsed_allowedAgain", () => {
  useRoute(DM, 120, T0);
  assert.equal(takeRouteSlot(DM, T0 + ROUTE_WINDOW_MS).allowed, true);
});

test("takeDmRecipients_wholeBudget_allowed", () => {
  assert.equal(takeDmRecipients(DM_RECIPIENTS_PER_WINDOW, T0).allowed, true);
});

test("takeDmRecipients_overBudget_refusedWholeBatch", () => {
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW - 50, T0);
  assert.equal(takeDmRecipients(51, T0).allowed, false);
  assert.equal(takeDmRecipients(50, T0).allowed, true);
});

test("takeDmRecipients_windowElapsed_allowedAgain", () => {
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW, T0);
  assert.equal(takeDmRecipients(100, T0 + DM_RECIPIENTS_WINDOW_MS).allowed, true);
});

test("takeDmRecipients_overBudget_retryAfterIsTimeUntilOldestPlacesExpire", () => {
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW / 2, T0 - 5000);
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW / 2, T0);
  const verdict = takeDmRecipients(1, T0);
  assert.deepEqual(verdict, { allowed: false, retryAfterMs: DM_RECIPIENTS_WINDOW_MS - 5000 });
});

test("takeDmRecipients_refund_placesAvailableAgain", () => {
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW - 100, T0);
  const slot = takeDmRecipients(100, T0);
  assert.ok(slot.allowed);
  slot.refund();
  assert.equal(takeDmRecipients(100, T0).allowed, true);
});

test("takeDmRecipients_refundTwice_refundsOnce", () => {
  takeDmRecipients(DM_RECIPIENTS_PER_WINDOW - 100, T0);
  const slot = takeDmRecipients(100, T0);
  assert.ok(slot.allowed);
  slot.refund();
  slot.refund();
  assert.equal(takeDmRecipients(101, T0).allowed, false);
});

test("bulkBudgetRetryAfterMs_fits_zero", () => {
  const budget = createBulkWindowBudget(10, 1000);
  budget.take(5, T0);
  assert.equal(budget.retryAfterMs(5, T0), 0);
});

test("bulkBudgetRetryAfterMs_countOverCapacity_waitsForEmptyWindow", () => {
  const budget = createBulkWindowBudget(10, 1000);
  budget.take(1, T0 - 600);
  budget.take(1, T0 - 200);
  assert.equal(budget.retryAfterMs(20, T0), 800);
});

test("routeQuotaKey_mixedCasePath_lowercased", () => {
  assert.equal(routeQuotaKey("post", "/internal/Announce/LIVE"), "POST /internal/announce/live");
});

test("routeQuotaKey_headMethod_countedAsGet", () => {
  assert.equal(routeQuotaKey("HEAD", "/internal/stats"), "GET /internal/stats");
});

test("limitInternalRoutes_cachedRoute_skipsQuotas", () => {
  useRoute(STATS, DEFAULT_ROUTE_REQUESTS_PER_MINUTE, Date.now());
  let nextCalls = 0;
  const req = { method: "GET", baseUrl: "/internal", path: "/stats" } as Request;
  const res = { setHeader: () => res, status: () => res, json: () => res } as unknown as Response;
  limitInternalRoutes(req, res, () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);
  assert.ok(CACHED_ROUTES.has(STATS));
});

/** Réponse factice qui retient le statut posé. */
function fakeResponse(): { res: Response; status: () => number } {
  let status = 0;
  const res = {
    setHeader: () => res,
    status: (code: number) => { status = code; return res; },
    json: () => res,
  } as unknown as Response;
  return { res, status: () => status };
}

test("limitInternalRoutes_cachedRouteOverOwnCeiling_returns429", () => {
  const req = { method: "GET", baseUrl: "/internal", path: "/stats" } as Request;
  let nextCalls = 0;
  for (let i = 0; i < CACHED_ROUTE_REQUESTS_PER_MINUTE; i++) {
    limitInternalRoutes(req, fakeResponse().res, () => { nextCalls += 1; });
  }
  const refused = fakeResponse();
  limitInternalRoutes(req, refused.res, () => { nextCalls += 1; });
  assert.equal(nextCalls, CACHED_ROUTE_REQUESTS_PER_MINUTE);
  assert.equal(refused.status(), 429);
});

test("limitInternalRoutes_cachedRoute_takesNoGlobalSlot", () => {
  const now = Date.now();
  useRoute("GET /internal/invite", INTERNAL_REQUESTS_PER_MINUTE - 1, now);
  const req = { method: "GET", baseUrl: "/internal", path: "/stats" } as Request;
  limitInternalRoutes(req, fakeResponse().res, () => undefined);
  assert.equal(takeRouteSlot("GET /internal/servers", now).allowed, true);
});

test("routeQuotaKey_moduleKeyValues_shareOnePattern", () => {
  assert.equal(routeQuotaKey("PUT", "/internal/servers/123456789012345678/modules/feed"), "PUT /internal/servers/:id/modules/:modulekey");
  assert.equal(routeQuotaKey("PUT", "/internal/servers/123456789012345678/modules/other"), "PUT /internal/servers/:id/modules/:modulekey");
});

test("routedPath_baseUrlAndPath_joined", () => {
  assert.equal(routedPath({ baseUrl: "/internal", path: "/announce/live" }), "/internal/announce/live");
});

test("acquireFeedStream_belowMax_returnsRelease", () => {
  const release = acquireFeedStream();
  assert.equal(typeof release, "function");
  assert.equal(openFeedStreamCount(), 1);
});

test("acquireFeedStream_atMax_returnsNull", () => {
  for (let i = 0; i < MAX_FEED_STREAMS; i++) { acquireFeedStream(); }
  assert.equal(acquireFeedStream(), null);
});

test("acquireFeedStream_releaseTwice_countDecrementsOnce", () => {
  acquireFeedStream();
  const release = acquireFeedStream();
  release?.();
  release?.();
  assert.equal(openFeedStreamCount(), 1);
});

test("routeQuotaKey_overlongPath_sharesOneOtherBucket", () => {
  assert.equal(routeQuotaKey("GET", `/internal/${"a".repeat(500)}`), OTHER_ROUTES_KEY);
  assert.equal(routeQuotaKey("GET", `/internal/${"b".repeat(500)}`), OTHER_ROUTES_KEY);
});

test("routeQuotaKey_inventedRoutesBeyondTrackedCap_shareOtherBucket", () => {
  for (let i = 0; i < 256; i++) { routeQuotaKey("GET", `/internal/junk${i}x`); }
  assert.equal(routeQuotaKey("GET", "/internal/junk-new"), OTHER_ROUTES_KEY);
  assert.equal(routeQuotaKey("GET", "/internal/junk0x"), "GET /internal/junk0x");
});

test("routeQuotaKey_repeatedCall_returnsSameKey", () => {
  assert.equal(routeQuotaKey("POST", "/internal/voice/channels/123/release"), "POST /internal/voice/channels/:id/release");
  assert.equal(routeQuotaKey("POST", "/internal/voice/channels/123/release"), "POST /internal/voice/channels/:id/release");
});

test("bulkBudget_sameInstantCallsAndPartialRefund_countsPlaces", () => {
  const budget = createBulkWindowBudget(10, 1000);
  assert.equal(budget.take(4, 100), true);
  assert.equal(budget.take(4, 100), true);
  assert.equal(budget.take(4, 100), false);
  budget.refund(4, 100);
  assert.equal(budget.take(2, 100), true);
  assert.equal(budget.take(5, 100), false);
  assert.equal(budget.retryAfterMs(5, 200), 900);
  assert.equal(budget.take(5, 1100), true);
});

test("routeQuotaKey_registeredRoutes_unknownPathGoesToOther", () => {
  registerRouteKeys(["GET /internal/invite"]);
  assert.equal(routeQuotaKey("GET", "/internal/invite"), "GET /internal/invite");
  assert.equal(routeQuotaKey("GET", "/internal/inventee"), OTHER_ROUTES_KEY);
});

test("routeQuotaKey_registeredExpressParam_matchesNumericRequest", () => {
  registerRouteKeys(["POST /internal/voice/channels/:channelId/release"]);
  assert.equal(routeQuotaKey("POST", "/internal/voice/channels/123456789012345678/release"), "POST /internal/voice/channels/:id/release");
});

test("routeQuotaKey_registeredModuleRoute_matchesAnyModuleKey", () => {
  registerRouteKeys(["PUT /internal/servers/:id/modules/:moduleKey"]);
  assert.equal(routeQuotaKey("PUT", "/internal/servers/123456789012345678/modules/feed"), "PUT /internal/servers/:id/modules/:modulekey");
});

test("routeQuotaKey_staticKeyAfterTrackedCapFilled_keepsOwnKey", () => {
  for (let i = 0; i < 256; i++) { routeQuotaKey("GET", `/internal/junk${i}x`); }
  assert.equal(routeQuotaKey("POST", "/internal/notify/dm"), DM);
  assert.equal(routeQuotaKey("GET", "/internal/stats"), STATS);
});

test("limitInternalRoutes_otherBucket_takesNoGlobalSlot", () => {
  registerRouteKeys(["GET /internal/invite"]);
  const now = Date.now();
  useRoute("GET /internal/invite", INTERNAL_REQUESTS_PER_MINUTE - 1, now);
  const req = { method: "GET", baseUrl: "/internal", path: "/inventee" } as Request;
  limitInternalRoutes(req, fakeResponse().res, () => undefined);
  assert.equal(takeRouteSlot("GET /internal/servers", now).allowed, true);
});

test("limitInternalRoutes_otherBucketOverLimit_returns429", () => {
  registerRouteKeys(["GET /internal/invite"]);
  const req = { method: "GET", baseUrl: "/internal", path: "/inventee" } as Request;
  for (let i = 0; i < OTHER_ROUTES_REQUESTS_PER_MINUTE; i++) { limitInternalRoutes(req, fakeResponse().res, () => undefined); }
  const refused = fakeResponse();
  limitInternalRoutes(req, refused.res, () => undefined);
  assert.equal(refused.status(), 429);
});

test("routeLimitFor_voiceChannelsAndLog_ownLimits", () => {
  assert.equal(routeLimitFor("POST /internal/voice/channels"), 240);
  assert.equal(routeLimitFor("POST /internal/log"), 300);
});

test("takeFailedAuthSlot_overLimit_refused", () => {
  for (let i = 0; i < FAILED_AUTH_PER_MINUTE; i++) { takeFailedAuthSlot(T0); }
  assert.equal(takeFailedAuthSlot(T0).allowed, false);
});

test("checkStaffAlertDms_budgetCharged_refusedUntilWindowElapsed", () => {
  chargeStaffAlertDms(STAFF_ALERT_DMS_PER_WINDOW, T0);
  assert.equal(checkStaffAlertDms(T0).allowed, false);
  assert.equal(checkStaffAlertDms(T0 + DM_RECIPIENTS_WINDOW_MS).allowed, true);
});

test("checkStaffAlertDms_belowBudget_allowed", () => {
  chargeStaffAlertDms(STAFF_ALERT_DMS_PER_WINDOW - 1, T0);
  assert.equal(checkStaffAlertDms(T0).allowed, true);
});

test("bulkBudget_chargeOverCapacity_refusesTake", () => {
  const budget = createBulkWindowBudget(10, 1000);
  budget.charge(15, T0);
  assert.equal(budget.take(1, T0), false);
  assert.equal(budget.retryAfterMs(1, T0), 1000);
});
