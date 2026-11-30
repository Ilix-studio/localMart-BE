import { Schema, model } from "mongoose";

import { accuracy, createdOnly, geoPoint, id } from "./shared/fields";
import { type Doc } from "./db";
import type { GeoPoint } from "../types/geo.types";

export interface IAddress {
  id: string;
  customerId: string;
  label: string;
  line1: string;
  city: string;
  state: string;
  pincode: string;
  /** The door, pinned by the customer standing at it. Null until pinned. */
  location: GeoPoint | null;
  locationAccuracyM: number | null;
  createdAt: Date;
}

const AddressSchema = new Schema<Doc<IAddress>>(
  {
    _id: id,
    customerId: { type: String, required: true },
    label: { type: String, required: true },
    line1: { type: String, required: true },
    city: { type: String, required: true },
    state: { type: String, required: true },
    pincode: { type: String, required: true },
    location: geoPoint,
    locationAccuracyM: accuracy,
  },
  createdOnly,
);
AddressSchema.index({ customerId: 1, createdAt: 1 });

const Address = model<Doc<IAddress>>("Address", AddressSchema);

export default Address;
