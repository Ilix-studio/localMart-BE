import "./helpers/env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertSafeConfig } from "../src/config/safety";

describe("unsafe configuration", () => {
  it("refuses production with the seed switches on, or with no database", () => {
    assert.throws(() => assertSafeConfig({ NODE_ENV: "production", ALLOW_ADMIN_SEED: "true", MONGODB_URI_PRODUCTION: "x" }), /seed/);
    assert.throws(() => assertSafeConfig({ NODE_ENV: "production" }), /production database/);
  });

  it("starts a clean production configuration", () => {
    assert.deepEqual(assertSafeConfig({ NODE_ENV: "production", MONGODB_URI_PRODUCTION: "x" }), []);
  });
});
