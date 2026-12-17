import DeviceToken from "../models/DeviceToken";
import Driver, { type IDriver } from "../models/Driver";
import Listing from "../models/Listing";
import Merchant, { type IMerchant } from "../models/Merchant";
import Order from "../models/Order";
import Product from "../models/Product";
import { Doc, transaction } from "../models/db";
import { DRIVER_ACTIVE_STATUSES, ORDER_STATUS, UNPAID_STATUSES } from "../types/order.types";
import ErrorResponse from "../utils/errorResponse";

/**
 * Deleting a merchant or driver removes the account and what only the account
 * needed (listings, push tokens). Orders and wallet entries stay for tax and
 * accounting, as they do for a deleted customer. Both are refused while an
 * order is still in their hands, so nobody is left waiting on a deleted shop
 * or a driver who no longer exists.
 *
 * Each returns the Firebase uid (or null) so the caller can remove the
 * sign-in too, which can't happen inside the transaction.
 */

/** A shop's orders are done once delivered, rejected, or never paid for. */
const SHOP_FINISHED: string[] = [...UNPAID_STATUSES, ORDER_STATUS.DELIVERED, ORDER_STATUS.REJECTED];

export const deleteMerchantAccount = async (merchantId: string): Promise<string | null> =>
  transaction(async (tx) => {
    const merchant = await Merchant.findOne({ _id: merchantId }, { firebaseUid: 1 }, { session: tx })
      .orFail(() => ErrorResponse.notFound("Merchant not found"))
      .lean<Doc<IMerchant>>();

    const open = await Order.exists({ merchantId, status: { $nin: SHOP_FINISHED } }).session(tx);
    if (open) {
      throw ErrorResponse.invalidState(
        "You have an order in progress. You can delete your account once every order is delivered or closed.",
      );
    }

    await Listing.deleteMany({ merchantId }, { session: tx });
    await DeviceToken.deleteMany({ merchantId }, { session: tx });
    // Catalogue products a shop proposed belong to the catalogue; only the link to the person goes.
    await Product.updateMany({ merchantId }, { $set: { merchantId: null } }, { session: tx });
    await Merchant.deleteOne({ _id: merchantId }, { session: tx });

    return merchant.firebaseUid ?? null;
  });

export const deleteDriverAccount = async (driverId: string): Promise<string | null> =>
  transaction(async (tx) => {
    const driver = await Driver.findOne({ _id: driverId }, { firebaseUid: 1 }, { session: tx })
      .orFail(() => ErrorResponse.notFound("Driver not found"))
      .lean<Doc<IDriver>>();

    const open = await Order.exists({ driverId, status: { $in: DRIVER_ACTIVE_STATUSES } }).session(tx);
    if (open) {
      throw ErrorResponse.invalidState(
        "You have a delivery in progress. You can delete your account once it is delivered.",
      );
    }

    await DeviceToken.deleteMany({ driverId }, { session: tx });
    await Driver.deleteOne({ _id: driverId }, { session: tx });

    return driver.firebaseUid ?? null;
  });
