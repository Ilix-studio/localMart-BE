import { Schema, model } from "mongoose";

import { createdOnly, date, id, text } from "./shared/fields";
import { type Doc } from "./db";

/**
 * What a customer was told about an order, kept so the app can list it and count the unread, whether or not
 * the push reached the phone. `dedupeKey` ("<orderId>:<event>") is unique per customer: the same event is
 * never recorded, or pushed, twice.
 */
export interface INotification {
  id: string;
  customerId: string;
  orderId: string | null;
  /** The event, e.g. "order.accepted". */
  type: string;
  title: string;
  body: string;
  dedupeKey: string;
  readAt: Date | null;
  createdAt: Date;
}

const NotificationSchema = new Schema<Doc<INotification>>(
  {
    _id: id,
    customerId: { type: String, required: true },
    orderId: text,
    type: { type: String, required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    dedupeKey: { type: String, required: true },
    readAt: date,
  },
  createdOnly,
);
NotificationSchema.index({ customerId: 1, dedupeKey: 1 }, { unique: true });
NotificationSchema.index({ customerId: 1, createdAt: -1 });
NotificationSchema.index({ customerId: 1, readAt: 1 });

const Notification = model<Doc<INotification>>("Notification", NotificationSchema);

export default Notification;
