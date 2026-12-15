/**
 * Start-up checks for settings that must never be on in production. Throws on a dangerous combination, so the
 * server refuses to boot rather than quietly running with an open door; returns warnings for risky ones.
 */
export const assertSafeConfig = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const production = env.NODE_ENV === "production" || env.DB_TARGET === "production";
  const warnings: string[] = [];

  if (production && (env.ALLOW_ADMIN_SEED === "true" || env.ALLOW_CATALOG_SEED === "true")) {
    throw new Error("Refusing to start: the seed switches (ALLOW_ADMIN_SEED, ALLOW_CATALOG_SEED) must be off in production.");
  }
  if (production && !env.MONGODB_URI_PRODUCTION && !env.MONGODB_URI) {
    throw new Error("Refusing to start: no production database is configured (MONGODB_URI_PRODUCTION).");
  }

  return warnings;
};
