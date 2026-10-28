import { Request, Response } from "express";
import asyncHandler from "express-async-handler";
import { z } from "zod";

import { authOf } from "../middleware/authmiddleware";
import { cancelCheckout, loadCheckout } from "../services/checkout.service";
import { handleRazorpayWebhook, verifyPayment as verify } from "../services/payment.service";
import { AuthedRequest } from "../types/auth.types";
import { parseRequest } from "../utils/parseRequest";
import {
  paymentParams,
  verifyPaymentSchema,
  webhookHeaders,
} from "../validators/payment.validator";

/**
 * @desc    A checkout's payment and its orders, e.g. to resume paying
 * @route   GET /api/payments/:paymentId
 * @access  Customer (own payments only)
 */
export const getPayment = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: paymentParams });
  res.status(200).json({
    success: true,
    data: await loadCheckout(authOf(req).id, params.paymentId),
  });
});

/**
 * @desc    Confirm a payment from Razorpay Checkout's success callback
 * @route   POST /api/payments/:paymentId/verify
 * @access  Customer (own payments only)
 * @body    { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 *
 * Idempotent: a repeat, or a webhook that got there first, changes nothing.
 */
export const verifyPayment = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: paymentParams,
    body: verifyPaymentSchema,
  });
  const result = await verify(authOf(req).id, params.paymentId, body);
  res.status(200).json({ success: true, message: "Payment received", data: result });
});

/**
 * @desc    Back out of an unpaid checkout; its stock goes back
 * @route   POST /api/payments/:paymentId/cancel
 * @access  Customer (own payments only)
 */
export const cancelPayment = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: paymentParams });
  const result = await cancelCheckout(authOf(req).id, params.paymentId);
  res.status(200).json({ success: true, message: "Checkout cancelled", data: result });
});

/**
 * @desc    Razorpay's payment events
 * @route   POST /api/payments/razorpay/webhook
 * @access  Razorpay (X-Razorpay-Signature over the raw body)
 *
 * Mounted ahead of the JSON parser, so the body arrives as the exact bytes
 * Razorpay signed. Anything that isn't a raw JSON body fails validation.
 */
export const razorpayWebhook = asyncHandler(async (req: Request, res: Response) => {
  const { headers, body } = parseRequest(req, {
    headers: webhookHeaders,
    body: z.instanceof(Buffer),
  });
  await handleRazorpayWebhook(body, headers["x-razorpay-signature"]);
  res.status(200).json({ success: true, data: { received: true } });
});
