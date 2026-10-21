import type { ITXClientDenyList } from "@prisma/client/runtime/client";

import prisma from "../config/prisma";

/**
 * What a model query runs on: the shared client by default, or the
 * transaction a service opened. Every model function takes one as its last
 * argument, so a service can make several of them commit together.
 *
 * Typed from this app's client rather than Prisma.TransactionClient: the
 * client hides password columns (`omit` in config/prisma), and the default
 * transaction type doesn't know that.
 */
export type Db = Omit<typeof prisma, ITXClientDenyList>;

/** Runs `work` in one transaction: all of its writes commit, or none do. */
export const transaction = <T>(
  work: (tx: Db) => Promise<T>,
  options?: { timeout?: number },
): Promise<T> => prisma.$transaction(work, options);
