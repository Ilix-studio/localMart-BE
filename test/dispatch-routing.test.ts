import "./helpers/env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OFFER_SECONDS } from "../src/services/dispatch.service";

describe("delivery dispatch", () => {
  it("gives a driver a short, fixed time to answer an offer", () => {
    assert.ok(OFFER_SECONDS >= 10 && OFFER_SECONDS <= 60);
  });
});
