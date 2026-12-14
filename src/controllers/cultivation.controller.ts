import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import * as cultivation from "../services/cultivation.service";
import { parseRequest } from "../utils/parseRequest";
import { cultivationQuery } from "../validators/cultivation.validator";

/**
 * @desc    Every farmer's crops: what is growing, ready to harvest or harvested
 * @route   GET /api/farmers/crops?stage=ready&crop=rice&search=golaghat&page=1&limit=50
 * @access  Admin
 *
 * `meta.stages` counts each stage under the same crop and search filter.
 */
export const listCultivation = asyncHandler(async (req: Request, res: Response) => {
  const { query } = parseRequest(req, { query: cultivationQuery });
  const { records, page, stages } = await cultivation.listCultivation(query);
  res.status(200).json({
    success: true,
    count: records.length,
    data: records,
    meta: { ...page, stages },
  });
});
