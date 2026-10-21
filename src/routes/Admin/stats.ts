import express from "express";
import asyncHandler from "express-async-handler";

import { authorize, protect } from "../../middleware/authmiddleware";
import { getCustomerStats, getPeakHours } from "../../services/customerStats.service";
import { ROLES } from "../../types/auth.types";
import { sendSuccess } from "../../utils/apiResponse";

const router = express.Router();

router.use(protect, authorize(ROLES.ADMIN));

/**
 * @desc    Customer counts for the admin dashboard's visitors card
 * @route   GET /api/admin/stats/customers
 * @access  Admin
 */
router.get(
  "/customers",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, await getCustomerStats());
  }),
);

/**
 * @desc    When customers open the app: last sign-ins by hour of day, last 30 days
 * @route   GET /api/admin/stats/peak-hours
 * @access  Admin
 */
router.get(
  "/peak-hours",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, await getPeakHours());
  }),
);

export default router;
