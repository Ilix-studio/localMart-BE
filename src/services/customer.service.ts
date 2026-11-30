import Address, { type IAddress } from "../models/Address";
import type { ICustomer } from "../models/Customer";
import { Doc, toRow } from "../models/db";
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
