import Address, { type IAddress } from "../models/Address";
import Cart from "../models/Cart";
import CartItem from "../models/CartItem";
import Customer, { type ICustomer } from "../models/Customer";
import { Doc, toRow, transaction } from "../models/db";
import FavouriteShop from "../models/FavouriteShop";
import Order from "../models/Order";
import { ORDER_STATUS, UNPAID_STATUSES } from "../types/order.types";
import ErrorResponse from "../utils/errorResponse";
import type { LocationDto } from "../types/geo.types";
import { toLocationDto } from "../utils/geo";
import { generateToken } from "../utils/jwt";
import { ROLES } from "../types/auth.types";

export interface CustomerProfile {
  id: string;
  phoneNumber: string;
  name?: string;
  email?: string;
  area?: string;
  isActive: boolean;
}

/** Optional fields are stored as null; the wire shape omits them. */
const orUndefined = <T>(value: T | null): T | undefined => value ?? undefined;

export const toCustomerProfile = (customer: ICustomer): CustomerProfile => ({
  id: customer.id,
  phoneNumber: customer.phoneNumber,
  name: orUndefined(customer.name),
  email: orUndefined(customer.email),
  area: orUndefined(customer.area),
  isActive: customer.isActive,
});

export interface AddressDto {
  id: string;
  label: string;
  line1: string;
  city: string;
  state: string;
  pincode: string;
  /** The pinned door; absent until the customer pins it. */
  location?: LocationDto;
}

export const toAddressDto = (address: IAddress): AddressDto => ({
  id: address.id,
  label: address.label,
  line1: address.line1,
  city: address.city,
  state: address.state,
  pincode: address.pincode,
  location: toLocationDto(address.location, address.locationAccuracyM),
});

/** One of this customer's saved addresses. Someone else's is simply not found. */
export const findCustomerAddress = async (
  customerId: string,
  addressId: string,
): Promise<IAddress | null> => {
  const doc = await Address.findOne({ _id: addressId, customerId }).lean<Doc<IAddress>>();
  return doc && toRow(doc);
};

export const signCustomerToken = (customer: ICustomer): string =>
  generateToken({ id: customer.id, role: ROLES.CUSTOMER });

/** What an order's address snapshot reads after its customer is deleted. */
const REMOVED = "Removed";

/**
 * Deletes a customer and the personal data tied to them. Orders and payments
 * stay for tax and accounting, but lose the address snapshot (street, label,
 * door pin); the city, state and pincode stay, as they say nothing about who
 * lived there. Refused while an order is still with a shop or a driver.
 *
 * Returns the Firebase uid so the caller can remove the sign-in too, which
 * can't happen inside the transaction.
 */
export const deleteCustomerAccount = async (customerId: string): Promise<string> =>
  transaction(async (tx) => {
    const customer = await Customer.findOne({ _id: customerId }, { firebaseUid: 1 }, { session: tx })
      .orFail(() => ErrorResponse.notFound("Customer not found"))
      .lean<Doc<ICustomer>>();

    const finished: string[] = [...UNPAID_STATUSES, ORDER_STATUS.DELIVERED, ORDER_STATUS.REJECTED];
    const open = await Order.exists({ customerId, status: { $nin: finished } }).session(tx);
    if (open) {
      throw ErrorResponse.invalidState(
        "You have an order in progress. You can delete your account once it is delivered.",
      );
    }

    // An unpaid checkout never reached a shop; closing it frees its stock hold.
    await Order.updateMany(
      { customerId, status: ORDER_STATUS.AWAITING_PAYMENT },
      { $set: { status: ORDER_STATUS.CANCELLED } },
      { session: tx },
    );
    await Order.updateMany(
      { customerId },
      {
        $set: {
          addressLabel: REMOVED,
          addressLine1: REMOVED,
          addressLocation: null,
        },
      },
      { session: tx },
    );

    const cart = await Cart.findOne({ customerId }, { _id: 1 }, { session: tx }).lean<{ _id: string }>();
    if (cart) {
      await CartItem.deleteMany({ cartId: cart._id }, { session: tx });
      await Cart.deleteOne({ _id: cart._id }, { session: tx });
    }
    await Address.deleteMany({ customerId }, { session: tx });
    await FavouriteShop.deleteMany({ customerId }, { session: tx });
    await Customer.deleteOne({ _id: customerId }, { session: tx });

    return customer.firebaseUid;
  });
