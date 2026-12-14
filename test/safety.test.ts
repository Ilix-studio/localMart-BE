import "./helpers/env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertSafeConfig } from "../src/config/safety";
import { devSkipsApproval } from "../src/types/auth.types";

describe("unsafe configuration", () => {
  it("refuses to start in production with the dev login on", () => {
    assert.throws(() => assertSafeConfig({ NODE_ENV: "production", ALLOW_DEV_LOGIN: "true", MONGODB_URI_PRODUCTION: "x" }), /ALLOW_DEV_LOGIN/);
    assert.throws(() => assertSafeConfig({ DB_TARGET: "production", ALLOW_DEV_LOGIN: "true", MONGODB_URI_PRODUCTION: "x" }), /ALLOW_DEV_LOGIN/);
  });

  it("refuses production with the seed switches on, or with no database", () => {
    assert.throws(() => assertSafeConfig({ NODE_ENV: "production", ALLOW_ADMIN_SEED: "true", MONGODB_URI_PRODUCTION: "x" }), /seed/);
    assert.throws(() => assertSafeConfig({ NODE_ENV: "production" }), /production database/);
  });

  it("starts a clean production configuration, and warns in development", () => {
    assert.deepEqual(assertSafeConfig({ NODE_ENV: "production", MONGODB_URI_PRODUCTION: "x" }), []);
    const warnings = assertSafeConfig({ NODE_ENV: "development", ALLOW_DEV_LOGIN: "true", MONGODB_URI: "x" });
    assert.ok(warnings.some((w) => /shares its database/.test(w)));
  });

  it("lets the approval bypass work only in development with the flag", () => {
    const keep = { env: process.env.NODE_ENV, flag: process.env.ALLOW_DEV_LOGIN };
    try {
      process.env.ALLOW_DEV_LOGIN = "true";
      for (const env of ["production", "test", "staging"]) {
        process.env.NODE_ENV = env;
        assert.equal(devSkipsApproval(), false, env);
      }
      process.env.NODE_ENV = "development";
      assert.equal(devSkipsApproval(), true);
      delete process.env.ALLOW_DEV_LOGIN;
      assert.equal(devSkipsApproval(), false);
    } finally {
      process.env.NODE_ENV = keep.env;
      if (keep.flag === undefined) delete process.env.ALLOW_DEV_LOGIN;
      else process.env.ALLOW_DEV_LOGIN = keep.flag;
    }
  });
});
