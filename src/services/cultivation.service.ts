import type { QueryFilter } from "mongoose";

import { Doc, containing, toRow } from "../models/db";
import Farmer, { type IFarmer } from "../models/Farmer";
import FarmerCrop, { type IFarmerCrop } from "../models/FarmerCrop";
import { CROPS, isCropSlug } from "../types/crop.types";
import { PageMeta, pageMeta } from "../utils/apiResponse";
import type { CultivationQuery, CultivationStage } from "../validators/cultivation.validator";

const DAY = 86_400_000;

// ---- Queries: what farmers planted, and when ----

type FarmerSummary = Pick<
  IFarmer,
  "id" | "name" | "phoneNumber" | "village" | "district" | "state" | "landUnit"
>;

/** A crop record with the farmer who grows it and where. */
type CultivationRow = IFarmerCrop & { farmer: FarmerSummary };

interface CultivationFilter {
  stage?: CultivationStage;
  crop?: string;
  /** Case-insensitive match on the farmer's name, village or district. */
  search?: string;
}

/** A stage as a filter. "Ready" means past its expected harvest date, not yet harvested. */
const stageFilter = (stage: CultivationStage, now: Date): QueryFilter<Doc<IFarmerCrop>> =>
  stage === "harvested"
    ? { harvestedOn: { $ne: null } }
    : {
        harvestedOn: null,
        expectedHarvestOn: stage === "ready" ? { $lte: now } : { $gt: now },
      };

/** The farmers a search names, by name, village or district. */
const farmersMatching = async (search: string): Promise<string[]> => {
  const pattern = containing(search);
  return Farmer.distinct("_id", {
    $or: [{ name: pattern }, { village: pattern }, { district: pattern }],
  });
};

const recordsFilter = async (
  { stage, crop, search }: CultivationFilter,
  now: Date,
): Promise<QueryFilter<Doc<IFarmerCrop>>> => {
  const where: QueryFilter<Doc<IFarmerCrop>> = {};
  if (stage) Object.assign(where, stageFilter(stage, now));
  if (crop) where.crop = crop;
  if (search) where.farmerId = { $in: await farmersMatching(search) };
  return where;
};

const withFarmers = async (crops: IFarmerCrop[]): Promise<CultivationRow[]> => {
  const farmers = await Farmer.find(
    { _id: { $in: [...new Set(crops.map((c) => c.farmerId))] } },
    { name: 1, phoneNumber: 1, village: 1, district: 1, state: 1, landUnit: 1 },
  ).lean<Doc<FarmerSummary>[]>();
  const byId = new Map(farmers.map((f) => [f._id, toRow(f)]));
  return crops.flatMap((c) => {
    const farmer = byId.get(c.farmerId);
    return farmer ? [{ ...c, farmer }] : [];
  });
};

/**
 * One page of crop records: still in the ground first, soonest harvest
 * first; harvested ones last (null sorts before any date).
 */
const findCropPage = async (
  filter: CultivationFilter,
  { page, limit }: { page: number; limit: number },
  now: Date,
): Promise<{ rows: CultivationRow[]; total: number }> => {
  const where = await recordsFilter(filter, now);
  const [total, docs] = await Promise.all([
    FarmerCrop.countDocuments(where),
    FarmerCrop.find(where)
      .sort({ harvestedOn: 1, expectedHarvestOn: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean<Doc<IFarmerCrop>[]>(),
  ]);
  return { rows: await withFarmers(docs.map(toRow)), total };
};

/** How many records are in each stage, under the same crop and search filter. */
const countByStage = async (
  filter: Omit<CultivationFilter, "stage">,
  now: Date,
): Promise<Record<CultivationStage, number>> => {
  const [growing, ready, harvested] = await Promise.all(
    (["growing", "ready", "harvested"] as const).map(async (stage) =>
      FarmerCrop.countDocuments(await recordsFilter({ ...filter, stage }, now)),
    ),
  );
  return { growing, ready, harvested };
};

// ---- The admin's cultivation record ----

/** One crop record, as the admin's cultivation record shows it. */
export interface CultivationDto {
  id: string;
  crop: string;
  /** "Rice (paddy)"; the slug itself for a crop no longer in the table. */
  cropLabel: string;
  variety?: string;
  /** Land under this crop, in `landUnit`. */
  area?: number;
  landUnit: string;
  /** Calendar days, at midnight UTC. */
  plantedOn: Date;
  expectedHarvestOn: Date;
  harvestedOn?: Date;
  stage: CultivationStage;
  /** Whole days until the expected harvest; 0 or less once it is due. Absent once harvested. */
  daysToHarvest?: number;
  farmer: { id: string; name: string; phoneNumber?: string; place?: string };
}

const toCultivationDto = (row: CultivationRow, now: Date): CultivationDto => {
  const { farmer } = row;
  const days = Math.ceil((row.expectedHarvestOn.getTime() - now.getTime()) / DAY);
  const place = [farmer.village, farmer.district, farmer.state].filter(Boolean).join(", ");
  return {
    id: row.id,
    crop: row.crop,
    cropLabel: isCropSlug(row.crop) ? CROPS[row.crop].label : row.crop,
    ...(row.variety ? { variety: row.variety } : {}),
    ...(row.area !== null ? { area: row.area } : {}),
    landUnit: farmer.landUnit,
    plantedOn: row.plantedOn,
    expectedHarvestOn: row.expectedHarvestOn,
    ...(row.harvestedOn ? { harvestedOn: row.harvestedOn } : {}),
    stage: row.harvestedOn ? "harvested" : days <= 0 ? "ready" : "growing",
    ...(row.harvestedOn ? {} : { daysToHarvest: days }),
    farmer: {
      id: farmer.id,
      name: farmer.name,
      ...(farmer.phoneNumber ? { phoneNumber: farmer.phoneNumber } : {}),
      ...(place ? { place } : {}),
    },
  };
};

export interface CultivationPage {
  records: CultivationDto[];
  page: PageMeta;
  /** Records in each stage under the same crop and search filter, for the tabs. */
  stages: Record<CultivationStage, number>;
}

/** Every farmer's crops, a page at a time, with counts per stage. */
export const listCultivation = async (
  { page, limit, stage, ...filter }: CultivationQuery,
  now = new Date(),
): Promise<CultivationPage> => {
  const [{ rows, total }, stages] = await Promise.all([
    findCropPage({ ...filter, stage }, { page, limit }, now),
    countByStage(filter, now),
  ]);
  return {
    records: rows.map((row) => toCultivationDto(row, now)),
    page: pageMeta(page, limit, total),
    stages,
  };
};
