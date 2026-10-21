import { Response } from "express";

/** Where a page sits in a list. Sent as `meta` alongside the page's rows. */
export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export const pageMeta = (page: number, limit: number, total: number): PageMeta => ({
  page,
  limit,
  total,
  totalPages: Math.ceil(total / limit),
});

interface SuccessOptions {
  /** 200 unless said otherwise; 201 for a create. */
  status?: number;
  message?: string;
  meta?: object;
}

/**
 * Sends the success envelope every route uses:
 * `{ success: true, message?, count?, data, meta? }`.
 *
 * `count` is added for lists, as the list endpoints have always sent it.
 * Failures never come through here: throw an ErrorResponse and
 * errorMiddleware shapes the reply.
 */
export const sendSuccess = <T>(
  res: Response,
  data: T,
  { status = 200, message, meta }: SuccessOptions = {},
): void => {
  res.status(status).json({
    success: true,
    ...(message ? { message } : {}),
    ...(Array.isArray(data) ? { count: data.length } : {}),
    data,
    ...(meta ? { meta } : {}),
  });
};
