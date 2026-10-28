import { Schema, model } from "mongoose";

import { id, createdOnly } from "./shared/fields";
import { type Doc } from "./db";

export interface IAddress {
  id: string;
  customerId: string;
  label: string;
  line1: string;
  city: string;
  state: string;
  pincode: string;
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
  },
  createdOnly,
);
AddressSchema.index({ customerId: 1, createdAt: 1 });

const Address = model<Doc<IAddress>>("Address", AddressSchema);

export default Address;
