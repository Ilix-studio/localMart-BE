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
}

export const toShopDto = (m: IMerchant): ShopDto => ({
  name: m.shopName ?? m.name,
  owner: m.name,
  area: m.area ?? undefined,
  isOpen: m.isOpen,
  profileStatus: m.profileStatus,
  photoUrl: m.shopPhotoUrl ?? undefined,
  photoTakenAt: m.shopPhotoTakenAt ?? undefined,
  location: toLocationDto(m.location, m.locationAccuracyM),
});
