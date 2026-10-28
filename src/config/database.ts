import dotenv from "dotenv";

dotenv.config();

export type DbTarget = "local" | "production";

/**
 * Which database this process talks to.
 *
 * `DB_TARGET=local|production` picks explicitly. Without it, `NODE_ENV=production`
 * means production and anything else means local, so a deployed server needs no
 * extra setting and a laptop never ends up on production by accident.
 */
export const getDbTarget = (): DbTarget => {
  const explicit = process.env.DB_TARGET?.trim().toLowerCase();
  if (explicit === "local" || explicit === "production") return explicit;
  if (explicit) {
    throw new Error(`DB_TARGET must be "local" or "production", got "${explicit}"`);
  }
  return process.env.NODE_ENV === "production" ? "production" : "local";
};

const isLocalHost = (url: string): boolean => {
  try {
    const { hostname } = new URL(url);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
};

/**
 * The MongoDB connection string for the active target.
 *
 *   local       MONGODB_URI_LOCAL       (falls back to MONGODB_URI)
 *   production  MONGODB_URI_PRODUCTION  (falls back to MONGODB_URI)
 *
 * The plain MONGODB_URI fallback is what a host such as Cloud Run sets.
 * Production never accepts a localhost URL: a laptop whose MONGODB_URI still
 * points at the local container must fail loudly rather than "seed
 * production" into the wrong database.
 */
export const getDatabaseUrl = (target: DbTarget = getDbTarget()): string => {
  const url =
    target === "production"
      ? (process.env.MONGODB_URI_PRODUCTION ?? process.env.MONGODB_URI)
      : (process.env.MONGODB_URI_LOCAL ?? process.env.MONGODB_URI);

  if (!url) {
    const name = target === "production" ? "MONGODB_URI_PRODUCTION" : "MONGODB_URI_LOCAL";
    throw new Error(`No database URL for target "${target}". Set ${name} (or MONGODB_URI).`);
  }
  if (target === "production" && isLocalHost(url)) {
    throw new Error(
      'DB_TARGET is "production" but the database URL points at localhost. ' +
        "Set MONGODB_URI_PRODUCTION to the hosted database (MongoDB Atlas).",
    );
  }
  return url;
};

/** Host and database name only — safe to log, never includes credentials. */
export const describeDatabase = (url: string = getDatabaseUrl()): string => {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return "(unparseable url)";
  }
};
