import test from "node:test";
import assert from "node:assert/strict";
import {
  internalApiNoTokenAllowed,
  internalApiToken,
  internalApiTokenCutsSite,
  internalApiTokenWarning,
  INTERNAL_API_TOKEN_MIN_LENGTH,
  INTERNAL_API_TOKEN_MIN_LENGTH_BASE64,
  internalApiTokenMinLength,
} from "../../internalApi.js";

/**
 * Force d'`INTERNAL_API_TOKEN` et échec fermé de l'API interne : un jeton
 * absent, vide, court ou partagé avec l'autre sens refuse tout (503), sauf le
 * développement local qui demande explicitement l'absence de jeton.
 */

const STRONG = "a".repeat(INTERNAL_API_TOKEN_MIN_LENGTH);
const SHORT = "a".repeat(INTERNAL_API_TOKEN_MIN_LENGTH - 1);
const OPT_IN: NodeJS.ProcessEnv = { INTERNAL_API_ALLOW_NO_TOKEN: "1", NODE_ENV: "development" };

test("internalApiToken_absentOrEmpty_absent", () => {
  assert.deepEqual(internalApiToken({}), { state: "absent" });
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "" }), { state: "absent" });
});

test("internalApiToken_spacesOnly_blank", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "  \n" }), { state: "blank" });
});

test("internalApiToken_63Chars_weakShort", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: SHORT }), { state: "weak", reason: "short", length: 63 });
});

test("internalApiToken_64CharsWithNewline_setTrimmed", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: `${STRONG}\n` }), { state: "set", value: STRONG });
});

test("internalApiToken_equalToSiteToken_weakShared", () => {
  const actual = internalApiToken({ INTERNAL_API_TOKEN: STRONG, SITE_INTERNAL_TOKEN: ` ${STRONG} ` });
  assert.deepEqual(actual, { state: "weak", reason: "shared", length: 64 });
});

test("internalApiToken_differentSiteToken_set", () => {
  const actual = internalApiToken({ INTERNAL_API_TOKEN: STRONG, SITE_INTERNAL_TOKEN: "b".repeat(64) });
  assert.deepEqual(actual, { state: "set", value: STRONG });
});

test("internalApiNoTokenAllowed_optInDevLoopback_true", () => {
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", OPT_IN), true);
});

test("internalApiNoTokenAllowed_noOptIn_false", () => {
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", { NODE_ENV: "development" }), false);
});

test("internalApiNoTokenAllowed_production_false", () => {
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", { INTERNAL_API_ALLOW_NO_TOKEN: "1", NODE_ENV: "production" }), false);
});

test("internalApiNoTokenAllowed_publicHost_false", () => {
  assert.equal(internalApiNoTokenAllowed("0.0.0.0", OPT_IN), false);
});

test("internalApiTokenWarning_set_null", () => {
  assert.equal(internalApiTokenWarning({ state: "set", value: STRONG }), null);
});

test("internalApiTokenWarning_weakShort_lengthNotValue", () => {
  const line = internalApiTokenWarning({ state: "weak", reason: "short", length: 63 });
  assert.ok(line?.includes("63 caractères") && line.includes("503"), line ?? "");
});

test("internalApiTokenWarning_weakShared_namesSiteToken", () => {
  const line = internalApiTokenWarning({ state: "weak", reason: "shared", length: 64 });
  assert.ok(line?.includes("SITE_INTERNAL_TOKEN") && line.includes("503"), line ?? "");
});

test("internalApiTokenWarning_absentNoOptIn_refused", () => {
  const line = internalApiTokenWarning({ state: "absent" }, "127.0.0.1", {});
  assert.ok(line?.includes("absent") && line.includes("503"), line ?? "");
});

test("internalApiTokenWarning_absentOptIn_open", () => {
  const line = internalApiTokenWarning({ state: "absent" }, "127.0.0.1", OPT_IN);
  assert.ok(line?.includes("ouverte") && line.includes("INTERNAL_API_ALLOW_NO_TOKEN"), line ?? "");
});

test("internalApiTokenWarning_blank_refused", () => {
  const line = internalApiTokenWarning({ state: "blank" });
  assert.ok(line?.includes("vide") && line.includes("503"), line ?? "");
});

test("internalApiTokenCutsSite_set_false", () => {
  assert.equal(internalApiTokenCutsSite("set", "0.0.0.0", {}), false);
});

test("internalApiTokenCutsSite_weak_true", () => {
  assert.equal(internalApiTokenCutsSite("weak", "127.0.0.1", OPT_IN), true);
});

test("internalApiTokenCutsSite_blank_true", () => {
  assert.equal(internalApiTokenCutsSite("blank", "127.0.0.1", OPT_IN), true);
});

test("internalApiTokenCutsSite_absentNoOptIn_true", () => {
  assert.equal(internalApiTokenCutsSite("absent", "127.0.0.1", {}), true);
});

test("internalApiTokenCutsSite_absentOptIn_false", () => {
  assert.equal(internalApiTokenCutsSite("absent", "127.0.0.1", OPT_IN), false);
});

test("internalApiToken_43CharBase64_set", () => {
  const value = "A".repeat(42) + "+";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_42CharBase64_weakShort", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "Z".repeat(42) }), { state: "weak", reason: "short", length: 42 });
});

test("internalApiTokenMinLength_hexOrBase64_64Or43", () => {
  assert.equal(internalApiTokenMinLength("0123456789abcdefABCDEF"), INTERNAL_API_TOKEN_MIN_LENGTH);
  assert.equal(internalApiTokenMinLength("Zm9v/+_-"), INTERNAL_API_TOKEN_MIN_LENGTH_BASE64);
});

test("internalApiNoTokenAllowed_optInWithoutNodeEnv_false", () => {
  // La production du bot ne définit pas NODE_ENV (`node dist/main.js`).
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", { INTERNAL_API_ALLOW_NO_TOKEN: "1" }), false);
});

test("internalApiNoTokenAllowed_optInNodeEnvTest_false", () => {
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", { INTERNAL_API_ALLOW_NO_TOKEN: "1", NODE_ENV: "test" }), false);
});
