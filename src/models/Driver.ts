import { Schema, model } from "mongoose";

import { text, options } from "./shared/fields";
import { type PartnerFields, partnerFields, partnerIndexes } from "./shared/partner";
import { type Doc } from "./db";

export interface IDriver extends PartnerFields {
  vehicleType: string | null;
  vehicleNumber: string | null;
  /** Drivers go off-duty without their profile being withdrawn. */
  isAvailable: boolean;
}

const DriverSchema = new Schema<Doc<IDriver>>(
  {
    ...partnerFields,
    vehicleType: text,
    vehicleNumber: text,
    isAvailable: { type: Boolean, default: false },
  },
  options,
);
partnerIndexes(DriverSchema);
DriverSchema.index({ phoneNumber: 1 });

const Driver = model<Doc<IDriver>>("Driver", DriverSchema);

export default Driver;
