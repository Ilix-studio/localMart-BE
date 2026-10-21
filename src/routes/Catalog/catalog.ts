import express from "express";

import {
  getCatalogStatus,
  syncCatalogStock,
  syncWarehouseStock,
} from "../../controllers/catalog.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { requireWmsKey } from "../../middleware/serviceKeyMiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

router.get("/status", getCatalogStatus);

// Stock counts set by hand, from the admin console.
router.post("/stock/sync", protect, authorize(ROLES.ADMIN), syncCatalogStock);

// Stock counts from the warehouse, on its own key rather than an admin's
// password. Every sync pushes a summary to the admins.
router.post("/wms/stock", requireWmsKey, syncWarehouseStock);

export default router;
