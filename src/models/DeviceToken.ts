import { Schema, model } from "mongoose";

import { id, text } from "./shared/fields";
import { type Doc } from "./db";

/**
 * FCM web-push tokens for order alerts. A token belongs to exactly one admin
 * or merchant; a device that signs in as someone else is re-assigned rather
 * than duplicated (notification.service.ts).
 */
export interface IDeviceToken {
  id: string;
  token: string;
  adminId: string | null;
  merchantId: string | null;
  createdAt: Date;
}

const DeviceTokenSchema = new Schema<Doc<IDeviceToken>>(
  {
    _id: id,
    token: { type: String, required: true },
    adminId: text,
    merchantId: text,
    // Set by hand, not by `timestamps`: re-saving a token refreshes it to newest.
    createdAt: { type: Date, default: () => new Date() },
  },
  { versionKey: false },
);
DeviceTokenSchema.index({ token: 1 }, { unique: true });
DeviceTokenSchema.index({ adminId: 1, createdAt: -1 });
DeviceTokenSchema.index({ merchantId: 1, createdAt: -1 });

const DeviceToken = model<Doc<IDeviceToken>>("DeviceToken", DeviceTokenSchema);

export default DeviceToken;
