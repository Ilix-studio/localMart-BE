import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import * as banners from "../services/banner.service";
import * as bannerWriter from "../services/bannerWriter.service";
import { AuthedRequest } from "../types/auth.types";
import { parseRequest } from "../utils/parseRequest";
import {
  adminBannersQuery,
  bannerParams,
  createBannerSchema,
  generateBannerSchema,
  listBannersQuery,
  updateBannerSchema,
} from "../validators/banner.validator";

// Each handler parses its input, calls the service and responds. A thrown
// error (ZodError, ErrorResponse, anything else) reaches errorMiddleware
// through asyncHandler; no handler catches.

/**
 * @desc    The banners shoppers see, lowest position first
 * @route   GET /api/banners?page=1&limit=50
 * @access  Public
 */
export const listBanners = asyncHandler(async (req: Request, res: Response) => {
  const { query } = parseRequest(req, { query: listBannersQuery });
  const { banners: rows, page } = await banners.listBanners(query);
  res.status(200).json({ success: true, count: rows.length, data: rows, meta: page });
});

/**
 * @desc    One banner a shopper opened (hidden ones are not found)
 * @route   GET /api/banners/:bannerId
 * @access  Public
 */
export const getBanner = asyncHandler(async (req: Request, res: Response) => {
  const { params } = parseRequest(req, { params: bannerParams });
  res.status(200).json({ success: true, data: await banners.getBanner(params.bannerId) });
});

/**
 * @desc    Every banner, shown and hidden, in display order
 * @route   GET /api/banners/admin?isActive=false&page=1&limit=50
 * @access  Admin
 */
export const listAllBanners = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { query } = parseRequest(req, { query: adminBannersQuery });
  const { banners: rows, page } = await banners.listAllBanners(query);
  res.status(200).json({ success: true, count: rows.length, data: rows, meta: page });
});

/**
 * @desc    Any banner, shown or hidden, to edit
 * @route   GET /api/banners/admin/:bannerId
 * @access  Admin
 */
export const getAnyBanner = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: bannerParams });
  res.status(200).json({ success: true, data: await banners.getAnyBanner(params.bannerId) });
});

/**
 * @desc    Add a banner
 * @route   POST /api/banners
 * @access  Admin
 * @body    { image, title, description?, offerText?, position?, isActive? }
 */
export const createBanner = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: createBannerSchema });
  const banner = await banners.createBanner(authOf(req), body);
  res.status(201).json({ success: true, message: "Banner created", data: banner });
});

/**
 * @desc    Change a banner, or hide and show it with `isActive`
 * @route   PATCH /api/banners/:bannerId
 * @access  Admin
 */
export const updateBanner = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: bannerParams,
    body: updateBannerSchema,
  });
  const banner = await banners.updateBanner(authOf(req), params.bannerId, body);
  res.status(200).json({ success: true, message: "Banner updated", data: banner });
});

/**
 * @desc    Delete a banner for good
 * @route   DELETE /api/banners/:bannerId
 * @access  Admin
 */
export const deleteBanner = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: bannerParams });
  const deleted = await banners.deleteBanner(authOf(req), params.bannerId);
  res.status(200).json({ success: true, message: "Banner deleted", data: deleted });
});

/**
 * @desc    The Indian festivals with a ready-made banner each, in calendar order
 * @route   GET /api/banners/festivals
 * @access  Admin
 */
export const listFestivals = asyncHandler(async (_req: AuthedRequest, res: Response) => {
  const festivals = bannerWriter.listFestivals();
  res.status(200).json({ success: true, count: festivals.length, data: festivals });
});

/**
 * @desc    Claude writes a banner draft from the admin's request (nothing is saved)
 * @route   POST /api/banners/generate { prompt, festival?, draft? }
 * @access  Admin
 */
export const generateBanner = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: generateBannerSchema });
  res.status(200).json({ success: true, data: await bannerWriter.writeBanner(authOf(req), body) });
});
