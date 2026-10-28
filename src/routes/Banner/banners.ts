import express from "express";
import rateLimit from "express-rate-limit";

import {
  createBanner,
  deleteBanner,
  generateBanner,
  getAnyBanner,
  getBanner,
  listAllBanners,
  listBanners,
  listFestivals,
  updateBanner,
} from "../../controllers/banner.controller";
import { receiveImages, uploadBannerImages } from "../../controllers/productImage.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

/** Admins write banners and see the hidden ones; shoppers read the shown ones. */
const adminOnly = [protect, authorize(ROLES.ADMIN)];

/** Each draft is a paid Claude call that takes seconds, so a tighter budget than the rest of the API. */
const generateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many banner drafts, try again in a few minutes",
});

// Declared before "/:bannerId" so "admin", "images", "festivals" and
// "generate" are never read as a banner id.
router.get("/admin", ...adminOnly, listAllBanners);
router.get("/admin/:bannerId", ...adminOnly, getAnyBanner);
router.post("/images", ...adminOnly, receiveImages, uploadBannerImages);
router.get("/festivals", ...adminOnly, listFestivals);
router.post("/generate", ...adminOnly, generateLimiter, generateBanner);

// Public reads, for the home screen.
router.get("/", listBanners);
router.get("/:bannerId", getBanner);

router.post("/", ...adminOnly, createBanner);
router.patch("/:bannerId", ...adminOnly, updateBanner);
router.delete("/:bannerId", ...adminOnly, deleteBanner);

export default router;
