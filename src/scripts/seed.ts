import "dotenv/config";

import { seedAdmins } from "../aPrivilege/seeder";
import { seedBanners } from "../aPrivilege/bannerSeeder";
import { seedCatalog } from "../aPrivilege/catalogSeeder";
import { describeDatabase, getDatabaseUrl, getDbTarget } from "../config/database";
import { closeDatabase, openDatabase } from "../config/dbConnection";

/**
 * `npm run db:seed` — admin accounts (from SEED_* env vars), the demo
 * catalogue and, outside production, starter banners. Idempotent: existing
 * documents are left alone.
 */
const main = async () => {
  const target = getDbTarget();
  console.log(`Seeding [${target}] ${describeDatabase(getDatabaseUrl())}`);
  // Seeding writes admin accounts, so production needs an explicit yes.
  if (target === "production" && process.env.CONFIRM_PRODUCTION_SEED !== "yes") {
    throw new Error("Refusing to seed production. Re-run with CONFIRM_PRODUCTION_SEED=yes");
  }
  await openDatabase();
  console.log("Admins:", await seedAdmins());
  console.log("Catalogue:", await seedCatalog());
  // Shoppers see banners as offers, so production's come from an admin, not a seed.
  if (target !== "production") console.log("Banners:", await seedBanners());
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase());
