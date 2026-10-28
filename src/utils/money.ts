/**
 * Prices are stored in rupees, with at most two decimals (the validators hold
 * that), and summed in whole paise, so a cart total never picks up float
 * error: 0.1 + 0.2 is not 0.3, but 10 + 20 is 30.
 */
export const toPaise = (rupees: number): number => Math.round(rupees * 100);

/** Paise as rupees, for storing and for the wire, where prices have always been rupees. */
export const toRupees = (paise: number): number => paise / 100;
