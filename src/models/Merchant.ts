import { Schema, model } from "mongoose";

import { accuracy, date, geoPoint, text, options } from "./shared/fields";
import { type PartnerFields, partnerFields, partnerIndexes } from "./shared/partner";
import { type Doc } from "./db";
import type { GeoPoint } from "../types/geo.types";

export interface IMerchant extends PartnerFields {
  shopName: string | null;
  /** The registered business name, if the shop has one. Public name fallback after `shopName`. */
  businessName: string | null;
  /**
   * One or more of: vegetable-vendor | meat-fish-shop | restaurant |
   * grocery-store | pharmacy | general-store. Chosen at signup; decides what
   * the merchant may list.
   */
  businessTypes: string[];
  /** Area the shop serves; matched against the served-areas list. */
  area: string | null;
  /** Whether the shop is taking orders right now (the Shop tab's switch). */
  isOpen: boolean;
  /**
   * Where the shop is: the phone's GPS fix when the shop photo was taken
   * (see shop.service). Delivery trips start here.
   */
  location: GeoPoint | null;
  locationAccuracyM: number | null;
  /**
   * How the location was set: photo (taken at the shop, with GPS), gps (the phone's fix), map (a pin placed on
   * a map) or admin (entered by an administrator). Separate from the shop's approval and its opening hours.
   */
  locationSource: string | null;
  /** True for a photo or admin-entered location; a gps or map pin from the shop itself is not yet verified. */
  locationVerified: boolean;
  shopPhotoUrl: string | null;
  /** Cloudinary id, to delete the old photo when a new one is taken. */
  shopPhotoPublicId: string | null;
  shopPhotoTakenAt: Date | null;
}

const MerchantSchema = new Schema<Doc<IMerchant>>(
  {
    ...partnerFields,
    shopName: text,
    businessName: text,
    businessTypes: { type: [String], default: ["general-store"] },
    area: text,
    isOpen: { type: Boolean, default: true },
    location: geoPoint,
    locationAccuracyM: accuracy,
    locationSource: text,
    locationVerified: { type: Boolean, default: false },
    shopPhotoUrl: text,
    shopPhotoPublicId: text,
    shopPhotoTakenAt: date,
  },
  options,
);
partnerIndexes(MerchantSchema);
MerchantSchema.index({ phoneNumber: 1 });

const Merchant = model<Doc<IMerchant>>("Merchant", MerchantSchema);

export default Merchant;
