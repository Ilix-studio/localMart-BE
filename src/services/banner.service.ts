import type { QueryFilter } from "mongoose";

import Banner, { type IBanner } from "../models/Banner";
import { Doc, toRow } from "../models/db";
import { JwtPayload } from "../types/auth.types";
import { PageMeta, pageMeta } from "../utils/apiResponse";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import type {
  AdminBannersQuery,
  BannerDesign,
  CreateBannerInput,
  ListBannersQuery,
  UpdateBannerInput,
} from "../validators/banner.validator";

/** The signed-in admin making a change, for the log. */
type Actor = JwtPayload;

/**
 * Wire shape for a banner. A banner carries either `image` (a picture) or
 * `design` (drawn by the apps). Unset fields are left out rather than sent as null.
 */
export interface BannerDto {
  id: string;
  image?: string;
  /** The picture's colour, "#RRGGBB"; absent for a design or a picture without one. */
  color?: string;
  design?: BannerDesign;
  title: string;
  description?: string;
  offerText?: string;
  /** The admin's colours, "#RRGGBB"; absent means the apps pick. */
  titleColor?: string;
  descriptionColor?: string;
  buttonColor?: string;
  /** Lower shows first. */
  position: number;
  /** False while an admin has it hidden. Shoppers never see these. */
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface BannerPage {
  banners: BannerDto[];
  page: PageMeta;
}

export const toBannerDto = (banner: IBanner): BannerDto => ({
  id: banner.id,
  ...(banner.image ? { image: banner.image } : {}),
  ...(banner.image && banner.color ? { color: banner.color } : {}),
  // Written through the validator, so it has the validator's shape.
  ...(banner.design ? { design: banner.design as BannerDesign } : {}),
  title: banner.title,
  ...(banner.description ? { description: banner.description } : {}),
  ...(banner.offerText ? { offerText: banner.offerText } : {}),
  ...(banner.titleColor ? { titleColor: banner.titleColor } : {}),
  ...(banner.descriptionColor ? { descriptionColor: banner.descriptionColor } : {}),
  ...(banner.buttonColor ? { buttonColor: banner.buttonColor } : {}),
  position: banner.position,
  isActive: banner.isActive,
  createdAt: banner.createdAt,
  updatedAt: banner.updatedAt,
});

const toPage = (
  { rows, total }: { rows: IBanner[]; total: number },
  page: number,
  limit: number,
): BannerPage => ({
  banners: rows.map(toBannerDto),
  page: pageMeta(page, limit, total),
});

/**
 * One page of banners in display order (lowest position first, newest first
 * among equals), and how many match in all.
 */
const findBannerPage = async (
  where: QueryFilter<Doc<IBanner>>,
  page: number,
  limit: number,
): Promise<BannerPage> => {
  const [total, docs] = await Promise.all([
    Banner.countDocuments(where),
    Banner.find(where)
      // The id breaks ties, so a page boundary never repeats or skips a banner.
      .sort({ position: 1, createdAt: -1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean<Doc<IBanner>[]>(),
  ]);
  return toPage({ rows: docs.map(toRow), total }, page, limit);
};

const findBanner = async (where: QueryFilter<Doc<IBanner>>): Promise<IBanner | null> => {
  const doc = await Banner.findOne(where).lean<Doc<IBanner>>();
  return doc && toRow(doc);
};

// ---- Reads ----

/** The banners shoppers see, in display order. */
export const listBanners = async ({ page, limit }: ListBannersQuery): Promise<BannerPage> =>
  findBannerPage({ isActive: true }, page, limit);

/** One banner a shopper opened. A hidden one is not found. */
export const getBanner = async (bannerId: string): Promise<BannerDto> => {
  const banner = await findBanner({ _id: bannerId, isActive: true });
  if (!banner) throw ErrorResponse.notFound("Banner not found");
  return toBannerDto(banner);
};

/** Every banner, shown and hidden, for the admin's list. */
export const listAllBanners = async ({
  page,
  limit,
  isActive,
}: AdminBannersQuery): Promise<BannerPage> =>
  // isActive unset means every banner.
  findBannerPage(isActive === undefined ? {} : { isActive }, page, limit);

/** Any banner, shown or hidden, for the admin to edit. */
export const getAnyBanner = async (bannerId: string): Promise<BannerDto> => {
  const banner = await findBanner({ _id: bannerId });
  if (!banner) throw ErrorResponse.notFound("Banner not found");
  return toBannerDto(banner);
};

// ---- Writes (admin) ----

export const createBanner = async (admin: Actor, input: CreateBannerInput): Promise<BannerDto> => {
  const banner = toRow((await Banner.create(input)).toObject<Doc<IBanner>>());
  logger.info(`Banner created: ${banner.id} by admin ${admin.id}`);
  return toBannerDto(banner);
};

/** Changes any of a banner's fields; `isActive: false` hides it from shoppers. */
export const updateBanner = async (
  admin: Actor,
  bannerId: string,
  input: UpdateBannerInput,
): Promise<BannerDto> => {
  const existing = await findBanner({ _id: bannerId });
  if (!existing) throw ErrorResponse.notFound("Banner not found");
  // Exactly one of picture and design must be left. A switch sends the new
  // one and null for the other.
  const image = input.image === undefined ? existing.image : input.image;
  const design = input.design === undefined ? existing.design : input.design;
  if (!image === !design) {
    throw ErrorResponse.validation(
      image
        ? "The banner has a picture: send image: null to use a design instead"
        : "A banner needs a picture or a design",
    );
  }
  if (input.color && !image) {
    throw ErrorResponse.validation("The colour comes from the picture, and this banner has none");
  }
  // The colour belongs to the picture: a design has none, and a new picture
  // without its own colour drops the old picture's.
  const pictureChanged = input.image !== undefined && input.image !== existing.image;
  const color = !image
    ? null
    : input.color !== undefined
      ? input.color
      : pictureChanged
        ? null
        : existing.color;
  const doc = await Banner.findOneAndUpdate(
    { _id: bannerId },
    { $set: { ...input, color } },
    { returnDocument: "after" },
  ).lean<Doc<IBanner>>();
  // Deleted between the read above and this write.
  if (!doc) throw ErrorResponse.notFound("Banner not found");
  const banner = toRow(doc);
  logger.info(`Banner updated: ${banner.id} by admin ${admin.id}`);
  return toBannerDto(banner);
};

/**
 * Deletes a banner for good. Nothing else points at a banner, so unlike a
 * product there is nothing to keep; to take one down for a while, set
 * `isActive: false` instead. The hosted picture stays on Cloudinary.
 */
export const deleteBanner = async (admin: Actor, bannerId: string): Promise<{ id: string }> => {
  const { deletedCount } = await Banner.deleteOne({ _id: bannerId });
  if (deletedCount === 0) throw ErrorResponse.notFound("Banner not found");
  logger.info(`Banner deleted: ${bannerId} by admin ${admin.id}`);
  return { id: bannerId };
};
