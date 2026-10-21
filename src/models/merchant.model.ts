import prisma from "../config/prisma";
import { Db } from "./db";

/** Merchant (prisma/schema.prisma), as the catalog reads it. */

/** The business types a merchant registered with; undefined if no such merchant. */
export const findBusinessTypes = async (
  merchantId: string,
  db: Db = prisma,
): Promise<string[] | undefined> =>
  (
    await db.merchant.findUnique({
      where: { id: merchantId },
      select: { businessTypes: true },
    })
  )?.businessTypes;
