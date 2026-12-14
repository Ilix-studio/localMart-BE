import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import { getRefund, listRefunds, requestRefund, retryRefund, toRefundDto } from "../services/refund.service";
import { AuthedRequest } from "../types/auth.types";
import { REFUND_REASON } from "../types/payment.types";
import ErrorResponse from "../utils/errorResponse";
import { toPaise } from "../utils/money";

const text = (value: unknown, max = 100): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

/**
 * @desc    Refund a payment, or one of its orders, or part of it
 * @route   POST /api/admin/refunds   { paymentId, orderId?, amount? (rupees), key? }
 * @access  Admin (CEO, Super-Admin, Manager)
 */
export const createRefund = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const paymentId = text(req.body?.paymentId);
  if (!paymentId) throw ErrorResponse.validation("paymentId is required");
  const amount = req.body?.amount;
  if (amount !== undefined && (typeof amount !== "number" || !(amount > 0))) {
    throw ErrorResponse.validation("amount must be a positive number of rupees");
  }
  const refund = await requestRefund({
    paymentId,
    orderId: text(req.body?.orderId) ?? null,
    amountPaise: amount === undefined ? undefined : toPaise(amount),
    reason: REFUND_REASON.ADMIN,
    requestedBy: `admin:${authOf(req).id}`,
    idempotencyKey: text(req.body?.key, 64),
  });
  res.status(201).json({ success: true, message: "Refund requested", data: toRefundDto(refund) });
});

/**
 * @desc    Refunds, newest first, optionally by status, payment or order
 * @route   GET /api/admin/refunds?status=&paymentId=&orderId=&limit=
 * @access  Admin
 */
export const getRefunds = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const data = await listRefunds(
    { status: text(req.query.status), paymentId: text(req.query.paymentId), orderId: text(req.query.orderId) },
    Number(req.query.limit) || 50,
  );
  res.status(200).json({ success: true, data });
});

/**
 * @desc    One refund with its full audit trail
 * @route   GET /api/admin/refunds/:id
 * @access  Admin
 */
export const getOneRefund = asyncHandler(async (req: AuthedRequest, res: Response) => {
  res.status(200).json({ success: true, data: await getRefund(String(req.params.id)) });
});

/**
 * @desc    Retry a refund that failed for good
 * @route   POST /api/admin/refunds/:id/retry
 * @access  Admin
 */
export const retryFailedRefund = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const refund = await retryRefund(String(req.params.id), authOf(req).id);
  res.status(200).json({ success: true, message: "Refund retried", data: toRefundDto(refund) });
});
