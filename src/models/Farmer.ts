import { Schema, model } from "mongoose";

import { text, options, uniqueWhenSet } from "./shared/fields";
import { type PartnerFields, partnerFields, partnerIndexes } from "./shared/partner";
import { LAND_UNITS } from "../types/crop.types";
import { type Doc } from "./db";

/** Farmers' email is optional because a phone-OTP account may not have one. */
export interface IFarmer extends PartnerFields {
  /** Farm address. */
  addressLine: string | null;
  village: string | null;
  district: string | null;
  state: string | null;
  pincode: string | null;
  /** Total land, in `landUnit` (acre | hectare | bigha | katha | lecha). */
  landSize: number | null;
  landUnit: string;
}

const FarmerSchema = new Schema<Doc<IFarmer>>(
  {
    ...partnerFields,
    addressLine: text,
    village: text,
    district: text,
    state: text,
    pincode: text,
    landSize: { type: Number, default: null },
    landUnit: { type: String, enum: LAND_UNITS, default: "acre" },
  },
  options,
);
partnerIndexes(FarmerSchema);
FarmerSchema.index({ phoneNumber: 1 }, uniqueWhenSet("phoneNumber"));

const Farmer = model<Doc<IFarmer>>("Farmer", FarmerSchema);

export default Farmer;
