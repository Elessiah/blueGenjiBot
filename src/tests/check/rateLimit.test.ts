import test from "node:test";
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
