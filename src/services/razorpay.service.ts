import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import ErrorResponse from "../utils/errorResponse";

/** Overridable so tests can point at a fake server. */
const apiBase = (): string => process.env.RAZORPAY_BASE_URL || "https://api.razorpay.com/v1";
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
  const res = await fetch(`${apiBase()}/orders`, {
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

// ---- Refunds and reconciliation ----

/**
 * A refused or failed Razorpay call, with what the caller needs to decide whether to try again. Messages
 * carry Razorpay's description only: never the keys, and never the request's payment details.
 */
export class RazorpayApiError extends Error {
  constructor(
    message: string,
    /** The HTTP status; 0 when Razorpay couldn't be reached at all (network, timeout). */
    readonly httpStatus: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "RazorpayApiError";
  }

  /**
   * Worth trying again later with the same request: Razorpay unreachable or erroring, rate limited, or still
   * working on the same idempotency key (409). A 4xx that says the request itself is wrong is not.
   */
  get recoverable(): boolean {
    return this.httpStatus === 0 || this.httpStatus >= 500 || this.httpStatus === 429 || this.httpStatus === 409;
  }
}

const razorpayCall = async <T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> => {
  const { keyId, keySecret } = getKeys();
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  let res: Response;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      method,
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new RazorpayApiError(`Could not reach Razorpay: ${(err as Error).message}`, 0);
  }
  const payload = (await res.json().catch(() => undefined)) as
    | { error?: { code?: string; description?: string } }
    | undefined;
  if (!res.ok) {
    throw new RazorpayApiError(
      payload?.error?.description ?? `Razorpay answered ${res.status}`,
      res.status,
      payload?.error?.code,
    );
  }
  return payload as T;
};

const razorpayRefundSchema = z.object({
  id: z.string().startsWith("rfnd_"),
  payment_id: z.string(),
  amount: z.number().int(),
  status: z.string(),
});

export type RazorpayRefund = z.output<typeof razorpayRefundSchema>;

/**
 * Refunds a captured payment, in whole or in part. `idempotencyKey` goes in Razorpay's X-Refund-Idempotency
 * header (10+ letters, digits, hyphens or underscores): a retry with the same key and body returns the first
 * refund instead of making a second, which is what makes retrying after a timeout safe.
 */
export const createRefund = async (input: {
  providerPaymentId: string;
  amountPaise: number;
  receipt: string;
  idempotencyKey: string;
  notes?: Record<string, string>;
}): Promise<RazorpayRefund> => {
  const reply = await razorpayCall<unknown>(
    "POST",
    `/payments/${encodeURIComponent(input.providerPaymentId)}/refund`,
    { amount: input.amountPaise, receipt: input.receipt, notes: input.notes ?? {} },
    { "X-Refund-Idempotency": input.idempotencyKey },
  );
  const parsed = razorpayRefundSchema.safeParse(reply);
  if (!parsed.success) throw new RazorpayApiError("Razorpay sent an unexpected refund reply", 502);
  return parsed.data;
};

/** A refund as Razorpay has it now: the source of truth for whether it really went through. */
export const fetchRefund = async (providerRefundId: string): Promise<RazorpayRefund> => {
  const reply = await razorpayCall<unknown>("GET", `/refunds/${encodeURIComponent(providerRefundId)}`);
  const parsed = razorpayRefundSchema.safeParse(reply);
  if (!parsed.success) throw new RazorpayApiError("Razorpay sent an unexpected refund reply", 502);
  return parsed.data;
};

const orderPaymentsSchema = z.object({
  items: z.array(z.object({ id: z.string(), status: z.string(), amount: z.number().int() })),
});

/** The payments Razorpay has for one of our checkouts (its order), to find one that was captured. */
export const fetchOrderPayments = async (
  providerOrderId: string,
): Promise<{ id: string; status: string; amount: number }[]> => {
  const reply = await razorpayCall<unknown>("GET", `/orders/${encodeURIComponent(providerOrderId)}/payments`);
  const parsed = orderPaymentsSchema.safeParse(reply);
  if (!parsed.success) throw new RazorpayApiError("Razorpay sent an unexpected payments reply", 502);
  return parsed.data.items;
};
