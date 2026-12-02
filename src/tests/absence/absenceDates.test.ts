import test from "node:test";
import assert from "node:assert/strict";

import {
  addDays,
  MAX_ABSENCE_DAYS,
  parseAbsenceInput,
  parseAbsenceRangeInput,
  parseFrenchDate,
  parisDateString,
  toFrenchDate,
} from "../../absence/absenceDates.js";

test("parseFrenchDate accepte un vrai jour et rend AAAA-MM-JJ", () => {
  assert.equal(parseFrenchDate("24/12/2025"), "2025-12-24");
  assert.equal(parseFrenchDate(" 01/02/2026 "), "2026-02-01");
});

test("parseFrenchDate refuse une forme ou un jour invalide", () => {
  assert.equal(parseFrenchDate("2025-12-24"), null);
  assert.equal(parseFrenchDate("24/12/25"), null);
  assert.equal(parseFrenchDate("31/02/2026"), null);
  assert.equal(parseFrenchDate("00/01/2026"), null);
  assert.equal(parseFrenchDate("1/1/2026"), null);
});

test("addDays franchit les mois et les années (UTC)", () => {
  assert.equal(addDays("2025-12-31", 1), "2026-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(addDays("2024-02-28", 1), "2024-02-29");
});

test("toFrenchDate affiche JJ/MM/AAAA", () => {
  assert.equal(toFrenchDate("2025-12-24"), "24/12/2025");
});

test("parisDateString rend le jour civil parisien", () => {
  // 31/12/2025 22:30 UTC = déjà le 31 à Paris (UTC+1 l'hiver).
  assert.equal(parisDateString(new Date("2025-12-31T22:30:00Z")), "2025-12-31");
  // 31/12/2025 23:30 UTC = 01/01/2026 00:30 à Paris.
  assert.equal(parisDateString(new Date("2025-12-31T23:30:00Z")), "2026-01-01");
});

test("parseAbsenceInput calcule la plage, bornes incluses", () => {
  const result = parseAbsenceInput("10/12/2025", 3, "2025-12-01");
  assert.deepEqual(result, { ok: true, start: "2025-12-10", end: "2025-12-12" });
});

test("parseAbsenceInput : un jour d'absence donne fin = début", () => {
  const result = parseAbsenceInput("10/12/2025", 1, "2025-12-01");
  assert.deepEqual(result, { ok: true, start: "2025-12-10", end: "2025-12-10" });
});

test("parseAbsenceInput accepte une absence en cours (début passé, fin future)", () => {
  const result = parseAbsenceInput("08/12/2025", 5, "2025-12-10");
  assert.deepEqual(result, { ok: true, start: "2025-12-08", end: "2025-12-12" });
});

test("parseAbsenceInput refuse une date illisible", () => {
  const result = parseAbsenceInput("32/13/2025", 3, "2025-12-01");
  assert.equal(result.ok, false);
});

test("parseAbsenceInput refuse un nombre de jours hors borne", () => {
  assert.equal(parseAbsenceInput("10/12/2025", 0, "2025-12-01").ok, false);
  assert.equal(parseAbsenceInput("10/12/2025", MAX_ABSENCE_DAYS + 1, "2025-12-01").ok, false);
  assert.equal(parseAbsenceInput("10/12/2025", 1.5, "2025-12-01").ok, false);
});

test("parseAbsenceInput refuse une absence entièrement passée", () => {
  const result = parseAbsenceInput("01/12/2025", 3, "2025-12-10");
  assert.equal(result.ok, false);
});

test("parseAbsenceInput refuse un début à plus d'un an", () => {
  const result = parseAbsenceInput("02/12/2027", 3, "2025-12-01");
  assert.equal(result.ok, false);
});

test("parseAbsenceInput accepte un début à moins d'un an", () => {
  const result = parseAbsenceInput("01/06/2026", 3, "2025-12-01");
  assert.equal(result.ok, true);
});

test("parseAbsenceRangeInput rend la plage, bornes incluses", () => {
  assert.deepEqual(parseAbsenceRangeInput("10/12/2025", "12/12/2025", "2025-12-01"),
    { ok: true, start: "2025-12-10", end: "2025-12-12" });
});

test("parseAbsenceRangeInput : fin = début donne un jour d'absence", () => {
  assert.deepEqual(parseAbsenceRangeInput("10/12/2025", "10/12/2025", "2025-12-01"),
    { ok: true, start: "2025-12-10", end: "2025-12-10" });
});

test("parseAbsenceRangeInput équivaut à parseAbsenceInput pour la même plage", () => {
  assert.deepEqual(parseAbsenceRangeInput("08/12/2025", "12/12/2025", "2025-12-10"),
    parseAbsenceInput("08/12/2025", 5, "2025-12-10"));
});

test("parseAbsenceRangeInput refuse une date illisible", () => {
  assert.equal(parseAbsenceRangeInput("32/13/2025", "12/12/2025", "2025-12-01").ok, false);
  assert.equal(parseAbsenceRangeInput("10/12/2025", "31/02/2026", "2025-12-01").ok, false);
});

test("parseAbsenceRangeInput refuse une fin avant le début", () => {
  assert.equal(parseAbsenceRangeInput("10/12/2025", "09/12/2025", "2025-12-01").ok, false);
});

test("parseAbsenceRangeInput borne la durée à MAX_ABSENCE_DAYS jours", () => {
  const maxEnd = toFrenchDate(addDays("2025-12-10", MAX_ABSENCE_DAYS - 1));
  const tooFar = toFrenchDate(addDays("2025-12-10", MAX_ABSENCE_DAYS));
  assert.equal(parseAbsenceRangeInput("10/12/2025", maxEnd, "2025-12-01").ok, true);
  assert.equal(parseAbsenceRangeInput("10/12/2025", tooFar, "2025-12-01").ok, false);
});

test("parseAbsenceRangeInput refuse une absence passée ou un début à plus d'un an", () => {
  assert.equal(parseAbsenceRangeInput("01/12/2025", "03/12/2025", "2025-12-10").ok, false);
  assert.equal(parseAbsenceRangeInput("02/12/2027", "04/12/2027", "2025-12-01").ok, false);
});
