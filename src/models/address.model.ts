import prisma from "../config/prisma";
import type { Address } from "../generated/prisma/client";
import { Db } from "./db";

/** Address (prisma/schema.prisma): a customer's saved delivery addresses. */

/** One of this customer's addresses. Someone else's is simply not found. */
export const findForCustomer = (
  customerId: string,
  addressId: string,
  db: Db = prisma,
): Promise<Address | null> =>
  db.address.findFirst({ where: { id: addressId, customerId } });
