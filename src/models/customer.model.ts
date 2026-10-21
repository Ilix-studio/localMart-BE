import prisma from "../config/prisma";
import type { Db } from "./db";

/** Customers created in [from, to); `to` open-ended when omitted. */
export const countCreatedBetween = (from: Date, to?: Date, db: Db = prisma) =>
  db.customer.count({ where: { createdAt: { gte: from, ...(to ? { lt: to } : {}) } } });

export const countAll = (db: Db = prisma) => db.customer.count();

/** Customers who signed in at or after `since`. */
export const countSignedInSince = (since: Date, db: Db = prisma) =>
  db.customer.count({ where: { lastLoginAt: { gte: since } } });

/**
 * How many customers last signed in at each hour of the day (0-23, shop
 * time) since `since`. Only each customer's latest sign-in is stored, so
 * this is the best the database can say about when people open the app.
 */
export const countSignInsByHour = async (
  since: Date,
  timeZone: string,
  db: Db = prisma,
): Promise<{ hour: number; count: number }[]> => {
  const rows = await db.$queryRaw<{ hour: number; count: number }[]>`
    SELECT EXTRACT(HOUR FROM "lastLoginAt" AT TIME ZONE ${timeZone})::int AS hour,
           COUNT(*)::int AS count
    FROM "Customer"
    WHERE "lastLoginAt" >= ${since}
    GROUP BY 1`;
  return rows;
};
