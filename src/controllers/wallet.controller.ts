import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import { getWallet, listOwed, recordPayout } from "../services/wallet.service";
import { AuthedRequest } from "../types/auth.types";
import { WALLET_OWNER, type WalletOwner } from "../types/wallet.types";
import ErrorResponse from "../utils/errorResponse";

const ownerOf = (value: unknown): WalletOwner | undefined =>
  value === WALLET_OWNER.MERCHANT || value === WALLET_OWNER.DRIVER ? value : undefined;

/** The signed-in partner's wallet: balances and recent earnings. Mounted for merchants and for drivers. */
export const walletFor = (ownerType: WalletOwner) =>
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const data = await getWallet(ownerType, String(authOf(req).id), Number(req.query.limit) || 50);
    res.status(200).json({ success: true, data });
  });

/**
 * @desc    Who is owed released money, and how much
 * @route   GET /api/admin/wallets/owed?ownerType=
 * @access  Admin (CEO, Super-Admin, Manager)
 */
export const getOwed = asyncHandler(async (req: AuthedRequest, res: Response) => {
  res.status(200).json({ success: true, data: await listOwed(ownerOf(req.query.ownerType)) });
});

/**
 * @desc    Record that an owner's available balance was paid to their bank
 * @route   POST /api/admin/wallets/payouts   { ownerType, ownerId, reference }
 * @access  Admin (CEO, Super-Admin, Manager)
 */
export const postPayout = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const ownerType = ownerOf(req.body?.ownerType);
  const ownerId = typeof req.body?.ownerId === "string" ? req.body.ownerId.trim() : "";
  const reference = typeof req.body?.reference === "string" ? req.body.reference.trim().slice(0, 100) : "";
  if (!ownerType || !ownerId || !reference) throw ErrorResponse.validation("ownerType, ownerId and reference are required");
  const result = await recordPayout({ ownerType, ownerId, reference, paidBy: `admin:${authOf(req).id}` });
  res.status(201).json({ success: true, message: "Payout recorded", data: { paid: result.paidPaise / 100, entries: result.entries } });
});
