/**
 * Claude-written banner drafts and the festival templates. Claude is a fake
 * HTTP server here (ANTHROPIC_BASE_URL), so no test calls the real API or
 * needs a key.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import Banner from "../src/models/Banner";
import { createBannerSchema } from "../src/validators/banner.validator";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeAdmin, makeCustomer, resetDatabase } from "./helpers/db";

/** What the fake Claude answers next, and the last request it got. */
let reply: { status: number; body: unknown };
let lastRequest: { headers: Record<string, string | string[] | undefined>; body: any } | undefined;
let fakeClaude: Server;
let api: Api;

/** A Messages API reply whose text is `output` as JSON. */
const claudeSays = (output: unknown, stop_reason = "end_turn") => ({
  status: 200,
  body: {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }],
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

const savedEnv = { ...process.env };

before(async () => {
  await connect();
  fakeClaude = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      lastRequest = { headers: req.headers, body: JSON.parse(raw || "{}") };
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => fakeClaude.listen(0, "127.0.0.1", resolve));
  api = await startApp();
});

after(async () => {
  await api.close();
  await new Promise((resolve) => fakeClaude.close(resolve));
  await disconnect();
});

beforeEach(async () => {
  await resetDatabase();
  lastRequest = undefined;
  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(fakeClaude.address() as AddressInfo).port}`;
  delete process.env.ANTHROPIC_MODEL;
});

afterEach(() => {
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const diwaliDraft = {
  title: "Diwali sweets, delivered",
  description: "Kaju katli, laddoos and dry fruit boxes from shops near you.",
  offerText: "",
  theme: "night",
  art: "sweets",
};

describe("GET /api/banners/festivals", () => {
  it("is for admins only", async () => {
    const customer = await makeCustomer();
    assert.equal((await api.call("GET", "/banners/festivals")).status, 401);
    assert.equal((await api.call("GET", "/banners/festivals", { token: customer.token })).status, 403);
  });

  it("lists festivals whose ready-made banners the API would accept", async () => {
    const admin = await makeAdmin();

    const r = await api.call("GET", "/banners/festivals", { token: admin.token });

    assert.equal(r.status, 200);
    const festivals = r.body.data as {
      key: string;
      months: number[];
      banner: Record<string, unknown>;
    }[];
    assert.ok(festivals.length >= 40, `only ${festivals.length} festivals`);
    assert.equal(new Set(festivals.map((f) => f.key)).size, festivals.length, "keys repeat");
    for (const f of festivals) {
      assert.ok(f.months.length > 0 && f.months.every((m) => m >= 1 && m <= 12), f.key);
      const parsed = createBannerSchema.safeParse(f.banner);
      assert.ok(parsed.success, `${f.key}: ${parsed.error?.message}`);
    }
    for (const key of ["diwali", "durga-puja", "rongali-bihu", "magh-bihu", "kati-bihu", "eid-ul-fitr", "christmas"]) {
      assert.ok(festivals.some((f) => f.key === key), `missing ${key}`);
    }
  });
});

describe("POST /api/banners/generate", () => {
  it("is for admins only, and checks the request before calling Claude", async () => {
    const customer = await makeCustomer();
    const admin = await makeAdmin();
    reply = claudeSays(diwaliDraft);

    assert.equal((await api.call("POST", "/banners/generate", { body: { prompt: "Hi" } })).status, 401);
    assert.equal(
      (await api.call("POST", "/banners/generate", { token: customer.token, body: { prompt: "Hi" } })).status,
      403,
    );
    for (const body of [
      {},
      { prompt: "   " },
      { prompt: "x".repeat(1001) },
      { prompt: "Diwali", festival: "not-a-festival" },
      { prompt: "Diwali", draft: { design: { theme: "neon", art: "diya" } } },
    ]) {
      const r = await api.call("POST", "/banners/generate", { token: admin.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(lastRequest, undefined, "Claude was called");
  });

  it("answers 503 when no ANTHROPIC_API_KEY is set", async () => {
    const admin = await makeAdmin();
    delete process.env.ANTHROPIC_API_KEY;

    const r = await api.call("POST", "/banners/generate", { token: admin.token, body: { prompt: "Diwali" } });

    assert.equal(r.status, 503);
    assert.equal(r.body.code, "UNAVAILABLE");
    assert.equal(lastRequest, undefined);
  });

  it("sends the festival, the current banner and the request, and returns a draft without saving it", async () => {
    const admin = await makeAdmin();
    reply = claudeSays(diwaliDraft);

    const r = await api.call("POST", "/banners/generate", {
      token: admin.token,
      body: {
        prompt: "Make it about sweets",
        festival: "diwali",
        draft: { title: "Happy Diwali", description: "", design: { theme: "night", art: "diya" } },
      },
    });

    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, {
      title: diwaliDraft.title,
      description: diwaliDraft.description,
      design: { theme: "night", art: "sweets" },
    });
    assert.equal(await Banner.countDocuments(), 0);

    assert.ok(lastRequest);
    assert.equal(lastRequest.headers.authorization, "Bearer test-key");
    assert.equal(lastRequest.body.model, "claude-opus-5-5");
    assert.equal(lastRequest.body.output_config.format.type, "json_schema");
    assert.match(lastRequest.body.system, /Local Mart/);
    const userTurn: string = lastRequest.body.messages[0].content;
    assert.match(userTurn, /Occasion: Diwali/);
    assert.match(userTurn, /People buy: Diyas/);
    assert.match(userTurn, /"title": "Happy Diwali"/);
    assert.doesNotMatch(userTurn, /"description"/, "a blank field was sent as current");
    assert.match(userTurn, /<request>\nMake it about sweets\n<\/request>/);
  });

  it("uses ANTHROPIC_MODEL when set", async () => {
    const admin = await makeAdmin();
    process.env.ANTHROPIC_MODEL = "claude-sonnet-5-5";
    reply = claudeSays(diwaliDraft);

    await api.call("POST", "/banners/generate", { token: admin.token, body: { prompt: "Diwali" } });

    assert.equal(lastRequest?.body.model, "claude-sonnet-5-5");
  });

  it("answers 502 for a reply that isn't a banner the apps can draw", async () => {
    const admin = await makeAdmin();
    for (const output of [
      { ...diwaliDraft, theme: "neon" },
      { ...diwaliDraft, title: "x".repeat(121) },
      { ...diwaliDraft, title: "  " },
      "Here is your banner!",
    ]) {
      reply = claudeSays(output);
      const r = await api.call("POST", "/banners/generate", { token: admin.token, body: { prompt: "Diwali" } });
      assert.equal(r.status, 502, JSON.stringify(output));
    }
  });

  it("answers 422 when Claude declines", async () => {
    const admin = await makeAdmin();
    reply = claudeSays("I can't help with that.", "refusal");

    const r = await api.call("POST", "/banners/generate", { token: admin.token, body: { prompt: "Diwali" } });

    assert.equal(r.status, 422);
  });

  it("passes on Claude API failures as 503 (bad key) or 502", async () => {
    const admin = await makeAdmin();
    const apiError = (status: number) => ({
      status,
      body: { type: "error", error: { type: "error", message: "nope" } },
    });

    reply = apiError(401);
    const badKey = await api.call("POST", "/banners/generate", { token: admin.token, body: { prompt: "Diwali" } });
    assert.equal(badKey.status, 503);
    assert.match(badKey.body.message, /ANTHROPIC_API_KEY/);

    reply = apiError(400);
    const bad = await api.call("POST", "/banners/generate", { token: admin.token, body: { prompt: "Diwali" } });
    assert.equal(bad.status, 502);
  });
});
