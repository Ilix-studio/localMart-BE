import merchantController from "../../controllers/merchant.controller";
import { deleteMerchantProfile } from "../../controllers/partnerAccount.controller";
import { shopPhotoUpload } from "../../config/multerConfig";
import {
  getShop,
  listShopOrders,
  requireShopPhotoHours,
  saveShopPhoto,
  setShopLocation,
  setShopOpen,
  updateShopOrderStatus,
} from "../../controllers/merchantOps.controller";
import {
  authorize,
  protect,
  requireApprovedProfile,
} from "../../middleware/authmiddleware";
import { walletFor } from "../../controllers/wallet.controller";
import { WALLET_OWNER } from "../../types/wallet.types";
import { createPartnerRouter } from "../partnerRoutes";
import { ROLES } from "../../types/auth.types";

const router = createPartnerRouter(merchantController, ROLES.MERCHANT, { passwordReset: true });

// The shop's name and open switch are readable while the profile is held, so
// the app can show where the merchant stands; everything that trades is not.
// Open to a held merchant too: someone whose documents were refused can still leave.
router.delete("/me", protect, authorize(ROLES.MERCHANT), deleteMerchantProfile);

router.get("/me/shop", protect, authorize(ROLES.MERCHANT), getShop);

const approvedMerchant = [protect, authorize(ROLES.MERCHANT), requireApprovedProfile];
router.patch("/me/shop", ...approvedMerchant, setShopOpen);
router.post(
  "/me/shop/photo",
  ...approvedMerchant,
  requireShopPhotoHours,
  shopPhotoUpload.single("photo"),
  saveShopPhoto,
);
router.put("/me/shop/location", ...approvedMerchant, setShopLocation);
router.get("/me/wallet", ...approvedMerchant, walletFor(WALLET_OWNER.MERCHANT));
router.get("/me/orders", ...approvedMerchant, listShopOrders);
router.patch("/me/orders/:id/status", ...approvedMerchant, updateShopOrderStatus);

export default router;
