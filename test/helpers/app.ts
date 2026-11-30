import { once } from "node:events";

import app from "../../src/app";

interface CallOptions {
  token?: string;
  body?: unknown;
  /** Sent as-is, for malformed bodies and signed webhook payloads. */
  raw?: string;
  /** A multipart body, for uploads; fetch sets its Content-Type. */
  form?: FormData;
  headers?: Record<string, string>;
}

export interface ApiReply {
  status: number;
  /** The reply's JSON. Tests assert on it field by field. */
  body: any;
  headers: Headers;
}

export interface Api {
  call: (method: string, path: string, options?: CallOptions) => Promise<ApiReply>;
  close: () => Promise<void>;
}

/** Serves the real app (every middleware, route and error handler) on a free port. */
export const startApp = async (): Promise<Api> => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server has no port");
  const base = `http://127.0.0.1:${address.port}/api`;

  const call = async (
    method: string,
    path: string,
    { token, body, raw, form, headers = {} }: CallOptions = {},
  ): Promise<ApiReply> => {
    const sendsBody = body !== undefined || raw !== undefined;
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(sendsBody ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: form ?? raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };

  const close = (): Promise<void> => {
    server.closeAllConnections();
    return new Promise((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  };

  return { call, close };
};
