import { randomUUID } from "node:crypto";

import { closeDatabase, openDatabase } from "../../src/config/dbConnection";
import { Doc, toRow } from "../../src/models/db";
import { MODELS } from "../../src/models";
import Address from "../../src/models/Address";
import Admin from "../../src/models/Admin";
import Customer from "../../src/models/Customer";
import Listing, { type IListing } from "../../src/models/Listing";
import Merchant from "../../src/models/Merchant";
import Product, { type IProduct } from "../../src/models/Product";
import {
  ADMIN_DESIGNATIONS,
  AdminDesignation,
  PROFILE_STATUS,
  ROLES,
} from "../../src/types/auth.types";
import { generateToken } from "../../src/utils/jwt";

/** Connects to the test database and builds its indexes. Idempotent. */
export const connect = (): Promise<void> => openDatabase();

export const disconnect = (): Promise<void> => closeDatabase();

/**
 * Empties every collection, so each test starts from nothing. The indexes
 * stay, and the order-number counter starts again from 1.
 */
export const resetDatabase = async (): Promise<void> => {
  await Promise.all(MODELS.map((model) => model.collection.deleteMany({})));
};

const unique = (): string => randomUUID().slice(0, 8);

export const makeAdmin = async ({
  designation = ADMIN_DESIGNATIONS.MANAGER,
}: { designation?: AdminDesignation } = {}) => {
  const admin = await Admin.create({
    name: "Test Admin",
    email: `admin-${unique()}@test.local`,
    password: "unused",
    designation,
  });
  const token = generateToken({ id: admin._id, role: ROLES.ADMIN, designation });
  return { id: admin._id, token };
};

export const makeMerchant = async ({
  name = "Test Shop",
  profileStatus = PROFILE_STATUS.APPROVED,
  businessTypes = ["grocery-store"],
}: { name?: string; profileStatus?: string; businessTypes?: string[] } = {}) => {
  const merchant = await Merchant.create({
    name,
    // The tests mean this as the shop's public name; the owner's own name is never shown publicly.
    shopName: name,
    email: `shop-${unique()}@test.local`,
    profileStatus,
    businessTypes,
  });
  return { id: merchant._id, token: generateToken({ id: merchant._id, role: ROLES.MERCHANT }) };
};

export const makeCustomer = async () => {
  const customer = await Customer.create({
    firebaseUid: `uid-${unique()}`,
    phoneNumber: `+9190${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
  });
  const address = await Address.create({
    customerId: customer._id,
    label: "Home",
    line1: "1 Test Road",
    city: "Guwahati",
    state: "Assam",
    pincode: "781001",
  });
  return {
    id: customer._id,
    addressId: address._id,
    token: generateToken({ id: customer._id, role: ROLES.CUSTOMER }),
  };
};

interface ProductFixture {
  productId: string;
  name?: string;
  category?: string;
  price?: number;
  stockCount?: number;
  merchantId?: string;
  isActive?: boolean;
  requiresPrescription?: boolean;
  variants?: { variantId: string; label: string; price: number; stockCount: number }[];
}

export const makeProduct = async ({ variants, price, ...fields }: ProductFixture): Promise<IProduct> =>
  toRow(
    (
      await Product.create({
        name: fields.productId,
        image: "/test.png",
        category: "grocery",
        subCategory: "staples",
        ...fields,
        ...(variants
          ? { variants }
          : { price: price ?? 10, stockCount: fields.stockCount ?? 0 }),
      })
    ).toObject<Doc<IProduct>>(),
  );

/** A shop selling a catalogue product at its own price and stock. */
export const makeListing = async (
  merchantId: string,
  productId: string,
  offer: {
    price?: number;
    stockCount?: number;
    isActive?: boolean;
    variants?: { variantId: string; price: number; stockCount: number }[];
  },
): Promise<IListing> => {
  const product = await Product.findOne({ productId }).orFail().lean<Doc<IProduct>>();
  return toRow(
    (
      await Listing.create({
        merchantId,
        productRef: product._id,
        isActive: offer.isActive ?? true,
        ...(offer.variants
          ? { variants: offer.variants }
          : { price: offer.price ?? 10, stockCount: offer.stockCount ?? 0 }),
      })
    ).toObject<Doc<IListing>>(),
  );
};
