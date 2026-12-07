import test from "node:test";
import assert from "node:assert/strict";
import {
  internalApiNoTokenAllowed,
  internalApiToken,
  internalApiTokenCutsSite,
  internalApiTokenWarning,
  INTERNAL_API_TOKEN_MIN_LENGTH,
  internalApiTokenBits,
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

test("internalApiTokenBits_hexWithDashGroups_countsDigitsOnly", () => {
  // 40 chiffres hexadécimaux en groupes de 4 : 160 bits, 49 caractères.
  const grouped = "0123-4567-89ab-cdef-0123-4567-89ab-cdef-0123-4567";
  assert.equal(internalApiTokenBits(grouped), 160);
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: grouped }), { state: "weak", reason: "short", length: 49 });
});

test("internalApiToken_lowercaseWordsAndDigits43_weakShort", () => {
  const value = "jeton-de-test-0123456789abcdef0123456789abc";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 43 });
});

test("internalApiToken_base32Uppercase52_set", () => {
  const value = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRST";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_base32Uppercase51_weakShort", () => {
  const value = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRS";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 51 });
});

test("internalApiToken_base64Padded44_set", () => {
  const value = "Zm9vYmFyYmF6cXV4K0FCQ0RFRkdISUpLTE1OT1BRUlM=";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_base64Core42Padded_weakShort", () => {
  const value = "Zm9vYmFyYmF6cXV4K0FCQ0RFRkdISUpLTE1OT1BRUl==";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 44 });
});

test("internalApiToken_otherAlphabet64_set", () => {
  const value = "Ab1!".repeat(16);
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_otherAlphabet63_weakShort", () => {
  const value = "Ab1!".repeat(16).slice(1);
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 63 });
});

test("internalApiTokenBits_separatorsOnly_belowFloor", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "-".repeat(64) }), { state: "weak", reason: "short", length: 64 });
});

test("internalApiTokenWarning_absentOptInWithoutNodeEnv_saysOptionIgnored", () => {
  const actual = internalApiTokenWarning({ state: "absent" }, "127.0.0.1", { INTERNAL_API_ALLOW_NO_TOKEN: "1" });
  assert.match(actual ?? "", /INTERNAL_API_ALLOW_NO_TOKEN=1 est ignoré sans NODE_ENV=development/);
});

test("internalApiTokenWarning_absentNoOptIn_plainRefusal", () => {
  const actual = internalApiTokenWarning({ state: "absent" }, "127.0.0.1", {});
  assert.equal(actual, "INTERNAL_API_TOKEN absent : toutes les routes internes sont refusées (503).");
});

test("internalApiNoTokenAllowed_optInWithoutNodeEnv_false", () => {
  // La production du bot ne définit pas NODE_ENV (`node dist/main.js`).
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", { INTERNAL_API_ALLOW_NO_TOKEN: "1" }), false);
});

test("internalApiNoTokenAllowed_optInNodeEnvTest_false", () => {
  assert.equal(internalApiNoTokenAllowed("127.0.0.1", { INTERNAL_API_ALLOW_NO_TOKEN: "1", NODE_ENV: "test" }), false);
});

test("internalApiToken_envChanged_recomputesAfterMemo", () => {
  const env = { INTERNAL_API_TOKEN: "a".repeat(64) } as NodeJS.ProcessEnv;
  assert.equal(internalApiToken(env).state, "set");
  assert.equal(internalApiToken(env).state, "set");
  assert.equal(internalApiToken({ INTERNAL_API_TOKEN: "short" } as NodeJS.ProcessEnv).state, "weak");
  assert.equal(internalApiToken({ INTERNAL_API_TOKEN: "a".repeat(64), SITE_INTERNAL_TOKEN: "a".repeat(64) } as NodeJS.ProcessEnv).state, "weak");
  assert.equal(internalApiToken(env).state, "set");
});
