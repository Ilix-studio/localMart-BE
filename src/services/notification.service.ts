import { randomUUID } from "node:crypto";

import { getFirebaseMessaging } from "../config/firebaseAdmin";
import Admin from "../models/Admin";
import DeviceToken from "../models/DeviceToken";
import Merchant from "../models/Merchant";
import logger from "../utils/logger";
import type { OrderWithItems } from "./order.service";

const MAX_TOKENS_PER_USER = 10;
const STALE_TOKEN_CODE = "messaging/registration-token-not-registered";

/** Who a device token belongs to: an admin or a merchant, never both. */
export type TokenOwner = { kind: "admin" | "merchant"; id: string };

const ownerColumn = (owner: TokenOwner) =>
  owner.kind === "admin" ? "adminId" : "merchantId";

/** What a push says. FCM data values must be strings. */
export interface PushMessage {
  title: string;
  body: string;
  data: Record<string, string>;
}

/** Who a push goes to: every active admin, and/or these merchants while active. */
interface Recipients {
  admins?: boolean;
  merchantIds?: string[];
}

/** The device tokens of the recipients whose accounts are still active. */
const tokensOf = async ({ admins = false, merchantIds = [] }: Recipients): Promise<string[]> => {
  const [adminIds, activeMerchantIds] = await Promise.all([
    admins ? Admin.distinct("_id", { isActive: true }) : [],
    merchantIds.length > 0
      ? Merchant.distinct("_id", { _id: { $in: merchantIds }, isActive: true })
      : [],
  ]);
  const owners = [
    ...(adminIds.length > 0 ? [{ adminId: { $in: adminIds } }] : []),
    ...(activeMerchantIds.length > 0 ? [{ merchantId: { $in: activeMerchantIds } }] : []),
  ];
  return owners.length > 0 ? DeviceToken.distinct("token", { $or: owners }) : [];
};

/**
 * Sends one message to every device of the recipients, and drops the tokens
 * FCM reports as dead. Never throws: callers fire-and-forget this after their
 * write has committed, and a push problem must not touch it.
 */
const pushToDevices = async (
  recipients: Recipients,
  message: PushMessage,
  label: string,
): Promise<void> => {
  try {
    const tokens = await tokensOf(recipients);
    if (tokens.length === 0) return;

    const result = await getFirebaseMessaging().sendEachForMulticast({
      tokens,
      notification: { title: message.title, body: message.body },
      data: message.data,
    });

    const stale = tokens.filter(
      (_, i) => result.responses[i].error?.code === STALE_TOKEN_CODE,
    );
    if (stale.length > 0) {
      await DeviceToken.deleteMany({ token: { $in: stale } });
    }

    logger.info(
      `${label} push: ${result.successCount} sent, ${result.failureCount} failed`,
    );
  } catch (err) {
    logger.error(`${label} push notification failed`, { error: err });
  }
};

/**
 * Pushes "new order" to every active admin and to each merchant whose
 * products are in the order. Never throws (see pushToDevices).
 */
export const notifyNewOrder = (order: OrderWithItems): Promise<void> => {
  const merchantIds = [
    ...new Set(order.items.flatMap((i) => (i.merchantId ? [i.merchantId] : []))),
  ];
  const itemCount = order.items.reduce((n, i) => n + i.quantity, 0);

  return pushToDevices(
    { admins: true, merchantIds },
    {
      title: "New order",
      body: `₹${Number(order.total)} · ${itemCount} item${itemCount === 1 ? "" : "s"}`,
      data: { orderId: order.id, type: "order.placed" },
    },
    `Order ${order.id}`,
  );
};

/** Pushes to every active admin's devices. Never throws (see pushToDevices). */
export const notifyAdmins = (message: PushMessage, label: string): Promise<void> =>
  pushToDevices({ admins: true }, message, label);

/** Pushes to one merchant's devices. Never throws (see pushToDevices). */
export const notifyMerchant = (
  merchantId: string,
  message: PushMessage,
  label: string,
): Promise<void> =>
  pushToDevices({ merchantIds: [merchantId] }, message, label);

/**
 * Stores a device token on the signed-in admin/merchant (de-duped, capped).
 *
 * A token is unique, so a device that signs in as someone else moves to them
 * instead of alerting both. Re-saving refreshes it to newest, and anything
 * past the cap is dropped oldest-first.
 */
export const saveDeviceToken = async (
  owner: TokenOwner,
  token: string,
): Promise<void> => {
  const column = ownerColumn(owner);
  const other = owner.kind === "admin" ? "merchantId" : "adminId";

  await DeviceToken.updateOne(
    { token },
    {
      $set: { [column]: owner.id, [other]: null, createdAt: new Date() },
      $setOnInsert: { _id: randomUUID() },
    },
    { upsert: true },
  );

  const overflow = await DeviceToken.find({ [column]: owner.id }, { _id: 1 })
    .sort({ createdAt: -1, _id: 1 })
    .skip(MAX_TOKENS_PER_USER)
    .lean<{ _id: string }[]>();
  if (overflow.length > 0) {
    await DeviceToken.deleteMany({ _id: { $in: overflow.map((t) => t._id) } });
  }
};

export const removeDeviceToken = async (
  owner: TokenOwner,
  token: string,
): Promise<void> => {
  await DeviceToken.deleteMany({ token, [ownerColumn(owner)]: owner.id });
};
