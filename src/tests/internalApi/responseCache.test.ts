import test from "node:test";
import assert from "node:assert/strict";
import { createResponseCache } from "../../internalApi/responseCache.js";

/** Cache de réponse des routes internes hors quota (`GET /internal/stats`). */

const T0 = 1_000_000;
const TTL = 30_000;

/** Calcul compté, qui rend le numéro de l'appel. */
function countingLoad(): { load: () => Promise<number>; calls: () => number } {
  let calls = 0;
  return { load: async () => { calls += 1; return calls; }, calls: () => calls };
}

test("get_withinTtl_returnsCachedWithoutLoad", async () => {
  const cache = createResponseCache<number>(TTL);
  const counter = countingLoad();
  await cache.get(counter.load, T0);
  assert.equal(await cache.get(counter.load, T0 + TTL - 1), 1);
  assert.equal(counter.calls(), 1);
});

test("get_afterTtl_reloads", async () => {
  const cache = createResponseCache<number>(TTL);
  const counter = countingLoad();
  await cache.get(counter.load, T0);
  assert.equal(await cache.get(counter.load, T0 + TTL), 2);
});

test("get_clockMovedBack_reloads", async () => {
  const cache = createResponseCache<number>(TTL);
  const counter = countingLoad();
  await cache.get(counter.load, T0);
  assert.equal(await cache.get(counter.load, T0 - 1), 2);
});

test("get_concurrentCalls_singleLoad", async () => {
  const cache = createResponseCache<number>(TTL);
  const counter = countingLoad();
  const [a, b] = await Promise.all([cache.get(counter.load, T0), cache.get(counter.load, T0)]);
  assert.deepEqual([a, b, counter.calls()], [1, 1, 1]);
});

test("get_loadRejects_notCachedNextCallReloads", async () => {
  const cache = createResponseCache<number>(TTL);
  await assert.rejects(cache.get(async () => { throw new Error("base"); }, T0));
  assert.equal(await cache.get(async () => 7, T0), 7);
});

test("clear_duringInFlight_resultNotCached", async () => {
  const cache = createResponseCache<number>(TTL);
  let resolveLoad: (value: number) => void = () => {};
  const pending = cache.get(() => new Promise<number>((resolve) => { resolveLoad = resolve; }), T0);
  cache.clear();
  resolveLoad(1);
  await pending;
  assert.equal(await cache.get(async () => 2, T0), 2);
});

test("get_failureTtl_replaysFailureThenReloads", async () => {
  const cache = createResponseCache<number>(TTL, 5000);
  let calls = 0;
  const failing = async (): Promise<number> => { calls += 1; throw new Error("base"); };
  await assert.rejects(cache.get(failing, T0));
  await assert.rejects(cache.get(failing, T0 + 4999));
  assert.equal(calls, 1);
  assert.equal(await cache.get(async () => 9, T0 + 5000), 9);
});
