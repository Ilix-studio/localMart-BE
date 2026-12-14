import express from "express";

import { setMerchantLocation } from "../../controllers/adminMerchantLocation.controller";
import { authorize, protect, requireDesignation } from "../../middleware/authmiddleware";
import { ADMIN_DESIGNATIONS, ROLES } from "../../types/auth.types";

const router = express.Router();
// "/api/admin/merchants"

router.put(
  "/:id/location",
  protect,
  authorize(ROLES.ADMIN),
  requireDesignation(ADMIN_DESIGNATIONS.CEO, ADMIN_DESIGNATIONS.SUPER_ADMIN, ADMIN_DESIGNATIONS.MANAGER),
  setMerchantLocation,
);

export default router;
