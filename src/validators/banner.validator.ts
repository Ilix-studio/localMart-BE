import { z } from "zod";

import { FESTIVAL_KEYS } from "../data/festivals";
import { optionalParam, pagination, text } from "./common.validator";

/** Most banners one list page carries. The home screen shows a handful. */
export const MAX_BANNERS_PAGE = 50;

/**
 * The picture's address. Only http(s): the customer app and the admin app put
 * it straight into an image tag.
 */
const imageUrl = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url({ protocol: /^https?$/, message: "Use an http(s) image URL" }));

/** A colour, "#RRGGBB": a picture's own (read from it by the admin app), or one the admin chose. */
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #E9D8C1");

/**
 * Colour themes for a designed banner. The customer and admin apps hold the
 * colours for each (CustomerApp `bannerThemes`, localMart-Admin
 * `src/lib/banner-design.ts`), and fall back to the first for a key they
 * don't know yet.
 */
export const BANNER_THEMES = [
  "forest",
  "mango",
  "berry",
  "sky",
  "clay",
  "night",
  "saffron",
  "crimson",
  "peacock",
  "rose",
  "royal",
] as const;

/** The icon sets a designed banner draws: kinds of shopping, then occasions. */
export const BANNER_ARTS = [
  "produce",
  "dairy",
  "fish-meat",
  "snacks",
  "pharmacy",
  "festive",
  "delivery",
  "shops",
  "offers",
  "diya",
  "colours",
  "moon",
  "harvest",
  "flowers",
  "puja",
  "christmas",
  "rakhi",
  "sweets",
  "music",
  "sun",
  "flag",
  "prosperity",
  "feather",
  "new-year",
] as const;

export type BannerTheme = (typeof BANNER_THEMES)[number];
export type BannerArt = (typeof BANNER_ARTS)[number];

/**
 * A banner drawn in code instead of a picture: a closed set of choices, so a
 * generator (an admin today, the Claude API later) can't send anything the
 * apps can't draw.
 */
const bannerDesign = z.strictObject({
  theme: z.enum(BANNER_THEMES),
  art: z.enum(BANNER_ARTS),
});

/**
 * What an admin may set on a banner. An allowlist, so the id and timestamps
 * can't be written. Null clears an optional field.
 */
const bannerFields = {
  image: imageUrl.nullable(),
  color: hexColor.nullable(),
  design: bannerDesign.nullable(),
  title: text(120),
  description: text(500).nullable(),
  offerText: text(60).nullable(),
  /** The admin's colours for the title, description and button; null is automatic. */
  titleColor: hexColor.nullable(),
  descriptionColor: hexColor.nullable(),
  buttonColor: hexColor.nullable(),
  /** Lower shows first on the home screen. */
  position: z.number().int().min(0).max(10_000),
  isActive: z.boolean(),
};

export const bannerParams = z.object({ bannerId: z.uuid("Not a banner id") });

const PICTURE_OR_DESIGN = "Give the banner a picture or a design, not both";
const COLOR_NEEDS_PICTURE = "The colour comes from the picture: send it with one, not with a design";

export const createBannerSchema = z
  .object(bannerFields)
  .partial()
  .required({ title: true })
  .refine((b) => !b.image !== !b.design, { message: PICTURE_OR_DESIGN, path: ["image"] })
  .refine((b) => !b.color || Boolean(b.image), { message: COLOR_NEEDS_PICTURE, path: ["color"] });

/**
 * Switching between a picture and a design sends the new one and null for the
 * other; the service checks the result still has exactly one.
 */
export const updateBannerSchema = z
  .object(bannerFields)
  .partial()
  .refine((fields) => Object.keys(fields).length > 0, {
    message: "Send at least one field to change",
  })
  .refine((b) => !(b.image && b.design), { message: PICTURE_OR_DESIGN, path: ["image"] })
  .refine((b) => !(b.color && b.design), { message: COLOR_NEEDS_PICTURE, path: ["color"] });

/** The shopper's list: active banners only, so nothing to filter by. */
export const listBannersQuery = z.object(pagination(MAX_BANNERS_PAGE));

/** The admin's list: every banner, or only the shown (`true`) or hidden (`false`) ones. */
export const adminBannersQuery = z.object({
  isActive: optionalParam(z.enum(["true", "false"]).transform((v) => v === "true")),
  ...pagination(MAX_BANNERS_PAGE),
});

/**
 * POST /api/banners/generate: Claude writes a draft from the admin's request,
 * optionally for a festival (GET /api/banners/festivals) and from the banner
 * as it stands. Nothing is saved; the admin saves the draft as usual.
 */
export const generateBannerSchema = z.strictObject({
  prompt: text(1000),
  festival: z.enum(FESTIVAL_KEYS, { message: "Not a festival from GET /api/banners/festivals" }).optional(),
  /** The admin's form as it stands, so Claude changes it rather than starting over. Fields may be blank. */
  draft: z
    .strictObject({
      title: z.string().trim().max(120),
      description: z.string().trim().max(500),
      offerText: z.string().trim().max(60),
      design: bannerDesign,
    })
    .partial()
    .optional(),
});

export type BannerDesign = z.output<typeof bannerDesign>;
export type GenerateBannerInput = z.output<typeof generateBannerSchema>;
export type CreateBannerInput = z.output<typeof createBannerSchema>;
export type UpdateBannerInput = z.output<typeof updateBannerSchema>;
export type ListBannersQuery = z.output<typeof listBannersQuery>;
export type AdminBannersQuery = z.output<typeof adminBannersQuery>;
