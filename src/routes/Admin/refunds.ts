import express from "express";

import {
  createRefund,
  getOneRefund,
  getRefunds,
  retryFailedRefund,
} from "../../controllers/refund.controller";
import { authorize, protect, requireDesignation } from "../../middleware/authmiddleware";
import { ADMIN_DESIGNATIONS, ROLES } from "../../types/auth.types";

const router = express.Router();
// "/api/admin/refunds"

router.use(
  protect,
  authorize(ROLES.ADMIN),
  requireDesignation(ADMIN_DESIGNATIONS.CEO, ADMIN_DESIGNATIONS.SUPER_ADMIN, ADMIN_DESIGNATIONS.MANAGER),
);

router.get("/", getRefunds);
router.post("/", createRefund);
router.get("/:id", getOneRefund);
router.post("/:id/retry", retryFailedRefund);

export default router;
