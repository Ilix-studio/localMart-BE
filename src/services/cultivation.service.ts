import * as farmerCropModel from "../models/farmerCrop.model";
import type { CultivationRow } from "../models/farmerCrop.model";
import { CROPS, isCropSlug } from "../types/crop.types";
import { PageMeta, pageMeta } from "../utils/apiResponse";
import type { CultivationQuery, CultivationStage } from "../validators/cultivation.validator";

const DAY = 86_400_000;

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
    farmerCropModel.findPage({ ...filter, stage }, { page, limit }, now),
    farmerCropModel.countByStage(filter, now),
  ]);
  return {
    records: rows.map((row) => toCultivationDto(row, now)),
    page: pageMeta(page, limit, total),
    stages,
  };
};
