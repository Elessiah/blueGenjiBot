import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { reserveStaffDm, resetStaffDmQuotaForTests } from "../../check/staffDmQuota.js";

const HOUR = 60 * 60 * 1000;

beforeEach(() => resetStaffDmQuotaForTests());

test("reserveStaffDm_underLimits_allowed", () => {
  assert.equal(reserveStaffDm("a", 0).allowed, true);
});

test("reserveStaffDm_eleventhDeliveredInHour_refusedWithSentText", () => {
  for (let i = 0; i < 10; i++) reserveStaffDm("a", i);

  const actual = reserveStaffDm("a", 10);

  assert.equal(actual.allowed, false);
  assert.match(actual.allowed ? "" : actual.refusal("fr"), /^Limite de 10 messages par heure atteinte : réessaie dans \d+ min\.$/);
});

test("reserveStaffDm_releasedSends_doNotCountTowardDelivered", () => {
  for (let i = 0; i < 10; i++) {
    const r = reserveStaffDm("a", i);
    if (r.allowed) r.release();
  }

  assert.equal(reserveStaffDm("a", 10).allowed, true);
});

test("reserveStaffDm_twentyFirstAttempt_refusedWithAttemptsText", () => {
  for (let i = 0; i < 20; i++) {
    const r = reserveStaffDm("a", i);
    if (r.allowed) r.release();
  }

  const actual = reserveStaffDm("a", 20);

  assert.equal(actual.allowed, false);
  assert.match(actual.allowed ? "" : actual.refusal("en"), /^Limit of 20 send attempts per hour reached: try again in \d+ min\.$/);
});

test("reserveStaffDm_releaseTwice_refundsOnce", () => {
  const first = reserveStaffDm("a", 0);
  for (let i = 1; i < 10; i++) reserveStaffDm("a", i);
  if (first.allowed) { first.release(); first.release(); }
  reserveStaffDm("a", 10);

  assert.equal(reserveStaffDm("a", 11).allowed, false);
});

test("reserveStaffDm_afterWindow_allowedAgain", () => {
  for (let i = 0; i < 10; i++) reserveStaffDm("a", i);

  assert.equal(reserveStaffDm("a", HOUR + 10).allowed, true);
});
