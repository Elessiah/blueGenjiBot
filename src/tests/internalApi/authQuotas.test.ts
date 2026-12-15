import test from "node:test";
import assert from "node:assert/strict";
import {
  RESOLVE_PER_MINUTE,
  SEND_CODE_PER_ACCOUNT,
  SEND_CODE_PER_MINUTE,
  SEND_CODE_WINDOW_MS,
  GATEWAY_HOME_SEARCHES_PER_MINUTE,
  GATEWAY_PARTNER_SEARCHES_PER_MINUTE,
  resetAuthQuotas,
  takeGatewayHomeSearches,
  takeGatewayPartnerSearches,
  takeResolveSlot,
  takeSendCodeSlot,
  trackedSendCodeRecipients,
} from "../../internalApi/authQuotas.js";
import { isDiscordScope } from "../../internalApi.js";
import { isLegacyLoginCode } from "../../notifications/dmLanguage.js";

/**
 * Bornes propres du bot sur la connexion par code, et petites lectures de
 * configuration de l'API interne (portée de la sonde). La force du jeton :
 * `internalApiToken.test.ts`.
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

/** Débit maximal du site vers la recherche : 16 places tenues 7,5 s (file d'émission des codes). */
const SITE_MAX_RESOLVES_PER_MINUTE = 128;

test("resolveQuota_limitAboveSiteThroughput", () => {
  assert.ok(RESOLVE_PER_MINUTE > SITE_MAX_RESOLVES_PER_MINUTE);
  assert.ok(SEND_CODE_PER_MINUTE > SITE_MAX_RESOLVES_PER_MINUTE);
});

test("takeResolveSlot_lastInMinute_allowed", () => {
  useResolves(RESOLVE_PER_MINUTE - 1, T0);
  assert.equal(takeResolveSlot(T0), true);
});

test("takeResolveSlot_onePastLimitInMinute_refused", () => {
  useResolves(RESOLVE_PER_MINUTE, T0);
  assert.equal(takeResolveSlot(T0), false);
});

test("takeResolveSlot_afterMinute_allowedAgain", () => {
  useResolves(RESOLVE_PER_MINUTE, T0);
  assert.equal(takeResolveSlot(T0 + 60 * 1000), true);
});

test("takeSendCodeSlot_tenthForAccount_allowed", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT - 1, T0);
  assert.equal(takeSendCodeSlot(ACCOUNT, T0).allowed, true);
});

test("takeSendCodeSlot_eleventhForAccount_refused", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT, T0);
  assert.equal(takeSendCodeSlot(ACCOUNT, T0).allowed, false);
  assert.equal(takeSendCodeSlot(ACCOUNT, T0 + SEND_CODE_WINDOW_MS).allowed, true, "fenêtre écoulée : rouvert");
});

test("takeSendCodeSlot_otherAccount_hasOwnQuota", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT, T0);
  assert.equal(takeSendCodeSlot("876543210987654321", T0).allowed, true);
});

/** Identifiant Discord distinct n° `i`. */
function recipient(i: number): string {
  return String(100000000000000000n + BigInt(i));
}

test("takeSendCodeSlot_globalQuotaExhausted_refusedForNewRecipient", () => {
  for (let i = 0; i < SEND_CODE_PER_MINUTE; i++) { takeSendCodeSlot(recipient(i), T0); }
  assert.equal(takeSendCodeSlot(recipient(SEND_CODE_PER_MINUTE), T0).allowed, false);
  assert.equal(takeSendCodeSlot(recipient(SEND_CODE_PER_MINUTE), T0 + 60 * 1000).allowed, true, "minute écoulée : rouvert");
});

test("takeSendCodeSlot_recipientRefused_refundsGlobal", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT, T0);
  for (let i = 0; i < SEND_CODE_PER_MINUTE * 2; i++) { takeSendCodeSlot(ACCOUNT, T0); }
  for (let i = 0; i < SEND_CODE_PER_MINUTE - SEND_CODE_PER_ACCOUNT; i++) {
    assert.equal(takeSendCodeSlot(recipient(i), T0).allowed, true, `destinataire ${i}`);
  }
});

test("takeSendCodeSlot_refund_restoresRecipientPlace", () => {
  useSends(ACCOUNT, SEND_CODE_PER_ACCOUNT - 1, T0);
  const last = takeSendCodeSlot(ACCOUNT, T0);
  assert.equal(last.allowed, true);
  if (last.allowed) { last.refund(); last.refund(); }
  assert.equal(takeSendCodeSlot(ACCOUNT, T0).allowed, true, "la place rendue resservit");
  assert.equal(takeSendCodeSlot(ACCOUNT, T0).allowed, false, "un second rendu ne compte pas");
});

test("takeSendCodeSlot_refund_keepsGlobalPlaceTaken", () => {
  for (let i = 0; i < SEND_CODE_PER_MINUTE - 1; i++) { takeSendCodeSlot(recipient(i), T0); }
  const last = takeSendCodeSlot(ACCOUNT, T0);
  if (last.allowed) { last.refund(); }
  assert.equal(takeSendCodeSlot(recipient(SEND_CODE_PER_MINUTE), T0).allowed, false);
});

