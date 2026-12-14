import "./helpers/env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  RESET_CODE_TTL_MS,
  RESET_MAX_ATTEMPTS,
  checkResetCode,
  generateResetCode,
  hashResetCode,
  resetSentTooRecently,
} from "../src/services/passwordReset.service";

const resetFor = (id: string, code: string, over: Partial<{ attempts: number; ageMs: number }> = {}) => {
  const sentAt = new Date(Date.now() - (over.ageMs ?? 0));
  return {
    hash: hashResetCode(id, code),
    expiresAt: new Date(sentAt.getTime() + RESET_CODE_TTL_MS),
    attempts: over.attempts ?? 0,
    sentAt,
  };
};

describe("password reset codes", () => {
  it("are six digits", () => {
    for (let i = 0; i < 200; i++) assert.match(generateResetCode(), /^\d{6}$/);
  });

  it("match only the right code on the right account", () => {
    const reset = resetFor("m1", "042517");
    assert.equal(checkResetCode("m1", "042517", reset), "ok");
    assert.equal(checkResetCode("m1", "042518", reset), "wrong");
    assert.equal(checkResetCode("m2", "042517", reset), "wrong");
    assert.equal(checkResetCode("m1", "042517", null), "none");
  });

  it("expire, and lock after too many wrong guesses even for the right code", () => {
    assert.equal(checkResetCode("m1", "111111", resetFor("m1", "111111", { ageMs: RESET_CODE_TTL_MS + 1000 })), "expired");
    assert.equal(checkResetCode("m1", "111111", resetFor("m1", "111111", { attempts: RESET_MAX_ATTEMPTS })), "locked");
  });

  it("hold back a second code for a minute", () => {
    assert.equal(resetSentTooRecently(resetFor("m1", "1", { ageMs: 10_000 })), true);
    assert.equal(resetSentTooRecently(resetFor("m1", "1", { ageMs: 61_000 })), false);
    assert.equal(resetSentTooRecently(null), false);
  });
});
