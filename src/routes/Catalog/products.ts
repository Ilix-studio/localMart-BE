import express from "express";

import {
  createProduct,
  deleteProduct,
  getProduct,
  listAllProducts,
  listProducts,
  listProposals,
  reviewProduct,
  updateProduct,
} from "../../controllers/catalog.controller";
import {
  deleteProductImage,
  receiveImages,
  uploadProductImages,
} from "../../controllers/productImage.controller";
import {
  adjustMyStock,
  browseCatalogue,
  listMyProposals,
  listMyStock,
  proposeProduct,
  removeMyListing,
  selectProduct,
  updateMyListing,
  updateMyProposal,
  withdrawProposal,
} from "../../controllers/merchantCatalog.controller";
import {
  authorize,
  protect,
  requireApprovedProfile,
} from "../../middleware/authmiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

// Public reads — the category pages are browsable without signing in.
router.get("/", listProducts);
router.get("/:productId", getProduct);

/**
 * The admin owns the catalogue: adds, edits and retires products, and
 * approves what merchants propose.
 *
 * A merchant sells catalogue products through its own listings (its price
 * and stock), and proposes products the catalogue lacks. It must be approved
 * first, so a partner still on document hold can't sell; that is the whole
 * point of the hold, and enforcing it here rather than at login is why
 * requireApprovedProfile exists. Whose listing or proposal is checked in the
 * services, against the token.
 */
const adminOnly = [protect, authorize(ROLES.ADMIN)];
const approvedMerchant = [
  protect,
  authorize(ROLES.MERCHANT),
  requireApprovedProfile,
];

// Declared before "/:productId" so "images" is never read as a product id.
router.post("/images", ...adminOnly, receiveImages, uploadProductImages);
router.delete("/images", ...adminOnly, deleteProductImage);

router.post("/", ...adminOnly, createProduct);
router.patch("/:productId", ...adminOnly, updateProduct);
router.delete("/:productId", ...adminOnly, deleteProduct);
router.get("/admin/catalog", ...adminOnly, listAllProducts);
router.get("/admin/proposals", ...adminOnly, listProposals);
router.patch("/:productId/approval", ...adminOnly, reviewProduct);

router.get("/merchant/catalog", ...approvedMerchant, browseCatalogue);

router.get("/merchant/stock", ...approvedMerchant, listMyStock);
router.post("/merchant/stock/:productId", ...approvedMerchant, selectProduct);
router.patch("/merchant/stock/:productId", ...approvedMerchant, updateMyListing);
router.delete("/merchant/stock/:productId", ...approvedMerchant, removeMyListing);
router.post("/merchant/stock/:productId/adjust", ...approvedMerchant, adjustMyStock);

router.get("/merchant/proposals", ...approvedMerchant, listMyProposals);
router.post("/merchant/proposals", ...approvedMerchant, proposeProduct);
router.patch("/merchant/proposals/:productId", ...approvedMerchant, updateMyProposal);
router.delete("/merchant/proposals/:productId", ...approvedMerchant, withdrawProposal);

export default router;
