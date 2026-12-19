import express from "express";

import { disableOrderAlerts, enableOrderAlerts, sendTestAlert } from "../controllers/notification.controller";
import { authorize, protect } from "../middleware/authmiddleware";
import { ROLES } from "../types/auth.types";

const router = express.Router();
// "/api/notifications"

router.use(protect, authorize(ROLES.ADMIN, ROLES.MERCHANT, ROLES.DRIVER, ROLES.CUSTOMER));

router.post("/token", enableOrderAlerts);
router.delete("/token", disableOrderAlerts);
router.post("/test", sendTestAlert);

export default router;
