import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import * as categories from "../services/category.service";
import { parseRequest } from "../utils/parseRequest";
import {
  categoryParams,
  createCategorySchema,
  updateCategorySchema,
} from "../validators/category.validator";

/**
 * @desc    The categories shoppers browse, with their shelves
 * @route   GET /api/catalog/categories
 * @access  Public
 */
export const listCategories = asyncHandler(async (_req: Request, res: Response) => {
  const data = await categories.listCategories();
  res.status(200).json({ success: true, count: data.length, data });
});

/**
 * @desc    Every category, hidden ones too
 * @route   GET /api/catalog/categories/admin
 * @access  Admin
 */
export const listAllCategories = asyncHandler(async (_req: Request, res: Response) => {
  const data = await categories.listAllCategories();
  res.status(200).json({ success: true, count: data.length, data });
});

/**
 * @desc    Add a category
 * @route   POST /api/catalog/categories
 * @access  Admin
 */
export const createCategory = asyncHandler(async (req: Request, res: Response) => {
  const { body } = parseRequest(req, { body: createCategorySchema });
  res.status(201).json({ success: true, data: await categories.createCategory(authOf(req), body) });
});

/**
 * @desc    Change a category: its details, shelves, order, or whether shoppers see it
 * @route   PATCH /api/catalog/categories/:slug
 * @access  Admin
 */
export const updateCategory = asyncHandler(async (req: Request, res: Response) => {
  const { params, body } = parseRequest(req, { params: categoryParams, body: updateCategorySchema });
  res
    .status(200)
    .json({ success: true, data: await categories.updateCategory(authOf(req), params.slug, body) });
});

/**
 * @desc    Delete an empty custom category
 * @route   DELETE /api/catalog/categories/:slug
 * @access  Admin
 */
export const deleteCategory = asyncHandler(async (req: Request, res: Response) => {
  const { params } = parseRequest(req, { params: categoryParams });
  res
    .status(200)
    .json({ success: true, data: await categories.deleteCategory(authOf(req), params.slug) });
});
