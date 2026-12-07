import test from "node:test";
import assert from "node:assert/strict";
import { REFUSAL_WARN_COOLDOWN_MS, resetRefusalWarnForTests, trackedRefusalCount, warnRefusalOnce } from "../../check/refusalWarn.js";

/** Remplace `console.warn` et rend les lignes écrites. */
function captureWarn(t: test.TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => { lines.push(line); });
  return lines;
}

test("warnRefusalOnce_firstRefusal_writesLine", (t) => {
  resetRefusalWarnForTests();
  const lines = captureWarn(t);

  const written = warnRefusalOnce("show", "u1", "ligne", 0);

  assert.equal(written, true);
  assert.deepEqual(lines, ["ligne"]);
});

test("warnRefusalOnce_sameAccountSameCommandWithinCooldown_writesNothing", (t) => {
  resetRefusalWarnForTests();
  const lines = captureWarn(t);
  warnRefusalOnce("show", "u1", "a", 0);

  const written = warnRefusalOnce("show", "u1", "b", REFUSAL_WARN_COOLDOWN_MS - 1);

  assert.equal(written, false);
  assert.deepEqual(lines, ["a"]);
});

test("warnRefusalOnce_afterCooldown_writesAgain", (t) => {
  resetRefusalWarnForTests();
  const lines = captureWarn(t);
  warnRefusalOnce("show", "u1", "a", 0);

  const written = warnRefusalOnce("show", "u1", "b", REFUSAL_WARN_COOLDOWN_MS);

  assert.equal(written, true);
  assert.deepEqual(lines, ["a", "b"]);
});

test("warnRefusalOnce_otherAccountOrCommand_independent", (t) => {
  resetRefusalWarnForTests();
  const lines = captureWarn(t);
  warnRefusalOnce("show", "u1", "a", 0);

  const otherAccount = warnRefusalOnce("show", "u2", "b", 1);
  const otherCommand = warnRefusalOnce("delete", "u1", "c", 1);

  assert.equal(otherAccount, true);
  assert.equal(otherCommand, true);
  assert.deepEqual(lines, ["a", "b", "c"]);
});

test("warnRefusalOnce_manyAccountsWithinCooldown_eachWritesOnce", (t) => {
  resetRefusalWarnForTests();
  const lines = captureWarn(t);
  for (let i = 0; i < 2500; i++) {
    warnRefusalOnce("show", "u" + i, "l" + i, i);
  }

  const firstAgain = warnRefusalOnce("show", "u0", "again", 2500);

  assert.equal(lines.length, 2500);
  assert.equal(firstAgain, false);
});

test("warnRefusalOnce_cooldownElapsedWithoutReturn_accountForgotten", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    resetRefusalWarnForTests();
    captureWarn(t);
    warnRefusalOnce("show", "u1", "a", 0);

    t.mock.timers.tick(REFUSAL_WARN_COOLDOWN_MS);

    assert.equal(trackedRefusalCount(), 0);
  } finally {
    t.mock.timers.reset();
  }
});
