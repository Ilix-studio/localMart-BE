import { Schema, model } from "mongoose";

import { date, id, options, text } from "./shared/fields";
import { WALLET_ENTRY_STATUS, WALLET_OWNER } from "../types/wallet.types";
import { type Doc } from "./db";

/**
 * One earning in a merchant's or driver's wallet, for one delivered order. Amounts are in paise. Money isn't
 * sent to the bank at delivery: it sits `held` until `releaseAt`, becomes `available`, and is `paid` when the
 * transfer is recorded. `key` is unique, so crediting an order twice changes nothing.
 */
export interface IWalletEntry {
  id: string;
  ownerType: string;
  ownerId: string;
  orderId: string;
  orderNumber: number;
  /** What the shop sold (before commission); equals `amountPaise` for a driver. */
  grossPaise: number;
  commissionPaise: number;
  /** What the owner gets. */
  amountPaise: number;
  status: string;
  releaseAt: Date;
  releasedAt: Date | null;
  paidAt: Date | null;
  /** The bank transfer's reference, set when the entry is paid. */
  payoutRef: string | null;
  /** "admin:<id>" who recorded the transfer. */
  paidBy: string | null;
  key: string;
  createdAt: Date;
  updatedAt: Date;
}

const WalletEntrySchema = new Schema<Doc<IWalletEntry>>(
  {
    _id: id,
    ownerType: { type: String, required: true, enum: Object.values(WALLET_OWNER) },
    ownerId: { type: String, required: true },
    orderId: { type: String, required: true },
    orderNumber: { type: Number, required: true },
    grossPaise: { type: Number, required: true, min: 0 },
    commissionPaise: { type: Number, required: true, min: 0 },
    amountPaise: { type: Number, required: true, min: 0 },
    status: { type: String, enum: Object.values(WALLET_ENTRY_STATUS), default: WALLET_ENTRY_STATUS.HELD },
    releaseAt: { type: Date, required: true },
    releasedAt: date,
    paidAt: date,
    payoutRef: text,
    paidBy: text,
    key: { type: String, required: true },
  },
  options,
);
WalletEntrySchema.index({ key: 1 }, { unique: true });
WalletEntrySchema.index({ ownerType: 1, ownerId: 1, createdAt: -1 });
WalletEntrySchema.index({ ownerType: 1, ownerId: 1, status: 1 });
// The release sweeper reads held entries by when they fall due.
WalletEntrySchema.index({ status: 1, releaseAt: 1 });
WalletEntrySchema.index({ orderId: 1 });

export default model<Doc<IWalletEntry>>("WalletEntry", WalletEntrySchema);
