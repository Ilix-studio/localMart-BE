import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import ErrorResponse from "../utils/errorResponse";

const API_BASE = "https://api.razorpay.com/v1";
const TIMEOUT_MS = 10_000;

interface RazorpayKeys {
  keyId: string;
  keySecret: string;
}

/**
 * Read per call, like JWT_SECRET, so dotenv load order never matters. With no
 * keys the checkout is refused (503) rather than taking orders it can't charge.
 */
const getKeys = (): RazorpayKeys => {
  const keyId = process.env.RAZOR_PAYMENTS_KEY_ID;
  const keySecret = process.env.RAZOR_PAYMENTS_KEY_SECRET;
  if (!keyId || !keySecret) {
    throw ErrorResponse.unavailable("Online payment is not configured");
  }
  return { keyId, keySecret };
};

/** The public key the client's Razorpay Checkout opens with. Not a secret. */
export const razorpayKeyId = (): string => getKeys().keyId;

/** The part of Razorpay's order reply this server relies on. */
const razorpayOrderSchema = z.object({
  id: z.string().startsWith("order_"),
  amount: z.number().int(),
  currency: z.string(),
});

export type RazorpayOrder = z.output<typeof razorpayOrderSchema>;

/**
 * Creates the Razorpay order a checkout is paid against. `receipt` is our
 * payment id, so the two can be matched from either dashboard.
 */
export const createRazorpayOrder = async (input: {
  amountPaise: number;
  receipt: string;
  notes: Record<string, string>;
}): Promise<RazorpayOrder> => {
  const { keyId, keySecret } = getKeys();
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

  // A network failure or timeout is an outage, not the shopper's mistake.
  const res = await fetch(`${API_BASE}/orders`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: input.amountPaise,
      currency: "INR",
      receipt: input.receipt,
      notes: input.notes,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw ErrorResponse.unavailable("Could not reach the payment provider. Try again.", err);
  });

  if (!res.ok) {
    // Razorpay's reason (bad key, amount too small) goes to the log as the
    // cause, not to the shopper.
    throw ErrorResponse.unavailable(
      "The payment provider refused the checkout. Try again.",
      new Error(`Razorpay ${res.status}: ${await res.text()}`),
    );
  }
  // Checked, not trusted: a reply in another shape is the provider's fault,
  // so it is an outage (503), never a validation error blamed on the shopper.
  const order = razorpayOrderSchema.safeParse(await res.json().catch(() => undefined));
  if (!order.success) {
    throw ErrorResponse.unavailable(
      "The payment provider sent an unexpected reply. Try again.",
      order.error,
    );
  }
  return order.data;
};

const hmacHex = (secret: string, payload: string | Buffer): string =>
  createHmac("sha256", secret).update(payload).digest("hex");

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Checkout's success callback is signed with the key secret over
 * `order_id|payment_id`. A match proves Razorpay took the money for this order.
 */
export const isValidPaymentSignature = (
  orderId: string,
  paymentId: string,
  signature: string,
): boolean => safeEqual(hmacHex(getKeys().keySecret, `${orderId}|${paymentId}`), signature);

/**
 * A webhook is signed with the webhook secret (set in the Razorpay
 * dashboard) over the raw body, byte for byte as it arrived.
 */
export const isValidWebhookSignature = (rawBody: Buffer, signature: string): boolean => {
  const secret = process.env.RAZOR_PAYMENTS_WEBHOOK_SECRET;
  if (!secret) throw ErrorResponse.unavailable("Payment webhooks are not configured");
  return safeEqual(hmacHex(secret, rawBody), signature);
};
