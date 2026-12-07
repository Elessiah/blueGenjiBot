import test from "node:test";
import assert from "node:assert/strict";
import { BDD_RESTORING_ERROR, isBddRestoringError } from "../../bdd/restoringError.js";

test("isBddRestoringError_restoreError_returnsTrue", () => {
  assert.equal(isBddRestoringError(new Error(BDD_RESTORING_ERROR)), true);
});

test("isBddRestoringError_otherError_returnsFalse", () => {
  assert.equal(isBddRestoringError(new Error("boum")), false);
});

test("isBddRestoringError_nonError_returnsFalse", () => {
  assert.equal(isBddRestoringError(BDD_RESTORING_ERROR), false);
});
