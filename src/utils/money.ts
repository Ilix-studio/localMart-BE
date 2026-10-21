import type { Prisma } from "../generated/prisma/client";

/**
 * Prices are stored in rupees (Decimal(10, 2)) and summed in whole paise, so
 * a cart total never picks up float error. Decimal arithmetic, not Number.
 */
export const toPaise = (rupees: Prisma.Decimal): number =>
  rupees.times(100).toNumber();

/** Paise as rupees, for the wire, where prices have always been rupees. */
export const toRupees = (paise: number): number => paise / 100;

/** Paise as a two-decimal rupee string, for writing a Decimal column. */
export const toRupeeDecimal = (paise: number): string => (paise / 100).toFixed(2);
