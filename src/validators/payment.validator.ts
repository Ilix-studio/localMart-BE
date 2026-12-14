import { z } from "zod";

const signature = z.string().regex(/^[a-f0-9]{64}$/, "Not a Razorpay signature");

export const paymentParams = z.object({ paymentId: z.uuid() });

/**
 * Razorpay Checkout's success callback, forwarded as-is. The field names are
 * Razorpay's own, so the client passes the callback through untouched.
 */
export const verifyPaymentSchema = z.object({
  razorpay_order_id: z.string().regex(/^order_\w+$/),
  razorpay_payment_id: z.string().regex(/^pay_\w+$/),
  razorpay_signature: signature,
});

export const webhookHeaders = z.object({ "x-razorpay-signature": signature });

/**
 * The part of a Razorpay webhook this server reads. `payment.captured`,
 * `order.paid` and `payment.failed` all carry the payment entity.
 */
export const webhookEventSchema = z.object({
  event: z.string(),
  payload: z.object({
    payment: z
      .object({
        entity: z.object({
          id: z.string(),
          order_id: z.string().nullish(),
          error_description: z.string().nullish(),
        }),
      })
      .optional(),
    refund: z
      .object({
        entity: z.object({
          id: z.string(),
          payment_id: z.string().nullish(),
          receipt: z.string().nullish(),
          status: z.string().nullish(),
        }),
      })
      .optional(),
  }),
});

export type VerifyPaymentInput = z.output<typeof verifyPaymentSchema>;
