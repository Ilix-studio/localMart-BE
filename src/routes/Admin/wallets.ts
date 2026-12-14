import express from "express";

import { getOwed, postPayout } from "../../controllers/wallet.controller";
import { authorize, protect, requireDesignation } from "../../middleware/authmiddleware";
import { ADMIN_DESIGNATIONS, ROLES } from "../../types/auth.types";

const router = express.Router();
// "/api/admin/wallets"

router.use(
  protect,
  authorize(ROLES.ADMIN),
  requireDesignation(ADMIN_DESIGNATIONS.CEO, ADMIN_DESIGNATIONS.SUPER_ADMIN, ADMIN_DESIGNATIONS.MANAGER),
);

router.get("/owed", getOwed);
router.post("/payouts", postPayout);

export default router;
