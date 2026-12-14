import express from "express";

import { getCustomerStats, getPeakHours } from "../../controllers/adminStats.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();
// "/api/admin/stats"

router.use(protect, authorize(ROLES.ADMIN));

router.get("/customers", getCustomerStats);
router.get("/peak-hours", getPeakHours);

export default router;
