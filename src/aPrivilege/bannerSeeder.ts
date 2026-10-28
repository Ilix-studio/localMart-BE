import Banner from "../models/Banner";
import { createBannerSchema } from "../validators/banner.validator";

/**
 * Starter home-screen banners, drawn by the apps (a theme and an icon set)
 * because there are no photographs yet. Admins replace or hide them in the
 * admin app. Fixed ids keep the seed idempotent: a banner already there, even
 * one an admin edited, is left alone, and one an admin deleted comes back on
 * the next seed.
 */
const BANNERS = [
  {
    id: "0b6f1d2e-5c1a-4f3e-9a10-1f2b3c4d5e01",
    title: "Fresh from local farms",
    description: "Vegetables, fruit and greens from growers near you, delivered today.",
    offerText: "Farm fresh",
    design: { theme: "forest", art: "produce" },
    position: 10,
  },
  {
    id: "0b6f1d2e-5c1a-4f3e-9a10-1f2b3c4d5e02",
    title: "Milk, eggs & bread by breakfast",
    description: "Daily essentials from the shops around the corner.",
    offerText: "Daily essentials",
    design: { theme: "mango", art: "dairy" },
    position: 20,
  },
  {
    id: "0b6f1d2e-5c1a-4f3e-9a10-1f2b3c4d5e03",
    title: "Fresh fish & meat",
    description: "Rohu, desi chicken and more from local sellers.",
    design: { theme: "clay", art: "fish-meat" },
    position: 30,
  },
  {
    id: "0b6f1d2e-5c1a-4f3e-9a10-1f2b3c4d5e04",
    title: "Medicines from nearby pharmacies",
    description: "Order from pharmacies near you and get them at your door.",
    design: { theme: "sky", art: "pharmacy" },
    position: 40,
  },
];

export interface BannerSeedResult {
  created: number;
  existing: number;
}

export const seedBanners = async (): Promise<BannerSeedResult> => {
  let created = 0;
  let existing = 0;
  for (const { id, ...fields } of BANNERS) {
    if (await Banner.exists({ _id: id })) {
      existing++;
      continue;
    }
    // Through the API's own rules, so a seed row can't be one the apps can't draw.
    const banner = createBannerSchema.parse(fields);
    await Banner.create({ _id: id, ...banner });
    created++;
  }
  return { created, existing };
};
