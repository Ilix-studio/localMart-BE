import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import * as customerStats from "../services/customerStats.service";

/**
 * @desc    Customer counts for the admin dashboard's visitors card
 * @route   GET /api/admin/stats/customers
 * @access  Admin
 */
export const getCustomerStats = asyncHandler(async (_req: Request, res: Response) => {
  res.status(200).json({ success: true, data: await customerStats.getCustomerStats() });
});

/**
 * @desc    When customers open the app: last sign-ins by hour of day, last 30 days
 * @route   GET /api/admin/stats/peak-hours
 * @access  Admin
 */
export const getPeakHours = asyncHandler(async (_req: Request, res: Response) => {
  res.status(200).json({ success: true, data: await customerStats.getPeakHours() });
});
