/** Who a wallet belongs to. */
export const WALLET_OWNER = { MERCHANT: "merchant", DRIVER: "driver" } as const;
export type WalletOwner = (typeof WALLET_OWNER)[keyof typeof WALLET_OWNER];

/**
 * An earning is `held` until its release time, then `available` (due to be paid to the bank), then `paid`
 * once the transfer was made. `reversed` is an earning taken back while it was still held.
 */
export const WALLET_ENTRY_STATUS = {
  HELD: "held",
  AVAILABLE: "available",
  PAID: "paid",
  REVERSED: "reversed",
} as const;

/** How long an earning is held after delivery, in hours. */
export const walletHoldHours = (): number => {
  const hours = Number(process.env.WALLET_HOLD_HOURS ?? 48);
  return Number.isFinite(hours) && hours >= 0 ? hours : 48;
};

/** The share of a shop's item total Local Mart keeps, in percent. 0 until the business decides. */
export const merchantCommissionPercent = (): number => {
  const percent = Number(process.env.MERCHANT_COMMISSION_PERCENT ?? 0);
  return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : 0;
};
