import { merchantDisplayName } from "../utils/merchantName";
import { randomUUID } from "node:crypto";

import type { QueryFilter } from "mongoose";

import Address from "../models/Address";
import FavouriteShop from "../models/FavouriteShop";
import Merchant, { type IMerchant } from "../models/Merchant";
import { Doc } from "../models/db";
import type { GeoPoint, LatLng } from "../types/geo.types";
import ErrorResponse from "../utils/errorResponse";
import { fromGeoPoint, haversineMeters } from "../utils/geo";
import { SELLING_MERCHANT } from "./product.service";

/*
 * Shops a customer can look up and mark as favourites. A favourite is where
 * their orders go first (cart.service); otherwise the nearest shop that has
 * the items gets the order.
 */

const MAX_FAVOURITES = 50;
const SEARCH_LIMIT = 40;

export interface ShopListing {
  id: string;
  name: string;
  area?: string;
  photoUrl?: string;
  isOpen: boolean;
  /** Straight-line distance from the customer's door (or the position sent), when both are known. */
  distanceKm?: number;
  isFavourite: boolean;
}

type ShopDoc = Pick<Doc<IMerchant>, "_id" | "name" | "shopName" | "area" | "shopPhotoUrl" | "isOpen" | "location">;
const SHOP_FIELDS = { name: 1, shopName: 1, area: 1, shopPhotoUrl: 1, isOpen: 1, location: 1 };

/** The pinned door of the customer's newest pinned address (or the one named): where "nearest" is measured from. */
export const customerDoor = async (customerId: string, addressId?: string): Promise<LatLng | null> => {
  const address = await Address.findOne(
    { customerId, ...(addressId ? { _id: addressId } : {}), location: { $ne: null } },
    { location: 1 },
  )
    .sort({ createdAt: -1 })
    .lean<{ location: GeoPoint }>();
  return address?.location ? fromGeoPoint(address.location) : null;
};

/** The shop ids this customer marked, newest first. */
export const favouriteShopIds = async (customerId: string): Promise<string[]> =>
  (
    await FavouriteShop.find({ customerId }, { merchantId: 1 })
      .sort({ createdAt: -1 })
      .limit(MAX_FAVOURITES)
      .lean<{ merchantId: string }[]>()
  ).map((f) => f.merchantId);

const toListing = (shop: ShopDoc, favourites: Set<string>, from: LatLng | null): ShopListing => ({
  id: shop._id,
  name: merchantDisplayName(shop),
  ...(shop.area ? { area: shop.area } : {}),
  ...(shop.shopPhotoUrl ? { photoUrl: shop.shopPhotoUrl } : {}),
  isOpen: shop.isOpen,
  ...(from && shop.location
    ? { distanceKm: Math.round(haversineMeters(from, fromGeoPoint(shop.location)) / 100) / 10 }
    : {}),
  isFavourite: favourites.has(shop._id),
});

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Shops matching a search on name or area, favourites first and then nearest
 * first. With no search it lists the nearest shops.
 */
export const searchShops = async (
  customerId: string,
  { query, near }: { query?: string; near?: LatLng | null },
): Promise<ShopListing[]> => {
  const text = query?.trim();
  const filter: QueryFilter<Doc<IMerchant>> = {
    ...SELLING_MERCHANT,
    ...(text
      ? {
          $or: [
            { shopName: { $regex: escapeRegex(text), $options: "i" } },
            { name: { $regex: escapeRegex(text), $options: "i" } },
            { area: { $regex: escapeRegex(text), $options: "i" } },
          ],
        }
      : {}),
  };

  const [shops, favourites, door] = await Promise.all([
    Merchant.find(filter, SHOP_FIELDS).limit(200).lean<ShopDoc[]>(),
    favouriteShopIds(customerId),
    near ? Promise.resolve(near) : customerDoor(customerId),
  ]);
  const favouriteSet = new Set(favourites);

  return shops
    .map((s) => toListing(s, favouriteSet, door))
    .sort(
      (a, b) =>
        Number(b.isFavourite) - Number(a.isFavourite) ||
        (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, SEARCH_LIMIT);
};

/** The customer's favourite shops, newest first. A shop that has since closed down is left out. */
export const listFavourites = async (customerId: string): Promise<ShopListing[]> => {
  const ids = await favouriteShopIds(customerId);
  if (ids.length === 0) return [];
  const [shops, door] = await Promise.all([
    Merchant.find({ _id: { $in: ids }, ...SELLING_MERCHANT }, SHOP_FIELDS).lean<ShopDoc[]>(),
    customerDoor(customerId),
  ]);
  const byId = new Map(shops.map((s) => [s._id, s]));
  const all = new Set(ids);
  return ids.flatMap((id) => {
    const shop = byId.get(id);
    return shop ? [toListing(shop, all, door)] : [];
  });
};

/** Marks a shop as a favourite. Marking one already marked changes nothing. */
export const addFavourite = async (customerId: string, merchantId: string): Promise<void> => {
  if (!(await Merchant.exists({ _id: merchantId, ...SELLING_MERCHANT }))) {
    throw ErrorResponse.notFound("Shop not found");
  }
  if ((await FavouriteShop.countDocuments({ customerId })) >= MAX_FAVOURITES) {
    throw ErrorResponse.validation(`You can keep up to ${MAX_FAVOURITES} favourite shops`);
  }
  await FavouriteShop.updateOne(
    { customerId, merchantId },
    { $setOnInsert: { _id: randomUUID(), customerId, merchantId } },
    { upsert: true },
  );
};

export const removeFavourite = async (customerId: string, merchantId: string): Promise<void> => {
  await FavouriteShop.deleteOne({ customerId, merchantId });
};
