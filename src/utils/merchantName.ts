/** What a shop is called when it has no shop name yet. Never the owner's own name. */
export const MERCHANT_FALLBACK_NAME = "LocalMart Merchant";

/**
 * The name customers, drivers and notifications see for a shop: the shop name, else the registered business
 * name, else a neutral fallback. The owner's personal name (`name`) is private and is never a public name.
 */
export const merchantDisplayName = (m: { shopName?: string | null; businessName?: string | null }): string =>
  m.shopName?.trim() || m.businessName?.trim() || MERCHANT_FALLBACK_NAME;
