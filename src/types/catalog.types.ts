/**
 * Which aisle a product sits in. These slugs are the contract with the
 * client's /category/:slug routes and its catalogue config — changing one
 * breaks a URL, so they are declared once here.
 */
export const CATEGORY_SLUGS = {
  FRESH: "livestock-vegetables",
  GROCERY: "grocery",
  FOOD: "food",
  MEDICINE: "medicine",
} as const;

/** A category's slug: one of the built-in aisles, or any the admin added. */
export type CategorySlug = string;

export const BUILT_IN_SLUG_VALUES: string[] = Object.values(CATEGORY_SLUGS);

/**
 * Below this, the client says how few are left rather than just "in stock".
 * Kept in step with LOW_STOCK_THRESHOLD in the client's catalogue.
 */
export const LOW_STOCK_THRESHOLD = 10;

/**
 * Where a product stands in review. A merchant's proposal is `pending`, and
 * hidden from shoppers and other shops, until an admin approves it. The
 * admin's own products are approved from the start.
 */
export const APPROVAL_STATUS = {
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
} as const;

export type ApprovalStatus = (typeof APPROVAL_STATUS)[keyof typeof APPROVAL_STATUS];

/** The seller name shoppers see for Local Mart's own (warehouse) stock. */
export const LOCAL_MART_SELLER = "Local Mart";

const APPROVAL_STATUS_VALUES = Object.values(APPROVAL_STATUS);

/** Narrows the stored string. The schema's enum allows only these. */
export const toApprovalStatus = (value: string): ApprovalStatus => {
  const status = APPROVAL_STATUS_VALUES.find((s) => s === value);
  if (!status) throw new Error(`Unknown approval status "${value}"`);
  return status;
};
