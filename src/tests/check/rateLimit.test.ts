import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../../check/rateLimit.js";

const WINDOW = 60_000;

test("take_underLimit_allowsEachUsage", () => {
  const limiter = createRateLimiter(2, WINDOW);

  assert.deepEqual(limiter.take("a", 1_000), { allowed: true });
  assert.deepEqual(limiter.take("a", 2_000), { allowed: true });
});

test("take_atLimit_refusesWithDelayUntilOldestUsageLeaves", () => {
  const limiter = createRateLimiter(2, WINDOW);
  limiter.take("a", 1_000);
  limiter.take("a", 2_000);

  const actual = limiter.take("a", 5_000);

  assert.deepEqual(actual, { allowed: false, retryAfterMs: 56_000 });
});

test("take_justBeforeWindowEnds_stillRefused", () => {
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 0);

  assert.equal(limiter.take("a", WINDOW - 1).allowed, false);
});

test("take_whenWindowEnds_allowsAgain", () => {
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 0);

  assert.deepEqual(limiter.take("a", WINDOW), { allowed: true });
});

test("take_refusedAttempt_doesNotConsumeQuota", () => {
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 0);
  limiter.take("a", 30_000);

  assert.deepEqual(limiter.take("a", WINDOW), { allowed: true });
});

test("take_otherKey_hasItsOwnQuota", () => {
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 0);

  assert.deepEqual(limiter.take("b", 0), { allowed: true });
});

test("createRateLimiter_zeroLimit_throwsRangeError", () => {
  assert.throws(() => createRateLimiter(0, WINDOW), RangeError);
});

test("createRateLimiter_fractionalLimit_throwsRangeError", () => {
  assert.throws(() => createRateLimiter(1.5, WINDOW), RangeError);
});

test("createRateLimiter_zeroWindow_throwsRangeError", () => {
  assert.throws(() => createRateLimiter(1, 0), RangeError);
});

test("createRateLimiter_windowAboveTimeoutLimit_throwsRangeError", () => {
  assert.throws(() => createRateLimiter(1, 2 ** 31), RangeError);
});

test("createRateLimiter_windowAtTimeoutLimit_accepted", () => {
  const limiter = createRateLimiter(1, 2 ** 31 - 1);

  assert.deepEqual(limiter.take("a"), { allowed: true });
});

test("take_thousandExpiredKeys_sweepsThemAway", () => {
  const limiter = createRateLimiter(1, WINDOW);
  for (let i = 0; i < 1000; i++) {
    limiter.take("k" + i, 0);
  }

  limiter.take("fresh", WINDOW * 2);

  assert.equal(limiter.size(), 1);
});

test("refund_afterTake_freesUsageForSameKey", () => {
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 1_000);

  limiter.refund("a", 1_000);

  assert.deepEqual(limiter.take("a", 2_000), { allowed: true });
});

test("refund_unknownTimeOrKey_keepsUsage", () => {
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 1_000);

  limiter.refund("a", 1_500);
  limiter.refund("b", 1_000);

  assert.equal(limiter.take("a", 2_000).allowed, false);
});

test("take_keyUnusedForWindow_forgottenWithoutAnotherTake", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const limiter = createRateLimiter(2, WINDOW);
    limiter.take("a", 0);

    mock.timers.tick(WINDOW);

    assert.equal(limiter.size(), 0);
  } finally {
    mock.timers.reset();
  }
});

test("take_keyUsedAgain_expiryPushedBack", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const limiter = createRateLimiter(2, WINDOW);
    limiter.take("a", 0);
    mock.timers.tick(30_000);
    limiter.take("a", 30_000);

    mock.timers.tick(WINDOW - 30_000);
    const sizeAfterFirstWindow = limiter.size();
    mock.timers.tick(30_000);

    assert.equal(sizeAfterFirstWindow, 1);
    assert.equal(limiter.size(), 0);
  } finally {
    mock.timers.reset();
  }
});

test("take_refusedAttemptsRepeated_armOneTimerOnly", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const setTimeoutSpy = mock.method(globalThis, "setTimeout");
    const limiter = createRateLimiter(1, WINDOW);

    limiter.take("a", 0);
    for (let i = 1; i <= 50; i++) {
      limiter.take("a", i);
    }

    assert.equal(setTimeoutSpy.mock.callCount(), 1);
  } finally {
    mock.timers.reset();
  }
});

test("take_sweepJustRan_notReplayedWithinInterval", () => {
  const limiter = createRateLimiter(1, 100_000);
  for (let i = 0; i < 1000; i++) {
    limiter.take("k" + i, 70_000);
  }
  // Premier balayage (rien d'échu) à 70 000 ; les clés échoient à 170 000.
  limiter.take("probe", 170_001);
  const afterFirstSweep = limiter.size();
  limiter.take("again", 170_002);

  assert.equal(afterFirstSweep, 1);
  assert.equal(limiter.size(), 2);
});

test("take_clockStepsBackAfterFullWindow_futureStampsForgotten", () => {
  // Un usage daté « à venir » (horloge reculée depuis) ne garde pas la fenêtre pleine.
  const limiter = createRateLimiter(1, WINDOW);
  limiter.take("a", 100_000);

  const actual = limiter.take("a", 10_000);

  assert.deepEqual(actual, { allowed: true });
});

test("take_clockStepsBackBeforeLastSweep_sweepsAgain", () => {
  // Balayage à 1 000 000, puis horloge reculée à 500 000 : les clés usées
  // après le recul sont balayées une fois échues, sans attendre que l'horloge
  // rattrape l'ancien balayage.
  const limiter = createRateLimiter(1, WINDOW);
  for (let i = 0; i < 1000; i++) { limiter.take(`old${i}`, 1_000_000); }
  limiter.take("sweep", 1_000_000);
  for (let i = 0; i < 1000; i++) { limiter.take(`new${i}`, 500_000); }

  limiter.take("probe", 600_000);

  assert.equal(limiter.size(), 1002);
});

test("take_steadyStreamPastWindow_slidesWithoutDrift", () => {
  const limiter = createRateLimiter(3, 1000);
  for (let t = 0; t < 3000; t += 400) {
    // Un usage toutes les 400 ms : trois par fenêtre de 1 s au plus.
    assert.equal(limiter.take("k", t).allowed, true);
  }
  assert.equal(limiter.take("k", 2800).allowed, false);
});

test("take_manyExpiredUsages_compactsAndStillCounts", () => {
  const limiter = createRateLimiter(100, 1000);
  for (let i = 0; i < 100; i++) { limiter.take("k", i); }
  for (let i = 0; i < 100; i++) { assert.equal(limiter.take("k", 5000 + i).allowed, true); }
  assert.equal(limiter.take("k", 5100).allowed, false);
});

test("refund_afterExpiredHead_removesTheRightUsage", () => {
  const limiter = createRateLimiter(2, 1000);
  limiter.take("k", 0);
  limiter.take("k", 1500);
  limiter.take("k", 1600);
  limiter.refund("k", 1600);
  assert.equal(limiter.take("k", 1700).allowed, true);
  assert.equal(limiter.take("k", 1800).allowed, false);
});
