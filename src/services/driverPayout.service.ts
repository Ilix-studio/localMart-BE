/*
 * Driver compensation: the calculation, NOT yet in use.
 *
 * Today every delivery pays a fixed DRIVER_PAYOUT_RUPEES (types/order.types.ts), set when the order is made.
 * This is the proposed distance-based formula as a pure function, so it can be reviewed and tested before any
 * earnings change. Nothing calls it: switching it on (and choosing the numbers) needs business approval. See
 * docs/production-remediation.md, "Driver compensation".
 *
 *   payout = clamp( base + perKm * billableKm + perWaitMinute * billableWait + adjustments , min, max )
 *
 * All amounts are in paise, so nothing is lost to floating point. The server computes it from distances it
 * measured itself (never from the app) and stores the result, and the distance it used, on the order.
 */

export interface PayoutConfig {
  basePaise: number;
  perKmPaise: number;
  /** Distance included in the base fee. */
  freeKm: number;
  /** Waiting at the shop is paid only past this many minutes. */
  freeWaitMinutes: number;
  perWaitMinutePaise: number;
  minPaise: number;
  /** 0 means no ceiling. */
  maxPaise: number;
  /** Paid when a driver who was already travelling is released from a delivery (e.g. the shop cancelled). */
  cancellationPaise: number;
}

export interface PayoutInput {
  /** Road distance, shop to door, plus the leg from the driver to the shop when known. */
  distanceKm: number;
  waitMinutes?: number;
  /** A one-off change an admin made, in paise (negative to deduct). */
  adjustmentPaise?: number;
  cancelledAfterAssignment?: boolean;
}

export interface PayoutBreakdown {
  basePaise: number;
  distancePaise: number;
  waitPaise: number;
  adjustmentPaise: number;
  totalPaise: number;
}

export const computeDriverPayout = (config: PayoutConfig, input: PayoutInput): PayoutBreakdown => {
  if (input.cancelledAfterAssignment) {
    return { basePaise: 0, distancePaise: 0, waitPaise: 0, adjustmentPaise: 0, totalPaise: config.cancellationPaise };
  }
  const km = Math.max(0, input.distanceKm);
  const wait = Math.max(0, input.waitMinutes ?? 0);
  const distancePaise = Math.round(Math.max(0, km - config.freeKm) * config.perKmPaise);
  const waitPaise = Math.round(Math.max(0, wait - config.freeWaitMinutes) * config.perWaitMinutePaise);
  const adjustmentPaise = Math.round(input.adjustmentPaise ?? 0);

  const raw = config.basePaise + distancePaise + waitPaise + adjustmentPaise;
  const floored = Math.max(config.minPaise, raw);
  const totalPaise = config.maxPaise > 0 ? Math.min(config.maxPaise, floored) : floored;
  return { basePaise: config.basePaise, distancePaise, waitPaise, adjustmentPaise, totalPaise };
};
