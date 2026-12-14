import { z } from "zod";

import { isCropSlug } from "../types/crop.types";
import { optionalParam, pagination, text } from "./common.validator";

/** Most crop records on one page. */
export const MAX_CULTIVATION_PAGE = 100;

/** Where a crop is: in the ground, past its expected harvest date, or harvested. */
export const CULTIVATION_STAGES = ["growing", "ready", "harvested"] as const;
export type CultivationStage = (typeof CULTIVATION_STAGES)[number];

/** GET /api/farmers/crops: every farmer's crops, for admins. */
export const cultivationQuery = z.object({
  stage: optionalParam(z.enum(CULTIVATION_STAGES)),
  crop: optionalParam(text(40).refine(isCropSlug, "Not a crop in the crop table")),
  /** Matches the farmer's name, village or district. */
  search: optionalParam(text(80)),
  ...pagination(MAX_CULTIVATION_PAGE),
});

export type CultivationQuery = z.output<typeof cultivationQuery>;
