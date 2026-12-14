/**
 * Start-up checks for settings that must never be on in production. Throws on a dangerous combination, so the
 * server refuses to boot rather than quietly running with an open door; returns warnings for risky ones.
 */
export const assertSafeConfig = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const production = env.NODE_ENV === "production" || env.DB_TARGET === "production";
  const warnings: string[] = [];

  if (production && env.ALLOW_DEV_LOGIN === "true") {
    throw new Error(
      "Refusing to start: ALLOW_DEV_LOGIN=true in production lets unapproved merchants and drivers trade " +
        "and opens the customer dev sign-in. Remove it from the production environment.",
    );
  }
  if (production && (env.ALLOW_ADMIN_SEED === "true" || env.ALLOW_CATALOG_SEED === "true")) {
    throw new Error("Refusing to start: the seed switches (ALLOW_ADMIN_SEED, ALLOW_CATALOG_SEED) must be off in production.");
  }
  if (production && !env.MONGODB_URI_PRODUCTION && !env.MONGODB_URI) {
    throw new Error("Refusing to start: no production database is configured (MONGODB_URI_PRODUCTION).");
  }

  if (!production && env.ALLOW_DEV_LOGIN === "true" && !env.MONGODB_URI_LOCAL && !env.MONGODB_URI_PRODUCTION) {
    warnings.push(
      "ALLOW_DEV_LOGIN is on and only MONGODB_URI is set, so this development server shares its database " +
        "with production. Set MONGODB_URI_LOCAL to a separate database.",
    );
  }
  if (env.ALLOW_DEV_LOGIN === "true" && !production) {
    warnings.push("ALLOW_DEV_LOGIN is on: unapproved merchants and drivers can trade. Development only.");
  }
  return warnings;
};
