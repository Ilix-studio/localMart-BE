import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import type { CultivationStage } from "../validators/cultivation.validator";
import { Db } from "./db";

/** FarmerCrop (prisma/schema.prisma): what a farmer planted, and when. */

/** Each record with the farmer who grows it and where. */
export const CULTIVATION_INCLUDE = {
  farmer: {
    select: {
      id: true,
      name: true,
      phoneNumber: true,
      village: true,
      district: true,
      state: true,
      landUnit: true,
    },
  },
} satisfies Prisma.FarmerCropInclude;

export type CultivationRow = Prisma.FarmerCropGetPayload<{ include: typeof CULTIVATION_INCLUDE }>;

export interface CultivationFilter {
  stage?: CultivationStage;
  crop?: string;
  /** Case-insensitive match on the farmer's name, village or district. */
  search?: string;
}

/** A stage as a filter. "Ready" means past its expected harvest date, not yet harvested. */
const stageWhere = (stage: CultivationStage, now: Date): Prisma.FarmerCropWhereInput =>
  stage === "harvested"
    ? { harvestedOn: { not: null } }
    : {
        harvestedOn: null,
        expectedHarvestOn: stage === "ready" ? { lte: now } : { gt: now },
      };

const recordsWhere = (
  { stage, crop, search }: CultivationFilter,
  now: Date,
): Prisma.FarmerCropWhereInput => {
  const where: Prisma.FarmerCropWhereInput = {};
  if (stage) Object.assign(where, stageWhere(stage, now));
  if (crop) where.crop = crop;
  if (search) {
    const contains = { contains: search, mode: "insensitive" } as const;
    where.farmer = { OR: [{ name: contains }, { village: contains }, { district: contains }] };
  }
  return where;
};

/**
 * One page of crop records: still in the ground first, soonest harvest
 * first; harvested ones last.
 */
export const findPage = async (
  filter: CultivationFilter,
  { page, limit }: { page: number; limit: number },
  now: Date,
  db: Db = prisma,
): Promise<{ rows: CultivationRow[]; total: number }> => {
  const where = recordsWhere(filter, now);
  const [total, rows] = await Promise.all([
    db.farmerCrop.count({ where }),
    db.farmerCrop.findMany({
      where,
      orderBy: [
        { harvestedOn: { sort: "asc", nulls: "first" } },
        { expectedHarvestOn: "asc" },
        { id: "asc" },
      ],
      skip: (page - 1) * limit,
      take: limit,
      include: CULTIVATION_INCLUDE,
    }),
  ]);
  return { rows, total };
};

/** How many records are in each stage, under the same crop and search filter. */
export const countByStage = async (
  filter: Omit<CultivationFilter, "stage">,
  now: Date,
  db: Db = prisma,
): Promise<Record<CultivationStage, number>> => {
  const [growing, ready, harvested] = await Promise.all(
    (["growing", "ready", "harvested"] as const).map((stage) =>
      db.farmerCrop.count({ where: recordsWhere({ ...filter, stage }, now) }),
    ),
  );
  return { growing, ready, harvested };
};
