import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import type { QueryFilter } from "mongoose";

import { Doc, toRow } from "../models/db";
import Merchant from "../models/Merchant";
import Restaurant, { type IRestaurant } from "../models/Restaurant";
import logger from "../utils/logger";
import ErrorResponse from "../utils/errorResponse";
import {
  pickRestaurantFields,
  toRestaurantDto,
  validateRestaurant,
} from "../services/product.service";
import { AuthedRequest, ROLES } from "../types/auth.types";
import { canRunKitchen, knownMerchantTypes } from "../types/merchant.types";

/** Any restaurant, retired or not, by its public id. */
const findRestaurant = async (restaurantId: string): Promise<IRestaurant | null> => {
  const doc = await Restaurant.findOne({ restaurantId }).lean<Doc<IRestaurant>>();
  return doc && toRow(doc);
};

/** The restaurant as changed. One deleted meanwhile is a 404 (orFail). */
const updateRestaurantFields = async (
  id: string,
  fields: Record<string, unknown>,
): Promise<IRestaurant> =>
  toRow(
    await Restaurant.findOneAndUpdate({ _id: id }, { $set: fields }, { returnDocument: "after" })
      .orFail()
      .lean<Doc<IRestaurant>>(),
  );

/**
 * @desc    List restaurants
 * @route   GET /api/restaurants?openOnly=true
 * @access  Public
 *
 * Closed kitchens are returned by default rather than hidden: the Food page
 * shows them greyed out, which tells a customer the kitchen exists and to
 * come back, instead of making it look as though it had closed for good.
 */
export const listRestaurants = asyncHandler(
  async (req: Request, res: Response) => {
    const filter: QueryFilter<Doc<IRestaurant>> = { isActive: true };
    if (req.query.openOnly === "true") filter.isOpen = true;

    // Open kitchens first, then by rating: a shut five-star kitchen is less
    // use to someone ordering dinner than an open four-star one.
    const restaurants = (
      await Restaurant.find(filter).sort({ isOpen: -1, rating: -1, _id: 1 }).lean<Doc<IRestaurant>[]>()
    ).map(toRow);

    res.status(200).json({
      success: true,
      count: restaurants.length,
      data: restaurants.map(toRestaurantDto),
    });
  },
);

/**
 * @desc    One restaurant by its public id
 * @route   GET /api/restaurants/:restaurantId
 * @access  Public
 */
export const getRestaurant = asyncHandler(
  async (req: Request, res: Response) => {
    const restaurant = await Restaurant.findOne({
      restaurantId: String(req.params.restaurantId),
      isActive: true,
    }).lean<Doc<IRestaurant>>();

    if (!restaurant) {
      throw ErrorResponse.notFound("Restaurant not found");
    }

    res.status(200).json({ success: true, data: toRestaurantDto(toRow(restaurant)) });
  },
);

/**
 * @desc    Create a restaurant
 * @route   POST /api/restaurants
 * @access  Admin | approved Merchant
 */
export const createRestaurant = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const { restaurantId } = req.body;

    if (!restaurantId) {
      throw ErrorResponse.validation("restaurantId is required");
    }

    if (await Restaurant.exists({ restaurantId: String(restaurantId).trim() })) {
      throw ErrorResponse.conflict(`A restaurant with id "${restaurantId}" already exists`);
    }

    const fields = pickRestaurantFields(req.body);

    const problem = validateRestaurant({
      ...fields,
      restaurantId: String(restaurantId).trim(),
    });
    if (problem) {
      throw ErrorResponse.validation(problem);
    }

    // Only a restaurant-type merchant runs a kitchen. Admins are not bound.
    if (req.auth?.role === ROLES.MERCHANT) {
      const owner = await Merchant.findOne({ _id: req.auth.id }, { businessTypes: 1 }).lean<{
        businessTypes: string[];
      }>();
      if (!canRunKitchen(knownMerchantTypes(owner?.businessTypes))) {
        throw ErrorResponse.forbidden("Only a restaurant merchant can list a kitchen");
      }
    }

    // Ownership from the token, never the body. An admin may name a merchant,
    // but it has to be a real one.
    const merchantId =
      req.auth?.role === ROLES.MERCHANT
        ? req.auth.id
        : req.body.merchant
          ? String(req.body.merchant)
          : undefined;
    if (
      merchantId &&
      req.auth?.role !== ROLES.MERCHANT &&
      !(await Merchant.exists({ _id: merchantId }))
    ) {
      throw ErrorResponse.validation("merchant does not exist");
    }

    const restaurant = toRow(
      (
        await Restaurant.create({
          ...fields,
          restaurantId: String(restaurantId).trim(),
          merchantId: merchantId ?? null,
        })
      ).toObject<Doc<IRestaurant>>(),
    );
    logger.info(`Restaurant created: ${restaurant.restaurantId}`);

    res.status(201).json({
      success: true,
      message: "Restaurant created",
      data: toRestaurantDto(restaurant),
    });
  },
);

/**
 * @desc    Update a restaurant — including opening and closing the kitchen
 * @route   PATCH /api/restaurants/:restaurantId
 * @access  Admin | the owning Merchant
 */
export const updateRestaurant = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const restaurant = await findRestaurant(String(req.params.restaurantId));

    if (!restaurant) {
      throw ErrorResponse.notFound("Restaurant not found");
    }

    if (
      req.auth?.role === ROLES.MERCHANT &&
      restaurant.merchantId !== req.auth.id
    ) {
      throw ErrorResponse.forbidden("This kitchen belongs to another merchant");
    }

    const fields = pickRestaurantFields(req.body);

    // Validate the kitchen as it would stand after the write.
    const problem = validateRestaurant({
      restaurantId: restaurant.restaurantId,
      name: restaurant.name,
      image: restaurant.image,
      cuisine: restaurant.cuisine,
      rating: Number(restaurant.rating),
      ratingCount: restaurant.ratingCount,
      prepMinutes: restaurant.prepMinutes,
      priceForTwo: Number(restaurant.priceForTwo),
      ...fields,
    });
    if (problem) {
      throw ErrorResponse.validation(problem);
    }

    const updated = await updateRestaurantFields(restaurant.id, fields);
    logger.info(`Restaurant updated: ${updated.restaurantId}`);

    res.status(200).json({
      success: true,
      message: "Restaurant updated",
      data: toRestaurantDto(updated),
    });
  },
);

/**
 * @desc    Retire a restaurant
 * @route   DELETE /api/restaurants/:restaurantId
 * @access  Admin | the owning Merchant
 *
 * Deactivates rather than deletes, so past orders keep pointing somewhere.
 * To stop taking orders for the evening, PATCH isOpen instead.
 */
export const deleteRestaurant = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const restaurant = await findRestaurant(String(req.params.restaurantId));

    if (!restaurant) {
      throw ErrorResponse.notFound("Restaurant not found");
    }

    if (
      req.auth?.role === ROLES.MERCHANT &&
      restaurant.merchantId !== req.auth.id
    ) {
      throw ErrorResponse.forbidden("This kitchen belongs to another merchant");
    }

    const retired = await updateRestaurantFields(restaurant.id, { isActive: false });
    logger.info(`Restaurant retired: ${retired.restaurantId}`);

    res.status(200).json({
      success: true,
      message: "Restaurant retired",
      data: { id: retired.restaurantId, isActive: retired.isActive },
    });
  },
);
