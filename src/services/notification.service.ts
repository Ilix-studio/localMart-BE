import { randomUUID } from "node:crypto";

import { getFirebaseMessaging } from "../config/firebaseAdmin";
import Admin from "../models/Admin";
import DeviceToken from "../models/DeviceToken";
import Customer from "../models/Customer";
import Driver from "../models/Driver";
import Merchant from "../models/Merchant";
import logger from "../utils/logger";
import type { OrderWithItems } from "./order.service";

const MAX_TOKENS_PER_USER = 10;
/** FCM answers these for a token that will never work again; it is dropped. */
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

/** Who a device token belongs to: an admin, a merchant or a driver, never two. */
export type TokenOwner = { kind: "admin" | "merchant" | "driver" | "customer"; id: string };

const OWNER_COLUMNS = { admin: "adminId", merchant: "merchantId", driver: "driverId", customer: "customerId" } as const;

const ownerColumn = (owner: TokenOwner) => OWNER_COLUMNS[owner.kind];

/** What a push says. FCM data values must be strings. */
export interface PushMessage {
  title: string;
  body: string;
  data: Record<string, string>;
}

/** Who a push goes to: every active admin, and/or these merchants and drivers while active. */
interface Recipients {
  admins?: boolean;
  merchantIds?: string[];
  driverIds?: string[];
  customerIds?: string[];
}

/** The device tokens of the recipients whose accounts are still active. */
const tokensOf = async ({
  admins = false,
  merchantIds = [],
  driverIds = [],
  customerIds = [],
}: Recipients): Promise<string[]> => {
  const [adminIds, activeMerchantIds, activeDriverIds, activeCustomerIds] = await Promise.all([
    admins ? Admin.distinct("_id", { isActive: true }) : [],
    merchantIds.length > 0
      ? Merchant.distinct("_id", { _id: { $in: merchantIds }, isActive: true })
      : [],
    driverIds.length > 0 ? Driver.distinct("_id", { _id: { $in: driverIds }, isActive: true }) : [],
    customerIds.length > 0 ? Customer.distinct("_id", { _id: { $in: customerIds }, isActive: true }) : [],
  ]);
  const owners = [
    ...(adminIds.length > 0 ? [{ adminId: { $in: adminIds } }] : []),
    ...(activeMerchantIds.length > 0 ? [{ merchantId: { $in: activeMerchantIds } }] : []),
    ...(activeDriverIds.length > 0 ? [{ driverId: { $in: activeDriverIds } }] : []),
    ...(activeCustomerIds.length > 0 ? [{ customerId: { $in: activeCustomerIds } }] : []),
  ];
  return owners.length > 0 ? DeviceToken.distinct("token", { $or: owners }) : [];
};

/**
 * Sends one message to these tokens through FCM and drops the ones it reports
 * as dead. Throws when Firebase isn't set up or FCM can't be reached.
 */
const sendToTokens = async (tokens: string[], message: PushMessage) => {
  const result = await getFirebaseMessaging().sendEachForMulticast({
    tokens,
    notification: { title: message.title, body: message.body },
    data: message.data,
    // The Merchant and Driver apps make an "orders" channel (loud, shown over other apps); high priority wakes a sleeping phone.
    android: { priority: "high", notification: { channelId: "orders", sound: "default" } },
  });

  const stale = tokens.filter(
    (_, i) => DEAD_TOKEN_CODES.has(result.responses[i].error?.code ?? ""),
  );
  if (stale.length > 0) {
    await DeviceToken.deleteMany({ token: { $in: stale } });
  }
  return result;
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

    const result = await sendToTokens(tokens, message);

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

/** Pushes to one customer's devices. Never throws (see pushToDevices). */
export const notifyCustomer = (customerId: string, message: PushMessage, label: string): Promise<void> =>
  pushToDevices({ customerIds: [customerId] }, message, label);

/** Pushes to one driver's devices. Never throws (see pushToDevices). */
export const notifyDriver = (driverId: string, message: PushMessage, label: string): Promise<void> =>
  pushToDevices({ driverIds: [driverId] }, message, label);

/** What a test alert did: how many of the caller's devices FCM took, and its error codes for the rest. */
export interface TestPushResult {
  devices: number;
  sent: number;
  failed: number;
  errors: string[];
}

/**
 * Sends a test alert to the caller's own devices and waits for FCM's answer, so a phone can check that
 * alerts reach it. Unlike the order alerts it reports failures; it throws when Firebase isn't set up.
 */
export const sendTestPush = async (owner: TokenOwner): Promise<TestPushResult> => {
  const tokens: string[] = await DeviceToken.distinct("token", { [ownerColumn(owner)]: owner.id });
  if (tokens.length === 0) return { devices: 0, sent: 0, failed: 0, errors: [] };

  const result = await sendToTokens(tokens, {
    title: "Test alert",
    body: "Alerts reach this phone. Order updates will arrive like this.",
    data: { type: "test" },
  });
  const errors = [...new Set(result.responses.flatMap((r) => (r.error ? [r.error.code] : [])))];
  logger.info(`Test push for ${owner.kind} ${owner.id}: ${result.successCount} sent, ${result.failureCount} failed`, {
    event: "push.test",
    errors,
  });
  return { devices: tokens.length, sent: result.successCount, failed: result.failureCount, errors };
};

/**
 * Stores a device token on the signed-in admin, merchant or driver (de-duped, capped).
 *
 * A token is unique, so a device that signs in as someone else moves to them
 * instead of alerting both. Re-saving refreshes it to newest, and anything
 * past the cap is dropped oldest-first.
 */
export const saveDeviceToken = async (
  owner: TokenOwner,
  token: string,
  device: { deviceId?: string; platform?: string } = {},
): Promise<void> => {
  const column = ownerColumn(owner);
  const others = Object.values(OWNER_COLUMNS).filter((c) => c !== column);

  await DeviceToken.updateOne(
    { token },
    {
      $set: {
        [column]: owner.id,
        ...Object.fromEntries(others.map((c) => [c, null])),
        deviceId: device.deviceId ?? null,
        platform: device.platform ?? null,
        createdAt: new Date(),
      },
      $setOnInsert: { _id: randomUUID() },
    },
    { upsert: true },
  );

  // A refreshed token replaces this device's old one, so a phone never holds two for one account.
  if (device.deviceId) {
    await DeviceToken.deleteMany({ [column]: owner.id, deviceId: device.deviceId, token: { $ne: token } });
  }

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
