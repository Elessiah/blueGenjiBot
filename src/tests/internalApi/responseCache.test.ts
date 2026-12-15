import test from "node:test";
import assert from "node:assert/strict";
import { createResponseCache } from "../../internalApi/responseCache.js";

/** Cache de réponse des routes internes hors quota (`GET /internal/stats`). */

const T0 = 1_000_000;
const TTL = 30_000;
/** Horloge arrêtée : un calcul ne dure rien. */
const FROZEN = () => 0;

/** Calcul compté, qui rend le numéro de l'appel. */
function countingLoad(): { load: () => Promise<number>; calls: () => number } {
  let calls = 0;
  return { load: async () => { calls += 1; return calls; }, calls: () => calls };
}

test("get_withinTtl_returnsCachedWithoutLoad", async () => {
  const cache = createResponseCache<number>(TTL, 0, FROZEN);
  const counter = countingLoad();
  await cache.get(counter.load, T0);
  assert.equal(await cache.get(counter.load, T0 + TTL - 1), 1);
  assert.equal(counter.calls(), 1);
});

test("get_afterTtl_reloads", async () => {
  const cache = createResponseCache<number>(TTL, 0, FROZEN);
  const counter = countingLoad();
  await cache.get(counter.load, T0);
  assert.equal(await cache.get(counter.load, T0 + TTL), 2);
});

test("get_clockMovedBack_reloads", async () => {
  const cache = createResponseCache<number>(TTL, 0, FROZEN);
  const counter = countingLoad();
  await cache.get(counter.load, T0);
  assert.equal(await cache.get(counter.load, T0 - 1), 2);
});

test("get_concurrentCalls_singleLoad", async () => {
  const cache = createResponseCache<number>(TTL, 0, FROZEN);
  const counter = countingLoad();
  const [a, b] = await Promise.all([cache.get(counter.load, T0), cache.get(counter.load, T0)]);
  assert.deepEqual([a, b, counter.calls()], [1, 1, 1]);
});

test("get_loadRejects_notCachedNextCallReloads", async () => {
  const cache = createResponseCache<number>(TTL, 0, FROZEN);
  await assert.rejects(cache.get(async () => { throw new Error("base"); }, T0));
  assert.equal(await cache.get(async () => 7, T0), 7);
});

test("clear_duringInFlight_resultNotCached", async () => {
  const cache = createResponseCache<number>(TTL, 0, FROZEN);
  let resolveLoad: (value: number) => void = () => {};
  const pending = cache.get(() => new Promise<number>((resolve) => { resolveLoad = resolve; }), T0);
  cache.clear();
  resolveLoad(1);
  await pending;
  assert.equal(await cache.get(async () => 2, T0), 2);
});

test("get_failureTtl_replaysFailureThenReloads", async () => {
  const cache = createResponseCache<number>(TTL, 5000, FROZEN);
  let calls = 0;
  const failing = async (): Promise<number> => { calls += 1; throw new Error("base"); };
  await assert.rejects(cache.get(failing, T0));
  await assert.rejects(cache.get(failing, T0 + 4999));
  assert.equal(calls, 1);
  assert.equal(await cache.get(async () => 9, T0 + 5000), 9);
});

test("get_slowFailure_cachedFromSettleTime", async () => {
  // Calcul qui échoue après 6 s (base verrouillée) : l'échec reste en cache
  // 5 s à compter de sa fin, pas de la demande.
  let clockMs = 0;
  const cache = createResponseCache<number>(TTL, 5000, () => clockMs);
  let calls = 0;
  const slowFailure = async () => { calls += 1; clockMs += 6000; throw new Error("busy"); };
  await assert.rejects(cache.get(slowFailure, T0));
  await assert.rejects(cache.get(slowFailure, T0 + 6000 + 4999));
  assert.equal(calls, 1);
});

test("get_slowLoad_valueLivesFullTtlFromSettle", async () => {
  let clockMs = 0;
  const cache = createResponseCache<number>(TTL, 0, () => clockMs);
  let calls = 0;
  const slowLoad = async () => { calls += 1; clockMs += 10_000; return calls; };
  await cache.get(slowLoad, T0);
  assert.equal(await cache.get(slowLoad, T0 + 10_000 + TTL - 1), 1);
});