test("gatewayBudgets_homePlusPartner_belowShardLimit", () => {
  assert.ok(GATEWAY_HOME_SEARCHES_PER_MINUTE + GATEWAY_PARTNER_SEARCHES_PER_MINUTE < 120);
});

test("takeGatewayHomeSearches_exactlyRemaining_allowed", () => {
  takeGatewayHomeSearches(GATEWAY_HOME_SEARCHES_PER_MINUTE - 3, T0);
  assert.equal(takeGatewayHomeSearches(3, T0), true);
});

test("takeGatewayHomeSearches_oneShort_refusedAndRefundsTaken", () => {
  takeGatewayHomeSearches(GATEWAY_HOME_SEARCHES_PER_MINUTE - 2, T0);
  assert.equal(takeGatewayHomeSearches(3, T0), false);
  // Toutes ou aucune : les deux places prises avant le refus sont rendues.
  assert.equal(takeGatewayHomeSearches(2, T0), true);
});

test("takeGatewayHomeSearches_afterMinute_allowedAgain", () => {
  takeGatewayHomeSearches(GATEWAY_HOME_SEARCHES_PER_MINUTE, T0);
  assert.equal(takeGatewayHomeSearches(1, T0 + 60 * 1000), true);
});

test("takeGatewayPartnerSearches_onePastLimit_refused", () => {
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, T0);
  assert.equal(takeGatewayPartnerSearches(1, T0), false);
});

test("takeGatewayPartnerSearches_countWithinBudget_allowed", () => {
  assert.equal(takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE - 1, T0), true);
});

test("takeGatewayPartnerSearches_countPastRemaining_refusedAndTakesNothing", () => {
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE - 2, T0);
  assert.equal(takeGatewayPartnerSearches(3, T0), false);
  // Toutes ou aucune : les deux places restantes sont toujours libres.
  assert.equal(takeGatewayPartnerSearches(2, T0), true);
});

test("takeGatewayPartnerSearches_aboveCapacityEmptyWindow_allowedOncePerMinute", () => {
  assert.equal(takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE + 15, T0), true);
  assert.equal(takeGatewayPartnerSearches(1, T0 + 1000), false);
});

test("takeGatewayPartnerSearches_afterMinute_allowedAgain", () => {
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, T0);
  assert.equal(takeGatewayPartnerSearches(1, T0 + 60 * 1000), true);
});

test("takeGatewayPartnerSearches_clockStepsBack_expiredPlacesStillFreed", () => {
  // L'horloge recule de 2 s entre deux réservations : les places les plus
  // anciennes, prises « après » les autres, expirent quand même à leur heure.
  takeGatewayPartnerSearches(10, T0);
  takeGatewayPartnerSearches(10, T0 - 2000);
  assert.equal(takeGatewayPartnerSearches(11, T0 + 59_000), true);
});

test("takeGatewayPartnerSearches_clockStepsBackFar_futurePlacesForgotten", () => {
  // L'horloge recule de 10 minutes : les places datées « après » maintenant
  // ne gardent pas la fenêtre pleine pendant tout le recul.
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, T0);
  assert.equal(takeGatewayPartnerSearches(1, T0 - 10 * 60 * 1000), true);
});

test("gatewayBudgets_partnerExhausted_homeUnaffected", () => {
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, T0);
  assert.equal(takeGatewayHomeSearches(1, T0), true);
});

test("resetAuthQuotas_afterExhaustion_bothBudgetsRestored", () => {
  takeGatewayHomeSearches(GATEWAY_HOME_SEARCHES_PER_MINUTE, T0);
  takeGatewayPartnerSearches(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, T0);
  resetAuthQuotas();
  assert.equal(takeGatewayHomeSearches(1, T0), true);
  assert.equal(takeGatewayPartnerSearches(1, T0), true);
});

test("takeSendCodeSlot_manyRecipients_trackedBoundedByGlobal", () => {
  for (let i = 0; i < SEND_CODE_PER_MINUTE * 3; i++) { takeSendCodeSlot(recipient(i), T0); }
  assert.equal(trackedSendCodeRecipients(), SEND_CODE_PER_MINUTE);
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

test("isLegacyLoginCode_sixDigits_true", () => {
  assert.equal(isLegacyLoginCode("042137"), true);
});

test("isLegacyLoginCode_eightCharBase32_false", () => {
  assert.equal(isLegacyLoginCode("7K3QX9MD"), false);
});

test("sendCodePerAccount_declaredValue_matchesPublishedPolicy", () => {
  // La politique du bot (site, `BOT_LOGIN_CODES_PER_RECIPIENT`) annonce dix codes par quart d'heure.
  assert.equal(SEND_CODE_PER_ACCOUNT, 10);
  assert.equal(SEND_CODE_WINDOW_MS, 15 * 60 * 1000);
});
