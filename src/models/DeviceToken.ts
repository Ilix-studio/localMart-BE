import { Schema, model } from "mongoose";

import { id, text } from "./shared/fields";
import { type Doc } from "./db";

/**
 * FCM web-push tokens for order alerts. A token belongs to exactly one admin,
 * merchant or driver; a device that signs in as someone else is re-assigned rather
 * than duplicated (notification.service.ts).
 */
export interface IDeviceToken {
  id: string;
  token: string;
  adminId: string | null;
  merchantId: string | null;
  driverId: string | null;
  customerId: string | null;
  /** The phone's own id, when the app sent one: a refreshed token replaces the old one for the same device. */
  deviceId: string | null;
  /** android, ios or web. */
  platform: string | null;
  createdAt: Date;
}

const DeviceTokenSchema = new Schema<Doc<IDeviceToken>>(
  {
    _id: id,
    token: { type: String, required: true },
    adminId: text,
    merchantId: text,
    driverId: text,
    customerId: text,
    deviceId: text,
    platform: text,
    // Set by hand, not by `timestamps`: re-saving a token refreshes it to newest.
    createdAt: { type: Date, default: () => new Date() },
  },
  { versionKey: false },
);
DeviceTokenSchema.index({ token: 1 }, { unique: true });
DeviceTokenSchema.index({ adminId: 1, createdAt: -1 });
DeviceTokenSchema.index({ merchantId: 1, createdAt: -1 });
DeviceTokenSchema.index({ driverId: 1, createdAt: -1 });
DeviceTokenSchema.index({ customerId: 1, createdAt: -1 });

const DeviceToken = model<Doc<IDeviceToken>>("DeviceToken", DeviceTokenSchema);

export default DeviceToken;
