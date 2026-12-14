import { merchantDisplayName } from "../utils/merchantName";
import type { IMerchant } from "../models/Merchant";
import type { LocationDto } from "../types/geo.types";
import { toLocationDto } from "../utils/geo";
import { istMinuteOfDay } from "../utils/indiaTime";

/**
 * The shop photo: taken in the merchant app's camera (never picked from the
 * gallery) during opening hours, with the phone's GPS fix at that moment. The
 * fix becomes the shop's position, which delivery trips start from.
 */

/** Photos are taken from 10:00 up to (not including) 17:00, India time, when the shop front is open and lit. */
export const SHOP_PHOTO_HOURS = { from: 10, to: 17 } as const;

/** A fix less precise than this could put the shop on the wrong street. */
export const SHOP_FIX_MAX_ACCURACY_M = 50;

export const isShopPhotoTime = (at: Date = new Date()): boolean => {
  const minute = istMinuteOfDay(at);
  return minute >= SHOP_PHOTO_HOURS.from * 60 && minute < SHOP_PHOTO_HOURS.to * 60;
};

export interface ShopDto {
  name: string;
  owner: string;
  area?: string;
  isOpen: boolean;
  profileStatus: string;
  photoUrl?: string;
  /** When the shop photo, and with it the location, was taken. */
  photoTakenAt?: Date;
  location?: LocationDto;
  /** photo, gps, map or admin; absent until a location is set. */
  locationSource?: string;
  /** False for a pin the shop placed itself: routing may still use it (see ROUTING_REQUIRES_VERIFIED_LOCATION). */
  locationVerified?: boolean;
}

export const toShopDto = (m: IMerchant): ShopDto => ({
  name: merchantDisplayName(m),
  owner: m.name,
  area: m.area ?? undefined,
  isOpen: m.isOpen,
  profileStatus: m.profileStatus,
  photoUrl: m.shopPhotoUrl ?? undefined,
  photoTakenAt: m.shopPhotoTakenAt ?? undefined,
  location: toLocationDto(m.location, m.locationAccuracyM),
  ...(m.locationSource ? { locationSource: m.locationSource, locationVerified: m.locationVerified } : {}),
});
