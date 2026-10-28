import { NextFunction, Request, Response } from "express";
import asyncHandler from "express-async-handler";
import { MulterError } from "multer";
import { z } from "zod";

import { cloudinaryConfigured } from "../config/cloudinaryConfig";
import { deleteImage, uploadImageBuffer } from "../config/helperUpload";
import { productImageUpload } from "../config/multerConfig";
import { ErrorResponse } from "../utils/errorResponse";
import { parseRequest } from "../utils/parseRequest";

const deleteQuery = z.object({ publicId: z.string().min(1) });

/** Runs multer and turns its size and count errors into 400s instead of 500s. */
export const receiveImages = (req: Request, res: Response, next: NextFunction) =>
  productImageUpload.array("images", 5)(req, res, (err) => {
    if (err instanceof MulterError) {
      return next(ErrorResponse.validation("Attach up to 5 images, each under 5 MB"));
    }
    next(err);
  });

/** Hosts the images `receiveImages` took in, in this Cloudinary folder, and replies with their URLs. */
const uploadImagesTo = (folder: string) =>
  asyncHandler(async (req: Request, res: Response) => {
    const files = (req as Request & { files?: Express.Multer.File[] }).files ?? [];
    if (!files.length) {
      throw ErrorResponse.validation("Attach JPG, PNG or WebP images under 5 MB");
    }
    if (!cloudinaryConfigured()) {
      throw ErrorResponse.unavailable("Image upload is not available right now");
    }
    const images = await Promise.all(files.map((f) => uploadImageBuffer(f.buffer, folder)));
    res.status(201).json({
      success: true,
      message: "Images uploaded",
      count: images.length,
      data: images,
    });
  });

/**
 * @desc    Host product images and return their URLs
 * @route   POST /api/products/images   (multipart, field "images")
 * @access  Admin
 *
 * The admin then puts the returned `url` in the product's `image` field.
 * Keep `publicId` if the image may need deleting later.
 */
export const uploadProductImages = uploadImagesTo("local-mart/products");

/**
 * @desc    Host banner images and return their URLs
 * @route   POST /api/banners/images   (multipart, field "images")
 * @access  Admin
 *
 * The admin then puts the returned `url` in the banner's `image` field.
 */
export const uploadBannerImages = uploadImagesTo("local-mart/banners");

/**
 * @desc    Delete a hosted product image
 * @route   DELETE /api/products/images?publicId=local-mart/products/abc
 * @access  Admin
 */
export const deleteProductImage = asyncHandler(async (req: Request, res: Response) => {
  const { query } = parseRequest(req, { query: deleteQuery });
  if (!cloudinaryConfigured()) {
    throw ErrorResponse.unavailable("Image upload is not available right now");
  }
  await deleteImage(query.publicId);
  res.status(200).json({ success: true, message: "Image deleted", data: null });
});
