import test from "node:test";
import assert from "node:assert/strict";
import {
  RESOLVE_PER_MINUTE,
  SEND_CODE_PER_ACCOUNT,
  SEND_CODE_WINDOW_MS,
  resetAuthQuotas,
  takeResolveSlot,
  takeSendCodeSlot,
} from "../../internalApi/authQuotas.js";
import { internalApiTokenWarning, isDiscordScope, INTERNAL_API_TOKEN_MIN_LENGTH } from "../../internalApi.js";
import { isLegacyLoginCode } from "../../notifications/dmLanguage.js";

/**
 * Bornes propres du bot sur la connexion par code, et petites lectures de
 * configuration de l'API interne (portée de la sonde, force du jeton).
 */

const T0 = 1_000_000;
const ACCOUNT = "123456789012345678";

/** Consomme `count` recherches à l'instant `now`. */
function useResolves(count: number, now: number): void {
  for (let i = 0; i < count; i++) { takeResolveSlot(now); }
}

/** Consomme `count` envois vers `discordId` à l'instant `now`. */
function useSends(discordId: string, count: number, now: number): void {
  for (let i = 0; i < count; i++) { takeSendCodeSlot(discordId, now); }
}

test.beforeEach(() => {
  resetAuthQuotas();
});

test("takeResolveSlot_sixtiethInMinute_allowed", () => {
  useResolves(RESOLVE_PER_MINUTE - 1, T0);
  assert.equal(takeResolveSlot(T0), true);
});

test("takeResolveSlot_sixtyFirstInMinute_refused", () => {
  useResolves(RESOLVE_PER_MINUTE, T0);
  assert.equal(takeResolveSlot(T0), false);
});

test("takeResolveSlot_afterMinute_allowedAgain", () => {
  useResolves(RESOLVE_PER_MINUTE, T0);
  assert.equal(takeResolveSlot(T0 + 60 * 1000), true);
});

test("takeSendCodeSlot_tenthForAccount_allowed", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT - 1, T0);
  assert.equal(takeSendCodeSlot(ACCOUNT, T0), true);
});

test("takeSendCodeSlot_eleventhForAccount_refused", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT, T0);
  assert.equal(takeSendCodeSlot(ACCOUNT, T0), false);
  assert.equal(takeSendCodeSlot(ACCOUNT, T0 + SEND_CODE_WINDOW_MS), true, "fenêtre écoulée : rouvert");
});

test("takeSendCodeSlot_otherAccount_hasOwnQuota", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT, T0);
  assert.equal(takeSendCodeSlot("876543210987654321", T0), true);
});

test("isDiscordScope_mixedCaseAndSpaces_true", () => {
  assert.equal(isDiscordScope(" Discord "), true);
});

test("isDiscordScope_repeatedParam_firstValueUsed", () => {
  assert.equal(isDiscordScope(["discord", "full"]), true);
  assert.equal(isDiscordScope(["full", "discord"]), false);
});

test("isDiscordScope_otherOrMissing_false", () => {
  assert.equal(isDiscordScope(undefined), false);
  assert.equal(isDiscordScope("full"), false);
  assert.equal(isDiscordScope({ discord: "1" }), false);
});

test("internalApiTokenWarning_absent_null", () => {
  assert.equal(internalApiTokenWarning(undefined), null);
  assert.equal(internalApiTokenWarning("   "), null);
});

test("internalApiTokenWarning_63Chars_warnsWithLengthNotValue", () => {
  const token = "s".repeat(INTERNAL_API_TOKEN_MIN_LENGTH - 1);
  const line = internalApiTokenWarning(token);
  assert.ok(line?.includes(`${INTERNAL_API_TOKEN_MIN_LENGTH - 1} caractères`));
  assert.ok(!line?.includes(token), "la valeur n'est jamais écrite");
});

test("internalApiTokenWarning_64Chars_null", () => {
  assert.equal(internalApiTokenWarning(`${"s".repeat(INTERNAL_API_TOKEN_MIN_LENGTH)}\n`), null);
});

test("isLegacyLoginCode_sixDigits_true", () => {
  assert.equal(isLegacyLoginCode("042137"), true);
});

test("isLegacyLoginCode_eightCharBase32_false", () => {
  assert.equal(isLegacyLoginCode("7K3QX9MD"), false);
});
