import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import * as catalog from "../services/catalog.service";
import * as listings from "../services/listing.service";
import { AuthedRequest } from "../types/auth.types";
import { sendSuccess } from "../utils/apiResponse";
import { parseRequest } from "../utils/parseRequest";
import {
  createProductSchema,
  listProductsQuery,
  productParams,
  updateProductSchema,
} from "../validators/catalog.validator";
import {
  adjustStockSchema,
  proposalsQuery,
  selectListingSchema,
  updateListingSchema,
} from "../validators/listing.validator";

// The merchant's side of the catalogue. Every route is for an approved
// merchant (see routes/Catalog/products.ts), and every handler acts as the
// merchant in the token: a shop can only ever see or change its own listings
// and proposals. Errors reach errorMiddleware through asyncHandler.

/**
 * @desc    The catalogue this shop may sell from: approved products in the aisles its business types allow
 * @route   GET /api/products/merchant/catalog?category=&subCategory=&search=&page=&limit=
 * @access  Approved Merchant
 *
 * `listed` marks the products the shop already sells.
 */
export const browseCatalogue = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { query } = parseRequest(req, { query: listProductsQuery });
  const { products, page } = await listings.browseCatalogue(authOf(req).id, query);
  sendSuccess(res, products, { meta: page });
});

/**
 * @desc    Everything this shop sells, on or off, at its own price and stock
 * @route   GET /api/products/merchant/stock
 * @access  Approved Merchant
 */
export const listMyStock = asyncHandler(async (req: AuthedRequest, res: Response) => {
  sendSuccess(res, await listings.listMyStock(authOf(req).id));
});

/**
 * @desc    Start selling a catalogue product at the shop's own price and stock
 * @route   POST /api/products/merchant/stock/:productId
 * @access  Approved Merchant
 * @body    { price, stockCount? } for a fixed pack, or { variants: [{ id, price, stockCount? }] } for sizes
 */
export const selectProduct = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: productParams,
    body: selectListingSchema,
  });
  const listing = await listings.selectProduct(authOf(req).id, params.productId, body);
  sendSuccess(res, listing, { status: 201, message: "Product listed" });
});

/**
 * @desc    Change the shop's price, stock, sizes or listed switch for a product
 * @route   PATCH /api/products/merchant/stock/:productId
 * @access  Approved Merchant (own listing)
 * @body    Any of { price, stockCount, variants, isActive }. `variants` replaces the sizes sold.
 */
export const updateMyListing = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: productParams,
    body: updateListingSchema,
  });
  const listing = await listings.updateMyListing(authOf(req).id, params.productId, body);
  sendSuccess(res, listing, { message: "Listing updated" });
});

/**
 * @desc    Add or remove stock on one size, or on a fixed pack, relative to what is there
 * @route   POST /api/products/merchant/stock/:productId/adjust
 * @access  Approved Merchant (own listing)
 * @body    { delta: number, variantId?: string }
 */
export const adjustMyStock = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: productParams,
    body: adjustStockSchema,
  });
  sendSuccess(res, await listings.adjustMyStock(authOf(req).id, params.productId, body));
});

/**
 * @desc    Stop selling a product
 * @route   DELETE /api/products/merchant/stock/:productId
 * @access  Approved Merchant (own listing)
 */
export const removeMyListing = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: productParams });
  const removed = await listings.removeMyListing(authOf(req).id, params.productId);
  sendSuccess(res, removed, { message: "Product unlisted" });
});

/**
 * @desc    Propose a product the catalogue lacks; it goes on sale once an admin approves it
 * @route   POST /api/products/merchant/proposals
 * @access  Approved Merchant
 * @body    A product, as POST /api/products takes it. Its price and stock become the shop's listing.
 */
export const proposeProduct = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: createProductSchema });
  const proposal = await catalog.proposeProduct(authOf(req).id, body);
  sendSuccess(res, proposal, { status: 201, message: "Product sent for review" });
});

/**
 * @desc    This shop's proposals and where each stands in review
 * @route   GET /api/products/merchant/proposals?status=pending&page=1&limit=100
 * @access  Approved Merchant
 */
export const listMyProposals = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { query } = parseRequest(req, { query: proposalsQuery });
  const { proposals, page } = await catalog.listProposals(query, authOf(req).id);
  sendSuccess(res, proposals, { meta: page });
});

/**
 * @desc    Correct a proposal still in review, or resubmit a rejected one
 * @route   PATCH /api/products/merchant/proposals/:productId
 * @access  Approved Merchant (own proposal)
 */
export const updateMyProposal = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: productParams,
    body: updateProductSchema,
  });
  const proposal = await catalog.updateProposal(authOf(req).id, params.productId, body);
  sendSuccess(res, proposal, { message: "Proposal updated" });
});

/**
 * @desc    Withdraw a proposal that was never approved
 * @route   DELETE /api/products/merchant/proposals/:productId
 * @access  Approved Merchant (own proposal)
 */
export const withdrawProposal = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: productParams });
  const withdrawn = await catalog.withdrawProposal(authOf(req).id, params.productId);
  sendSuccess(res, withdrawn, { message: "Proposal withdrawn" });
});
