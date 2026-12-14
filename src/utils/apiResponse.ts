/**
 * The success envelope every route sends, written inline by each controller:
 * `res.status(200).json({ success: true, message?, count?, data, meta? })`,
 * with `count` on lists and `meta` on paged ones. Failures never take this
 * shape by hand: throw an ErrorResponse and errorMiddleware shapes the reply.
 */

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
