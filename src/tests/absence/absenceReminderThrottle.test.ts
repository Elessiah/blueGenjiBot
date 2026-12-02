import test from "node:test";
import assert from "node:assert/strict";

import { pickRemindable } from "../../absence/absenceReminderThrottle.js";

test("premier rappel autorisé, répétition dans la fenêtre refusée", () => {
  const state = new Map<string, number>();
  const opts = { state, windowMs: 1000, maxEntries: 100 };
  assert.deepEqual(pickRemindable("chan", ["alice"], 0, opts), ["alice"]);
  // 500 ms plus tard, même salon/absent : étouffé.
  assert.deepEqual(pickRemindable("chan", ["alice"], 500, opts), []);
});

test("rappel de nouveau autorisé une fois la fenêtre écoulée", () => {
  const state = new Map<string, number>();
  const opts = { state, windowMs: 1000, maxEntries: 100 };
  assert.deepEqual(pickRemindable("chan", ["alice"], 0, opts), ["alice"]);
  assert.deepEqual(pickRemindable("chan", ["alice"], 1500, opts), ["alice"]);
});

test("la fenêtre est par salon : un autre salon n'est pas étouffé", () => {
  const state = new Map<string, number>();
  const opts = { state, windowMs: 1000, maxEntries: 100 };
  pickRemindable("chan-A", ["alice"], 0, opts);
  assert.deepEqual(pickRemindable("chan-B", ["alice"], 100, opts), ["alice"]);
});

test("plusieurs absents : chacun suivi séparément", () => {
  const state = new Map<string, number>();
  const opts = { state, windowMs: 1000, maxEntries: 100 };
  assert.deepEqual(pickRemindable("chan", ["alice", "bob"], 0, opts), ["alice", "bob"]);
  assert.deepEqual(pickRemindable("chan", ["alice", "bob"], 200, opts), []);
});

test("l'état est borné : au-delà du plafond, les clés les plus anciennes partent", () => {
  const state = new Map<string, number>();
  const opts = { state, windowMs: 1_000_000, maxEntries: 2 };
  pickRemindable("chan", ["u1"], 10, opts);
  pickRemindable("chan", ["u2"], 20, opts);
  pickRemindable("chan", ["u3"], 30, opts);
  assert.equal(state.size, 2);
  // La plus ancienne (u1) a été chassée ; u2/u3 restent.
  assert.equal(state.has("chan:u1"), false);
  assert.equal(state.has("chan:u2"), true);
  assert.equal(state.has("chan:u3"), true);
});
