import { ORDER_STATUS, type OrderStatus } from "../types/order.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";

/*
 * The one table of how an order may move, and who may move it. Controllers and jobs ask here before they write;
 * the database update that follows is still guarded on the status that was read, so two writers racing can't
 * both apply a move. Nothing about an order's state is decided in the apps.
 *
 *   awaiting_payment -> placed | cancelled          system (the payment confirming, or the checkout lapsing)
 *   placed           -> accepted                    merchant
 *   placed           -> rejected                    merchant, or system (the shop never answered)
 *   accepted         -> packing                     merchant
 *   packing          -> ready                       merchant
 *   ready            -> out_for_delivery            driver (and only the driver who holds it)
 *   out_for_delivery -> delivered                   driver
 *
 * delivered, rejected and cancelled are final: nothing leaves them, so a refunded or ended order can't be fulfilled.
 */

export type Actor = "merchant" | "driver" | "system" | "admin";

const RULES: Partial<Record<OrderStatus, Partial<Record<OrderStatus, Actor[]>>>> = {
  [ORDER_STATUS.AWAITING_PAYMENT]: {
    [ORDER_STATUS.PLACED]: ["system"],
    [ORDER_STATUS.CANCELLED]: ["system"],
  },
  [ORDER_STATUS.PLACED]: {
    [ORDER_STATUS.ACCEPTED]: ["merchant"],
    [ORDER_STATUS.REJECTED]: ["merchant", "system"],
  },
  [ORDER_STATUS.ACCEPTED]: { [ORDER_STATUS.PACKING]: ["merchant"] },
  [ORDER_STATUS.PACKING]: { [ORDER_STATUS.READY]: ["merchant"] },
  [ORDER_STATUS.READY]: { [ORDER_STATUS.OUT_FOR_DELIVERY]: ["driver"] },
  [ORDER_STATUS.OUT_FOR_DELIVERY]: { [ORDER_STATUS.DELIVERED]: ["driver"] },
};

export const canTransition = (from: string, to: string, actor: Actor): boolean =>
  (RULES[from as OrderStatus]?.[to as OrderStatus] ?? []).includes(actor);

/** The statuses this actor may move an order to from `from`. */
export const nextStatuses = (from: string, actor: Actor): OrderStatus[] =>
  Object.entries(RULES[from as OrderStatus] ?? {}).flatMap(([to, actors]) => (actors?.includes(actor) ? [to as OrderStatus] : []));

/** Throws 409 (and logs the attempt) unless this actor may move an order from `from` to `to`. */
export const assertTransition = (from: string, to: string | undefined, actor: Actor, orderId?: string): void => {
  if (to && canTransition(from, to, actor)) return;
  logger.warn("Invalid order transition refused", { event: "order.invalid_transition", orderId, from, to: to ?? null, actor });
  throw new ErrorResponse(`Cannot move an order from ${from} to ${to ?? "nothing"}`, 409, ERROR_CODES.VALIDATION_FAILED);
};
