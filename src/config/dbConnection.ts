import mongoose from "mongoose";

import { MODELS } from "../models";
import { describeDatabase, getDatabaseUrl, getDbTarget } from "./database";

// Updates are checked against the schema too (enums, minimums), not only
// creates. A conditional $inc is guarded by its filter instead.
mongoose.set("runValidators", true);
// A filter on a field the schema doesn't have is an error, not a match-all.
mongoose.set("strictQuery", "throw");

/**
 * Connects to MongoDB and waits for every collection's indexes.
 *
 * The unique indexes are rules the code relies on (one cart line per
 * product, size and seller; one checkout per Idempotency-Key; one listing
 * per shop and product), so they must exist before the first request.
 */
export const openDatabase = async (url: string = getDatabaseUrl()): Promise<void> => {
  await mongoose.connect(url, { serverSelectionTimeoutMS: 10_000 });
  await Promise.all(MODELS.map((m) => m.init()));
};

export const closeDatabase = (): Promise<void> => mongoose.disconnect();

const connectDB = async () => {
  try {
    await openDatabase();
    console.log(`MongoDB connected 🍃 [${getDbTarget()}] ${describeDatabase(getDatabaseUrl())}`);
  } catch (err) {
    console.error("Error connecting to MongoDB:", err);
    process.exit(1);
  }
};

export default connectDB;
