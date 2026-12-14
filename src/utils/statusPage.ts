import mongoose from "mongoose";

/** Mongoose's connection states, in words. */
const STATES: Record<number, string> = {
  0: "Disconnected",
  1: "Connected",
  2: "Connecting",
  3: "Disconnecting",
};

export interface DatabaseStatus {
  connected: boolean;
  state: string;
  /** The database name (e.g. `localmart`), never the host or credentials. */
  name: string;
}

/** Whether MongoDB can take queries right now. */
export const databaseStatus = (): DatabaseStatus => {
  const state = mongoose.connection.readyState;
  return {
    connected: state === 1,
    state: STATES[state] ?? "Not connected",
    name: mongoose.connection.name ?? "",
  };
};

const formatUptime = (seconds: number): string => {
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
};

/** The page served at `/`: shows the API is up and whether MongoDB is connected. */
export const statusPage = (db: DatabaseStatus): string => {
  const tone = db.connected ? "ok" : "down";
  const env = process.env.NODE_ENV || "development";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Local Mart API</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #10131a; color: #eef2ff; font: 16px system-ui, sans-serif; }
      main { box-sizing: border-box; width: min(36rem, 100%); padding: 2rem 1rem; }
      h1 { margin: 1rem 0 .5rem; }
      p { color: #aeb8cc; line-height: 1.6; }
      a { color: #72e4c2; }
      code { color: #d7def0; }
      .ok { --tone: #72e4c2; }
      .down { --tone: #ff8a8a; }
      .badge { display: inline-flex; align-items: center; gap: .5rem; padding: .35rem .85rem; border-radius: 999px; font-size: .875rem; font-weight: 600; color: var(--tone); background: color-mix(in srgb, var(--tone) 12%, transparent); }
      .dot { flex: none; width: .55rem; height: .55rem; border-radius: 50%; background: var(--tone); }
      .badge.ok .dot { animation: pulse 2s infinite; }
      @keyframes pulse { from { box-shadow: 0 0 0 0 #72e4c299; } to { box-shadow: 0 0 0 .5rem #72e4c200; } }
      @media (prefers-reduced-motion: reduce) { .badge.ok .dot { animation: none; } }
      dl { margin: 1.5rem 0; border: 1px solid #262c3a; border-radius: .75rem; }
      dl div { display: flex; justify-content: space-between; gap: 1rem; padding: .75rem 1rem; }
      dl div + div { border-top: 1px solid #262c3a; }
      dt { color: #aeb8cc; }
      dd { margin: 0; display: flex; align-items: center; gap: .5rem; text-align: right; }
    </style>
  </head>
  <body>
    <main>
      <span class="badge ${tone}"><span class="dot"></span>${db.connected ? "Connected successfully" : "Database unavailable"}</span>
      <h1>Local Mart API</h1>
      <p>${db.connected ? "The API is running and connected to MongoDB." : "The API is running but can't reach MongoDB, so most requests will fail."}</p>
      <dl>
        <div><dt>API</dt><dd class="ok"><span class="dot"></span>Running</dd></div>
        <div><dt>MongoDB</dt><dd class="${tone}"><span class="dot"></span>${db.state}${db.name ? ` · <code>${db.name}</code>` : ""}</dd></div>
        <div><dt>Environment</dt><dd>${env}</dd></div>
        <div><dt>Uptime</dt><dd>${formatUptime(process.uptime())}</dd></div>
      </dl>
      <p><a href="/health">Health</a> · <a href="/ready">Readiness</a></p>
      <p>API routes are available under <code>/api</code>.</p>
    </main>
  </body>
</html>`;
};
