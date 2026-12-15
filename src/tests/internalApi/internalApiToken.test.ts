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

// Valeurs tirées au hasard (`openssl rand -hex 32`), jamais un motif répété :
// un jeton répété est faible ({@link internalApiTokenBits}).
const STRONG = "1b2828522843383a99260e428c378b9f654f8fa4c986d0befd6c454ecc4b1e78";
const SHORT = STRONG.slice(1);
const OPT_IN: NodeJS.ProcessEnv = { INTERNAL_API_ALLOW_NO_TOKEN: "1", NODE_ENV: "development" };

test("internalApiToken_absentOrEmpty_absent", () => {
  assert.deepEqual(internalApiToken({}), { state: "absent" });
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "" }), { state: "absent" });
});

test("internalApiToken_spacesOnly_blank", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "  \n" }), { state: "blank" });
});

test("internalApiToken_63Chars_weakShort", () => {
  assert.equal(SHORT.length, INTERNAL_API_TOKEN_MIN_LENGTH - 1);
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: SHORT }), { state: "weak", reason: "short", length: 63, bits: 252 });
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
  const line = internalApiTokenWarning({ state: "weak", reason: "short", length: 63, bits: 252 });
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
  const value = "4AIYPIPnVTXv8ull/Q4NA6/XubgbDTpr/qQag3xS8fw";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_42CharBase64_weakShort", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "4AIYPIPnVTXv8ull/Q4NA6/XubgbDTpr/qQag3xS8f" }), { state: "weak", reason: "short", length: 42, bits: 252 });
});

test("internalApiTokenBits_hexWithDashGroups_countsDigitsOnly", () => {
  // 40 chiffres hexadécimaux en groupes de 4 : 160 bits, 49 caractères.
  const grouped = "1b28-2852-2843-383a-9926-0e42-8c37-8b9f-654f-8fa4";
  assert.equal(internalApiTokenBits(grouped), 160);
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: grouped }), { state: "weak", reason: "short", length: 49, bits: 160 });
});

test("internalApiToken_lowercaseWordsAndDigits43_weakShort", () => {
  const value = "jeton-de-test-0123456789abcdef0123456789abc";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 43, bits: 200 });
});

test("internalApiToken_base32Uppercase52_set", () => {
  const value = "R7TKTC7FSF4LXPNCSVC3FS45T6SSDBLB3LO6AJOXALYAMDLOTTRT";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_base32Uppercase51_weakShort", () => {
  const value = "R7TKTC7FSF4LXPNCSVC3FS45T6SSDBLB3LO6AJOXALYAMDLOTTR";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 51, bits: 255 });
});

test("internalApiToken_base64Padded44_set", () => {
  const value = "Zm9vYmFyYmF6cXV4K0FCQ0RFRkdISUpLTE1OT1BRUlM=";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_base64Core42Padded_weakShort", () => {
  const value = "Zm9vYmFyYmF6cXV4K0FCQ0RFRkdISUpLTE1OT1BRUl==";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 44, bits: 252 });
});

test("internalApiToken_otherAlphabet64_set", () => {
  const value = "lnPV5#*SDYmHPXGz&lVW8iK@gN!eqwlhak3glNfOfouML#ozKYtj5psQxF*T6HjA";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiToken_otherAlphabet63_weakShort", () => {
  const value = "nPV5#*SDYmHPXGz&lVW8iK@gN!eqwlhak3glNfOfouML#ozKYtj5psQxF*T6HjA";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "weak", reason: "short", length: 63, bits: 252 });
});

test("internalApiTokenBits_separatorsOnly_belowFloor", () => {
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: "-".repeat(64) }), { state: "weak", reason: "short", length: 64, bits: 0 });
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
  const env = { INTERNAL_API_TOKEN: STRONG } as NodeJS.ProcessEnv;
  assert.equal(internalApiToken(env).state, "set");
  assert.equal(internalApiToken(env).state, "set");
  assert.equal(internalApiToken({ INTERNAL_API_TOKEN: "short" } as NodeJS.ProcessEnv).state, "weak");
  assert.equal(internalApiToken({ INTERNAL_API_TOKEN: STRONG, SITE_INTERNAL_TOKEN: STRONG } as NodeJS.ProcessEnv).state, "weak");
  assert.equal(internalApiToken(env).state, "set");
});

test("internalApiTokenBits_randomHex64_returns256", () => {
  assert.equal(internalApiTokenBits(STRONG), 256);
});

test("internalApiTokenBits_repeatedSingleChar_returns0", () => {
  assert.equal(internalApiTokenBits("a".repeat(64)), 0);
});

test("internalApiTokenBits_repeatedMotif_countsMotifOnly", () => {
  // 16 caractères distincts répétés quatre fois : le motif seul compte.
  assert.equal(internalApiTokenBits("0123456789abcdef".repeat(4)), 64);
});

test("internalApiTokenBits_lettersOnlyPassphraseWithSeparators_belowFloor", () => {
  const actual = internalApiToken({ INTERNAL_API_TOKEN: "My_Secret_Password_For_The_Bot_Internal_Api" });
  assert.deepEqual(actual, { state: "weak", reason: "short", length: 43, bits: 72 });
});

test("internalApiTokenBits_camelCaseLettersOnly_belowFloor", () => {
  assert.equal(internalApiTokenBits("MySecretPasswordForTheBotInternalApiKeyValue"), 88);
});

test("internalApiTokenBits_fewDistinctHexChars_cappedByDistinct", () => {
  // 64 caractères, cinq distincts, sans période : au plus log2(5) bits chacun.
  const value = "deadbeefdeadbeaddeafbeefdaedbeefdeadbeefdeadbeafdeadfeebdeadbeee";
  assert.equal(value.length, 64);
  assert.equal(internalApiTokenBits(value), 148);
});

test("internalApiToken_randomBase64Padded_set", () => {
  const value = "NVHYcgDu09IYAhwoVzcZseB74vAxNSMUmXRSXMKZWMw=";
  assert.deepEqual(internalApiToken({ INTERNAL_API_TOKEN: value }), { state: "set", value });
});

test("internalApiTokenWarning_weakShort_showsBits", () => {
  const line = internalApiTokenWarning({ state: "weak", reason: "short", length: 64, bits: 128 });
  assert.ok(line?.includes("64 caractères") && line.includes("128 bits au plus"), line ?? "");
});

test("internalApiTokenBits_randomHexFirstCharEqualsLast_returns256", () => {
  // Premier et dernier caractères égaux (une chance sur seize) : pas une répétition.
  const value = "a3f09c1d77e2b4859d0c6e1fa2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4da";
  assert.equal(value.length, 64);
  assert.equal(internalApiTokenBits(value), 256);
});

test("internalApiTokenBits_motifPartlyRepeated_countsMotifOnly", () => {
  // Motif de 32 caractères repris sur 20 : seul le motif compte (32 × 5).
  const value = "R7TKTC7FSF4LXPNCSVC3FS45T6SSDBLB" + "R7TKTC7FSF4LXPNCSVC3";
  assert.equal(internalApiTokenBits(value), 160);
});

test("internalApiTokenBits_shortBorder_notTreatedAsRepetition", () => {
  // Début repris sur 7 caractères seulement : pas une répétition.
  const value = "R7TKTC7FSF4LXPNCSVC3FS45T6SSDBLBQ2MZ6WEH5NUJ3PYKA4R7TKTC7";
  assert.equal(internalApiTokenBits(value), value.length * 5);
});
