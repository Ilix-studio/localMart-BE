import { getFirebaseMessaging } from "../config/firebaseAdmin";
import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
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

/**
 * Sends one message to every device token matching `where`, and drops the
 * tokens FCM reports as dead. Never throws: callers fire-and-forget this
 * after their write has committed, and a push problem must not touch it.
 */
const pushToDevices = async (
  where: Prisma.DeviceTokenWhereInput,
  message: PushMessage,
  label: string,
): Promise<void> => {
  try {
    const rows = await prisma.deviceToken.findMany({
      where,
      select: { token: true },
    });

    const tokens = rows.map((r) => r.token);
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
      await prisma.deviceToken.deleteMany({ where: { token: { in: stale } } });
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
    {
      OR: [
        { admin: { isActive: true } },
        { merchantId: { in: merchantIds }, merchant: { isActive: true } },
      ],
    },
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
  pushToDevices({ admin: { isActive: true } }, message, label);

/** Pushes to one merchant's devices. Never throws (see pushToDevices). */
export const notifyMerchant = (
  merchantId: string,
  message: PushMessage,
  label: string,
): Promise<void> =>
  pushToDevices({ merchantId, merchant: { isActive: true } }, message, label);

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

  await prisma.deviceToken.upsert({
    where: { token },
    create: { token, [column]: owner.id },
    update: { [column]: owner.id, [other]: null, createdAt: new Date() },
  });

  const overflow = await prisma.deviceToken.findMany({
    where: { [column]: owner.id },
    orderBy: { createdAt: "desc" },
    skip: MAX_TOKENS_PER_USER,
    select: { id: true },
  });
  if (overflow.length > 0) {
    await prisma.deviceToken.deleteMany({
      where: { id: { in: overflow.map((t) => t.id) } },
    });
  }
};

export const removeDeviceToken = async (
  owner: TokenOwner,
  token: string,
): Promise<void> => {
  await prisma.deviceToken.deleteMany({
    where: { token, [ownerColumn(owner)]: owner.id },
  });
};
