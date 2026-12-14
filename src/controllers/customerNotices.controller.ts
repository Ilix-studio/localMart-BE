import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import { listNotifications, markRead } from "../services/customerNotice.service";
import { AuthedRequest } from "../types/auth.types";

/**
 * @desc    The customer's order notifications, newest first, with the unread count
 * @route   GET /api/customers/me/notifications?limit=
 * @access  Customer
 */
export const getNotifications = asyncHandler(async (req: AuthedRequest, res: Response) => {
  res.status(200).json({ success: true, data: await listNotifications(authOf(req).id, Number(req.query.limit) || 50) });
});

/**
 * @desc    Mark notifications read: { ids: [...] } for some, or { all: true }
 * @route   POST /api/customers/me/notifications/read
 * @access  Customer
 */
export const readNotifications = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((i: unknown) => typeof i === "string").slice(0, 200) : undefined;
  const marked = await markRead(authOf(req).id, req.body?.all === true ? undefined : (ids ?? []));
  res.status(200).json({ success: true, data: { marked } });
});
