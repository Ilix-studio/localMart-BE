import mongoose, { type ClientSession } from "mongoose";

/**
 * What a model query runs on: the transaction a service opened, or nothing
 * for a standalone query. Every model function takes one as its last
 * argument, so a service can make several of them commit together.
 */
export type Db = ClientSession | undefined;

/**
 * Runs `work` in one transaction: all of its writes commit, or none do.
 *
 * MongoDB answers two transactions writing the same document with a write
 * conflict rather than making one wait, and Mongoose re-runs `work` when that
 * happens. So `work` must only touch the database (no outside calls), and its
 * queries must run one after another on `tx`, never in parallel.
 *
 * Needs a replica set: MongoDB Atlas always is one, and the local container
 * (docker-compose.mongo.yml) is started as a single-node one.
 */
export const transaction = <T>(work: (tx: ClientSession) => Promise<T>): Promise<T> =>
  mongoose.connection.transaction(work);

/**
 * A stored document: the row the services work with, its id kept under
 * MongoDB's `_id`. Ids are UUID strings, as they were in Postgres, so the
 * apps and every token already issued see no difference.
 */
export type Doc<T extends { id: string }> = Omit<T, "id"> & { _id: string };

/** A document as a row: `_id` renamed `id`. */
export type Row<D extends { _id: string }> = Omit<D, "_id"> & { id: string };

/**
 * A document read with `.lean()` back as a row: `_id` becomes `id`, first,
 * as the apps expect. Works on a whole document or a projection of one.
 */
export const toRow = <D extends { _id: string }>(doc: D): Row<D> => {
  const { _id, ...rest } = doc;
  return { id: _id, ...rest } as Row<D>;
};

/** A regular expression matching `text` literally, for a case-insensitive "contains". */
export const containing = (text: string): RegExp =>
  new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
