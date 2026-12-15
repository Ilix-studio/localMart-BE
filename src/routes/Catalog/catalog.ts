import express from "express";

import {
  getCatalogStatus,
  syncCatalogStock,
  syncWarehouseStock,
} from "../../controllers/catalog.controller";
import {
  createCategory,
  deleteCategory,
  listAllCategories,
  listCategories,
  updateCategory,
} from "../../controllers/category.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { requireWmsKey } from "../../middleware/serviceKeyMiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

router.get("/status", getCatalogStatus);

// Categories: shoppers read the active ones; the admin manages them.
router.get("/categories", listCategories);
router.get("/categories/admin", protect, authorize(ROLES.ADMIN), listAllCategories);
router.post("/categories", protect, authorize(ROLES.ADMIN), createCategory);
router.patch("/categories/:slug", protect, authorize(ROLES.ADMIN), updateCategory);
router.delete("/categories/:slug", protect, authorize(ROLES.ADMIN), deleteCategory);

// Stock counts set by hand, from the admin console.
router.post("/stock/sync", protect, authorize(ROLES.ADMIN), syncCatalogStock);

// Stock counts from the warehouse, on its own key rather than an admin's
// password. Every sync pushes a summary to the admins.
router.post("/wms/stock", requireWmsKey, syncWarehouseStock);

export default router;
