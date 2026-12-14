import { Schema, model } from "mongoose";

import { accuracy, date, geoPoint, text, options } from "./shared/fields";
import { type PartnerFields, partnerFields, partnerIndexes } from "./shared/partner";
import { type Doc } from "./db";
import type { GeoPoint } from "../types/geo.types";
import { DRIVER_AVAILABILITY, type DriverAvailability } from "../types/driver.types";

export interface IDriver extends PartnerFields {
  vehicleType: string | null;
  vehicleNumber: string | null;
  /** Drivers go off-duty without their profile being withdrawn. */
  isAvailable: boolean;
  /**
   * The app's last "I'm still here" (heartbeat, or a deliveries poll). The backend, not the app, decides a
   * silent driver is gone: after DRIVER_HEARTBEAT_TTL_SECONDS without one they are set offline.
   */
  lastHeartbeatAt: Date | null;
  /** What an online driver is doing (see DRIVER_AVAILABILITY). */
  availabilityStatus: DriverAvailability;
  /** The order they hold an offer for, or are delivering; null otherwise. */
  currentOrderId: string | null;
  /** Where the driver was at `locationAt`, sent by the app while online. Deliveries are offered to the nearest. */
  location: GeoPoint | null;
  locationAccuracyM: number | null;
  locationAt: Date | null;
}

const DriverSchema = new Schema<Doc<IDriver>>(
  {
    ...partnerFields,
    vehicleType: text,
    vehicleNumber: text,
    isAvailable: { type: Boolean, default: false },
    lastHeartbeatAt: date,
    availabilityStatus: {
      type: String,
      enum: Object.values(DRIVER_AVAILABILITY),
      default: DRIVER_AVAILABILITY.OFFLINE,
    },
    currentOrderId: text,
    location: geoPoint,
    locationAccuracyM: accuracy,
    locationAt: date,
  },
  options,
);
partnerIndexes(DriverSchema);
DriverSchema.index({ phoneNumber: 1 });
// Dispatch reads online drivers by freshness; the presence sweep reads the stale ones.
DriverSchema.index({ isAvailable: 1, availabilityStatus: 1, lastHeartbeatAt: 1 });
// One order has at most one driver holding it.
DriverSchema.index(
  { currentOrderId: 1 },
  { unique: true, partialFilterExpression: { currentOrderId: { $type: "string" } } },
);

const Driver = model<Doc<IDriver>>("Driver", DriverSchema);

export default Driver;
