import { Schema, model } from "mongoose";

import { id, text, date, options } from "./shared/fields";
import { type Doc } from "./db";

export interface ICustomer {
  id: string;
  /** Customers sign in with Firebase phone OTP only — no password by design. */
  firebaseUid: string;
  phoneNumber: string;
  name: string | null;
  email: string | null;
  area: string | null;
  isActive: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CustomerSchema = new Schema<Doc<ICustomer>>(
  {
    _id: id,
    firebaseUid: { type: String, required: true },
    phoneNumber: { type: String, required: true },
    name: text,
    email: text,
    area: text,
    isActive: { type: Boolean, default: true },
    lastLoginAt: date,
  },
  options,
);
CustomerSchema.index({ firebaseUid: 1 }, { unique: true });
CustomerSchema.index({ phoneNumber: 1 }, { unique: true });

const Customer = model<Doc<ICustomer>>("Customer", CustomerSchema);

export default Customer;
