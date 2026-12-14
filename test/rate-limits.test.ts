import "./helpers/env";

// The limits are read when the module loads, so they are set first (small, to hit them quickly).
process.env.RATE_LIMIT_USER_MAX = "5";
process.env.RATE_LIMIT_AUTH_MAX = "3";
process.env.RATE_LIMIT_ANON_MAX = "2";

import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";

import express from "express";

import { actorRateLimit } from "../src/config/rateLimits";
import { ROLES } from "../src/types/auth.types";
import { generateToken } from "../src/utils/jwt";

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use("/api/drivers", actorRateLimit, (_req, res) => void res.json({ ok: true }));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/drivers`;
});
after(() => void server.close());

const get = (path: string, token?: string, method = "GET") =>
  fetch(base + path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
const tokenFor = (id: string) => generateToken({ id, role: ROLES.DRIVER });

describe("rate limits", () => {
  it("count each signed-in user separately, even from one IP", async () => {
    const a = tokenFor("driver-a");
    const b = tokenFor("driver-b");
    for (let i = 0; i < 5; i++) assert.equal((await get("/me/deliveries", a)).status, 200);
    const blocked = await get("/me/deliveries", a);
    assert.equal(blocked.status, 429);
    // Driver B, same IP, is unaffected.
    assert.equal((await get("/me/deliveries", b)).status, 200);
  });

  it("answer 429 with Retry-After and a stable error code", async () => {
    const t = tokenFor("driver-c");
    for (let i = 0; i < 5; i++) await get("/me/deliveries", t);
    const res = await get("/me/deliveries", t);
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
    assert.equal((await res.json()).code, "RATE_LIMITED");
  });

  it("keep credential routes strict per IP", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await get("/login", undefined, "POST")).status);
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  });

  it("cap callers with no valid token, and leave the heartbeat to its own limiter", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await get("/me/deliveries")).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    // The heartbeat path is skipped here; the route mounts heartbeatLimiter itself.
    assert.equal((await get("/me/heartbeat", tokenFor("driver-d"), "POST")).status, 200);
  });
});
