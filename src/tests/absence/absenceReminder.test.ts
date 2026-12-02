import test from "node:test";
import assert from "node:assert/strict";

import { buildAbsenceReminder, selectTriggeredAbsentees } from "../../absence/absenceReminder.js";

const ABSENT = ["alice", "bob"];

test("une mention directe d'un absent déclenche", () => {
  const triggered = selectTriggeredAbsentees({
    absentUserIds: ABSENT,
    directlyMentioned: new Set(["alice"]),
    mentionedRoleIds: new Set(),
    rolesByAbsentUser: new Map(),
    authorId: "someone",
  });
  assert.deepEqual(triggered, ["alice"]);
});

test("la mention d'un rôle porté par un absent déclenche", () => {
  const triggered = selectTriggeredAbsentees({
    absentUserIds: ABSENT,
    directlyMentioned: new Set(),
    mentionedRoleIds: new Set(["staff"]),
    rolesByAbsentUser: new Map([["bob", new Set(["staff", "membre"])]]),
    authorId: "someone",
  });
  assert.deepEqual(triggered, ["bob"]);
});

test("la mention d'un rôle que l'absent ne porte pas ne déclenche pas", () => {
  const triggered = selectTriggeredAbsentees({
    absentUserIds: ABSENT,
    directlyMentioned: new Set(),
    mentionedRoleIds: new Set(["staff"]),
    rolesByAbsentUser: new Map([["alice", new Set(["membre"])]]),
    authorId: "someone",
  });
  assert.deepEqual(triggered, []);
});

test("sans mention de membre ni de rôle, rien ne déclenche (cas @everyone/@here)", () => {
  const triggered = selectTriggeredAbsentees({
    absentUserIds: ABSENT,
    directlyMentioned: new Set(),
    mentionedRoleIds: new Set(),
    rolesByAbsentUser: new Map(),
    authorId: "someone",
  });
  assert.deepEqual(triggered, []);
});

test("l'auteur du message ne se rappelle jamais sa propre absence", () => {
  const triggered = selectTriggeredAbsentees({
    absentUserIds: ABSENT,
    directlyMentioned: new Set(["alice"]),
    mentionedRoleIds: new Set(["staff"]),
    rolesByAbsentUser: new Map([["alice", new Set(["staff"])]]),
    authorId: "alice",
  });
  assert.deepEqual(triggered, []);
});

test("mention directe + rôle : chaque absent n'apparaît qu'une fois", () => {
  const triggered = selectTriggeredAbsentees({
    absentUserIds: ABSENT,
    directlyMentioned: new Set(["alice"]),
    mentionedRoleIds: new Set(["staff"]),
    rolesByAbsentUser: new Map([
      ["alice", new Set(["staff"])],
      ["bob", new Set(["staff"])],
    ]),
    authorId: "someone",
  });
  assert.deepEqual(triggered.sort(), ["alice", "bob"]);
});

test("buildAbsenceReminder : un seul absent, mention sans ping et date de retour", () => {
  const text = buildAbsenceReminder([{ userId: "alice", endIso: "2025-12-12" }]);
  assert.match(text, /<@alice>/);
  assert.match(text, /12\/12\/2025/);
  assert.match(text, /13\/12\/2025/);
});

test("buildAbsenceReminder : plusieurs absents, une ligne chacun", () => {
  const text = buildAbsenceReminder([
    { userId: "alice", endIso: "2025-12-12" },
    { userId: "bob", endIso: "2025-12-15" },
  ]);
  assert.match(text, /<@alice>/);
  assert.match(text, /<@bob>/);
  assert.equal(text.split("\n").length, 3);
});
