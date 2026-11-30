import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import * as catalog from "../services/catalog.service";
import { AuthedRequest } from "../types/auth.types";
import { parseRequest } from "../utils/parseRequest";
import {
  createProductSchema,
  listProductsQuery,
  productParams,
  stockSyncSchema,
  updateProductSchema,
} from "../validators/catalog.validator";
import { proposalsQuery, reviewProductSchema } from "../validators/listing.validator";

// Each handler parses its input, calls the service and responds. A thrown
// error (ZodError, ErrorResponse, anything else) reaches errorMiddleware
// through asyncHandler; no handler catches.

/**
 * @desc    List products, filtered by aisle, shelf, stock or name, a page at a time
 * @route   GET /api/products?category=grocery&subCategory=dairy-bakery&page=1&limit=100
 * @access  Public
 *
 * `meta.showStock` tells clients whether stock status means anything yet.
 * `includeSoldOut=true` keeps sold-out products in a live catalogue's list.
 */
export const listProducts = asyncHandler(async (req: Request, res: Response) => {
  const { query } = parseRequest(req, { query: listProductsQuery });
  const { products, mode, page } = await catalog.listProducts(query);
  res.status(200).json({
    success: true,
    count: products.length,
    data: products,
    meta: { mode, showStock: mode === "live", ...page },
  });
});

/**
 * @desc    Every product on sale, out of stock ones too, filtered like GET /api/products
 * @route   GET /api/products/admin/catalog?category=grocery&page=1&limit=100
 * @access  Admin
 */
export const listAllProducts = asyncHandler(async (req: Request, res: Response) => {
  const { query } = parseRequest(req, { query: listProductsQuery });
  const { products, page } = await catalog.listAllProducts(query);
  res.status(200).json({ success: true, count: products.length, data: products, meta: page });
});

/**
 * @desc    One product with its sizes and the sellers it can be bought from
 * @route   GET /api/products/:productId
 * @access  Public
 *
 * `sellers[].sellerId` is what POST /api/cart/items takes to buy from that seller.
 */
export const getProduct = asyncHandler(async (req: Request, res: Response) => {
  const { params } = parseRequest(req, { params: productParams });
  res.status(200).json({ success: true, data: await catalog.getProduct(params.productId) });
});

/**
 * @desc    Add a product to the catalogue, with Local Mart's own price and stock
 * @route   POST /api/products
 * @access  Admin
 *
 * Shops then sell it through their own listings; merchants propose products
 * through /api/products/merchant/proposals.
 */
export const createProduct = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: createProductSchema });
  const product = await catalog.createProduct(authOf(req), body);
  res.status(201).json({ success: true, message: "Product created", data: product });
});

/**
 * @desc    Update a product: details, sizes, Local Mart's price and stock, or visibility
 * @route   PATCH /api/products/:productId
 * @access  Admin
 */
export const updateProduct = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: productParams,
    body: updateProductSchema,
  });
  const product = await catalog.updateProduct(authOf(req), params.productId, body);
  res.status(200).json({ success: true, message: "Product updated", data: product });
});

/**
 * @desc    Retire a product: no seller can sell it (restore with isActive: true)
 * @route   DELETE /api/products/:productId
 * @access  Admin
 */
export const deleteProduct = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: productParams });
  const retired = await catalog.retireProduct(authOf(req), params.productId);
  res.status(200).json({ success: true, message: "Product retired", data: retired });
});

/**
 * @desc    Merchants' proposals, newest first: the review queue
 * @route   GET /api/products/admin/proposals?status=pending&page=1&limit=100
 * @access  Admin
 */
export const listProposals = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { query } = parseRequest(req, { query: proposalsQuery });
  const { proposals, page } = await catalog.listProposals(query);
  res.status(200).json({ success: true, count: proposals.length, data: proposals, meta: page });
});

/**
 * @desc    Approve a merchant's proposal (it goes on sale) or reject it with a reason
 * @route   PATCH /api/products/:productId/approval
 * @access  Admin
 * @body    { status: "approved" | "rejected", note?: string }  (a rejection needs a note)
 */
export const reviewProduct = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: productParams,
    body: reviewProductSchema,
  });
  const proposal = await catalog.reviewProduct(authOf(req), params.productId, body);
  res.status(200).json({
    success: true,
    message: `Product ${proposal.approvalStatus}`,
    data: proposal,
  });
});

/**
 * @desc    Which mode the catalog is in, and how many products it holds
 * @route   GET /api/catalog/status
 * @access  Public
 */
export const getCatalogStatus = asyncHandler(async (_req: Request, res: Response) => {
  res.status(200).json({ success: true, data: await catalog.getCatalogStatus() });
});

/**
 * @desc    Set stock counts in bulk, by hand
 * @route   POST /api/catalog/stock/sync
 * @access  Admin
 * @body    { items: [{ productId, variantId?, stockCount }] }
 */
export const syncCatalogStock = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: stockSyncSchema });
  const result = await catalog.syncStock(body.items, {
    kind: "admin",
    adminId: authOf(req).id,
  });
  res.status(200).json({
    success: true,
    message: `Updated ${result.updated} stock row(s)`,
    data: result,
  });
});

/**
 * @desc    Set stock counts in bulk from the warehouse; admins are told what changed
 * @route   POST /api/catalog/wms/stock
 * @access  WMS (X-Service-Key)
 * @body    { items: [{ productId, variantId?, stockCount }] }
 */
export const syncWarehouseStock = asyncHandler(async (req: Request, res: Response) => {
  const { body } = parseRequest(req, { body: stockSyncSchema });
  const result = await catalog.syncStock(body.items, { kind: "wms" });
  res.status(200).json({
    success: true,
    message: `Updated ${result.updated} stock row(s)`,
    data: result,
  });
});
