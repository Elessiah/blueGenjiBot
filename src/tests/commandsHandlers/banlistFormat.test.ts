import test from "node:test";
import assert from "node:assert/strict";
import { BANLIST_REASON_MAX, inlineCodeSafe } from "../../commandsHandlers/ban/banlist.js";

test("inlineCodeSafe_backticksAndLineBreaks_neutralized", () => {
  const actual = inlineCodeSafe("triche ```code```\nrécidive", BANLIST_REASON_MAX);

  assert.equal(actual, "triche '''code''' récidive");
});

test("inlineCodeSafe_textOverMax_cutWithEllipsis", () => {
  const actual = inlineCodeSafe("a".repeat(BANLIST_REASON_MAX + 50), BANLIST_REASON_MAX);

  assert.equal(actual.length, BANLIST_REASON_MAX);
  assert.ok(actual.endsWith("…"));
});

test("inlineCodeSafe_textAtMax_keptWhole", () => {
  const text = "b".repeat(BANLIST_REASON_MAX);

  assert.equal(inlineCodeSafe(text, BANLIST_REASON_MAX), text);
});
