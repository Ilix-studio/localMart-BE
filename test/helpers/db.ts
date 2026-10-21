import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";

import prisma from "../../src/config/prisma";
import {
  ADMIN_DESIGNATIONS,
  AdminDesignation,
  PROFILE_STATUS,
  ROLES,
} from "../../src/types/auth.types";
import { generateToken } from "../../src/utils/jwt";

/** Brings the test database up to the current migrations. Idempotent. */
export const migrate = (): void => {
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: path.resolve(__dirname, "../.."),
    env: process.env,
    stdio: "pipe",
  });
};

/** Empties every table, so each test starts from nothing. */
export const resetDatabase = async (): Promise<void> => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  // Identifiers come from the catalogue above, not from input.
  const list = tables.map((t) => `"${t.tablename}"`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
};

const unique = (): string => randomUUID().slice(0, 8);

export const makeAdmin = async ({
  designation = ADMIN_DESIGNATIONS.MANAGER,
}: { designation?: AdminDesignation } = {}) => {
  const admin = await prisma.admin.create({
    data: {
      name: "Test Admin",
      email: `admin-${unique()}@test.local`,
      password: "unused",
      designation,
    },
  });
  const token = generateToken({ id: admin.id, role: ROLES.ADMIN, designation });
  return { id: admin.id, token };
};

export const makeMerchant = async ({
  name = "Test Shop",
  profileStatus = PROFILE_STATUS.APPROVED,
  businessTypes = ["grocery-store"],
}: { name?: string; profileStatus?: string; businessTypes?: string[] } = {}) => {
  const merchant = await prisma.merchant.create({
    data: {
      name,
      email: `shop-${unique()}@test.local`,
      profileStatus,
      businessTypes,
    },
  });
  return { id: merchant.id, token: generateToken({ id: merchant.id, role: ROLES.MERCHANT }) };
};

export const makeCustomer = async () => {
  const customer = await prisma.customer.create({
    data: {
      firebaseUid: `uid-${unique()}`,
      phoneNumber: `+9190${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
    },
  });
  const address = await prisma.address.create({
    data: {
      customerId: customer.id,
      label: "Home",
      line1: "1 Test Road",
      city: "Guwahati",
      state: "Assam",
      pincode: "781001",
    },
  });
  return {
    id: customer.id,
    addressId: address.id,
    token: generateToken({ id: customer.id, role: ROLES.CUSTOMER }),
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

export const makeProduct = ({ variants, price, ...fields }: ProductFixture) =>
  prisma.product.create({
    data: {
      name: fields.productId,
      image: "/test.png",
      category: "grocery",
      subCategory: "staples",
      ...fields,
      ...(variants
        ? { variants: { create: variants.map((v, position) => ({ ...v, position })) } }
        : { price: price ?? 10, stockCount: fields.stockCount ?? 0 }),
    },
  });

/** A shop selling a catalogue product at its own price and stock. */
export const makeListing = (
  merchantId: string,
  productId: string,
  offer: {
    price?: number;
    stockCount?: number;
    isActive?: boolean;
    variants?: { variantId: string; price: number; stockCount: number }[];
  },
) =>
  prisma.listing.create({
    data: {
      merchant: { connect: { id: merchantId } },
      product: { connect: { productId } },
      isActive: offer.isActive ?? true,
      ...(offer.variants
        ? { variants: { create: offer.variants } }
        : { price: offer.price ?? 10, stockCount: offer.stockCount ?? 0 }),
    },
  });
