import express from "express";

import {
  cancelPayment,
  getPayment,
  razorpayWebhook,
  verifyPayment,
} from "../../controllers/payment.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

router.use(protect, authorize(ROLES.CUSTOMER));

router.get("/:paymentId", getPayment);
router.post("/:paymentId/verify", verifyPayment);
router.post("/:paymentId/cancel", cancelPayment);

/**
 * Razorpay's webhook, kept apart: it carries no bearer token (the signature
 * is its proof), and server.ts mounts it ahead of the JSON parser so the
 * signature is checked against the raw bytes.
 */
export const razorpayWebhookRouter = express.Router();

razorpayWebhookRouter.post(
  "/",
  express.raw({ type: "application/json", limit: "100kb" }),
  razorpayWebhook,
);

export default router;
