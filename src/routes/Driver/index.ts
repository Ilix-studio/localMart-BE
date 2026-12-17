import driverController from "../../controllers/driver.controller";
import { deleteDriverProfile } from "../../controllers/partnerAccount.controller";
import {
  advanceDelivery,
  heartbeat,
  listDeliveries,
  rejectDelivery,
  setOnline,
} from "../../controllers/driverOps.controller";
import {
  authorize,
  protect,
  requireApprovedProfile,
} from "../../middleware/authmiddleware";
import { heartbeatLimiter } from "../../config/rateLimits";
import { walletFor } from "../../controllers/wallet.controller";
import { WALLET_OWNER } from "../../types/wallet.types";
import { createPartnerRouter } from "../partnerRoutes";
import { ROLES } from "../../types/auth.types";

const router = createPartnerRouter(driverController, ROLES.DRIVER);

// Open to a held driver too: someone whose documents were refused can still leave.
router.delete("/me", protect, authorize(ROLES.DRIVER), deleteDriverProfile);

// Deliveries are work, so they sit behind an approved profile.
const approvedDriver = [protect, authorize(ROLES.DRIVER), requireApprovedProfile];
router.get("/me/deliveries", ...approvedDriver, listDeliveries);
router.post("/me/deliveries/:id/advance", ...approvedDriver, advanceDelivery);
router.post("/me/deliveries/:id/reject", ...approvedDriver, rejectDelivery);
router.post("/me/heartbeat", ...approvedDriver, heartbeatLimiter, heartbeat);
router.get("/me/wallet", ...approvedDriver, walletFor(WALLET_OWNER.DRIVER));
router.patch("/me/online", ...approvedDriver, setOnline);

export default router;
