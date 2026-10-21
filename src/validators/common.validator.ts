import { z } from "zod";

/** A required, trimmed, non-empty string of at most `max` characters. */
export const text = (max: number) => z.string().trim().min(1).max(max);

/** A query parameter that may be sent empty (`?category=`), which means "not set". */
export const optionalParam = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

/** `?page=&limit=` for a list. `maxLimit` is also the default page size. */
export const pagination = (maxLimit: number) => ({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(maxLimit).default(maxLimit),
});

/**
 * The client's key for a request it may retry (checkout). Optional, but a
 * client that sends one never double-books on a retry.
 */
export const idempotencyHeaders = z.object({
  "idempotency-key": z.string().trim().min(8).max(128).optional(),
});
