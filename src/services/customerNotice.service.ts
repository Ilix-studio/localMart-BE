import Notification, { type INotification } from "../models/Notification";
import { Doc, toRow } from "../models/db";
import logger from "../utils/logger";
import { notifyCustomer } from "./notification.service";

/*
 * What customers are told about their orders. Each event is recorded once (so the app can list it and count the
 * unread) and pushed once. A push that can't be delivered never matters to the order: this is called after the
 * change is saved and never throws.
 */

const isDuplicateKey = (err: unknown): boolean => (err as { code?: number })?.code === 11000;

export interface Notice {
  customerId: string;
  orderId: string | null;
  /** The event, e.g. "order.accepted". With the order, it is the dedupe key. */
  event: string;
  title: string;
  body: string;
}

/** Records the notice and pushes it, unless this customer already got this event for this order. */
export const tellCustomer = async ({ customerId, orderId, event, title, body }: Notice): Promise<void> => {
  try {
    const created = await Notification.create({
      customerId,
      orderId,
      type: event,
      title,
      body,
      dedupeKey: `${orderId ?? "-"}:${event}`,
    });
    void notifyCustomer(
      customerId,
      { title, body, data: { type: event, ...(orderId ? { orderId } : {}), notificationId: created._id } },
      `Customer ${customerId}`,
    );
  } catch (err) {
    if (isDuplicateKey(err)) return; // already told
    logger.error("Could not record a customer notification", { event: "notification.record_failed", error: err });
  }
};

export interface NotificationDto {
  id: string;
  orderId?: string;
  type: string;
  title: string;
  body: string;
  read: boolean;
  createdAt: Date;
}

export const listNotifications = async (
  customerId: string,
  limit = 50,
): Promise<{ items: NotificationDto[]; unread: number }> => {
  const [docs, unread] = await Promise.all([
    Notification.find({ customerId }).sort({ createdAt: -1 }).limit(Math.min(Math.max(limit, 1), 100)).lean<Doc<INotification>[]>(),
    Notification.countDocuments({ customerId, readAt: null }),
  ]);
  return {
    items: docs.map((d) => {
      const n = toRow(d);
      return {
        id: n.id,
        ...(n.orderId ? { orderId: n.orderId } : {}),
        type: n.type,
        title: n.title,
        body: n.body,
        read: n.readAt !== null,
        createdAt: n.createdAt,
      };
    }),
    unread,
  };
};

/** Marks some (`ids`) or all of the customer's notifications read. Only their own are touched. */
export const markRead = async (customerId: string, ids?: string[]): Promise<number> =>
  (
    await Notification.updateMany(
      { customerId, readAt: null, ...(ids ? { _id: { $in: ids } } : {}) },
      { $set: { readAt: new Date() } },
    )
  ).modifiedCount;

/** What each order event says to the customer. */
const ORDER_EVENTS: Record<string, (n: number) => { title: string; body: string }> = {
  "order.payment_confirmed": (n) => ({ title: `Order #${n} placed`, body: "Payment received. We've sent your order to the shop." }),
  "order.accepted": (n) => ({ title: `Order #${n} accepted`, body: "The shop accepted your order." }),
  "order.packing": (n) => ({ title: `Order #${n} is being packed`, body: "The shop has started packing your order." }),
  "order.ready": (n) => ({ title: `Order #${n} is packed`, body: "Your order is ready for pickup by a delivery partner." }),
  "order.rejected": (n) => ({ title: `Order #${n} not accepted`, body: "The shop couldn't take your order. Your payment will be refunded." }),
  "order.cancelled_timeout": (n) => ({ title: `Order #${n} cancelled`, body: "The shop didn't respond, so your order was cancelled and you will be refunded." }),
  "order.acceptance_expired": (n) => ({ title: `Order #${n}`, body: "The shop hasn't accepted your order yet. We're chasing them." }),
  "order.prep_delayed": (n) => ({ title: `Order #${n} is delayed`, body: "Your order is taking longer than expected. We've asked the shop to hurry." }),
  "order.waiting_for_driver": (n) => ({ title: `Order #${n} is packed`, body: "We're assigning a delivery partner." }),
  "order.driver_assigned": (n) => ({ title: `Order #${n}: delivery partner assigned`, body: "A delivery partner is on the way to the shop." }),
  "order.out_for_delivery": (n) => ({ title: `Order #${n} is on the way`, body: "Your delivery partner has picked up your order." }),
  "order.delivered": (n) => ({ title: `Order #${n} delivered`, body: "Enjoy! Thanks for shopping local." }),
  "order.refund_initiated": (n) => ({ title: `Refund started for order #${n}`, body: "We've started your refund. It reaches your account in 5-7 working days." }),
  "order.refund_processed": (n) => ({ title: `Refund processed for order #${n}`, body: "Your refund has been processed." }),
};

/** Tells the customer about an order event, once. Unknown events are ignored. */
export const tellOrder = (customerId: string, orderId: string, number: number, event: string): Promise<void> => {
  const text = ORDER_EVENTS[event]?.(number);
  return text ? tellCustomer({ customerId, orderId, event, ...text }) : Promise.resolve();
};
