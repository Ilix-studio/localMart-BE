import { Schema } from "mongoose";

import { id, text, date, uniqueWhenSet } from "./fields";
import { AUTH_PROVIDERS, PROFILE_STATUS, PROFILE_STATUS_VALUES } from "../../types/auth.types";

/**
 * How merchants, drivers and farmers get in (email + password, Google or a
 * phone OTP) and the document hold they share. Each collection repeats these
 * fields, kept in step here.
 */
export interface PartnerFields {
  id: string;
  name: string;
  /** Null only for an account created with a phone OTP. */
  email: string | null;
  phoneNumber: string | null;
  /** The number was proved by a text-message code (a phone sign-up, or an email sign-up that verified it). */
  phoneVerified: boolean;
  /** Absent on Google- and phone-only accounts. Left out of reads like Admin's. */
  password?: string | null;
  provider: string;
  firebaseUid: string | null;
  profileStatus: string;
  /** [{ kind, url, submittedAt }] — an audit trail, only ever read whole. */
  documents: unknown[];
  reviewNote: string | null;
  reviewedAt: Date | null;
  isActive: boolean;
  lastLoginAt: Date | null;
  /** The outstanding password-reset code, hashed. Left out of reads like `password`. */
  passwordReset?: { hash: string; expiresAt: Date; attempts: number; sentAt: Date } | null;
  createdAt: Date;
  updatedAt: Date;
}

export const partnerFields = {
  _id: id,
  name: { type: String, required: true },
  email: text,
  phoneNumber: text,
  phoneVerified: { type: Boolean, default: false },
  password: { type: String, default: null, select: false },
  provider: {
    type: String,
    enum: Object.values(AUTH_PROVIDERS),
    default: AUTH_PROVIDERS.PASSWORD,
  },
  firebaseUid: text,
  profileStatus: {
    type: String,
    enum: PROFILE_STATUS_VALUES,
    default: PROFILE_STATUS.PENDING_DOCUMENTS,
  },
  documents: { type: [Schema.Types.Mixed], default: [] },
  reviewNote: text,
  reviewedAt: date,
  isActive: { type: Boolean, default: true },
  lastLoginAt: date,
  passwordReset: {
    type: new Schema(
      {
        hash: { type: String, required: true },
        expiresAt: { type: Date, required: true },
        attempts: { type: Number, default: 0 },
        sentAt: { type: Date, required: true },
      },
      { _id: false },
    ),
    default: null,
    select: false,
  },
};

export const partnerIndexes = (schema: Schema): void => {
  schema.index({ email: 1 }, uniqueWhenSet("email"));
  schema.index({ firebaseUid: 1 }, uniqueWhenSet("firebaseUid"));
  // The review queue reads by status, newest first.
  schema.index({ profileStatus: 1, createdAt: -1 });
};
