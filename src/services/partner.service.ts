import type { Model, QueryFilter } from "mongoose";

import { Doc, toRow } from "../models/db";
import Driver from "../models/Driver";
import Farmer from "../models/Farmer";
import Merchant from "../models/Merchant";
import { ERROR_CODES, ErrorCode } from "../utils/errorResponse";
import { generateToken } from "../utils/jwt";
import { matchPassword } from "../utils/password";
import { verifyFirebaseIdToken } from "./firebase.service";
import type { PasswordReset } from "./passwordReset.service";
import {
  PROFILE_STATUS,
  ProfileStatus,
  Role,
  isProfileActive,
} from "../types/auth.types";

/** A document a partner must submit before the profile is released. */
export interface PartnerDocument {
  kind: string;
  /** Where the file lives once uploaded (Cloudinary secure_url). */
  url: string;
  submittedAt: string;
}

/**
 * The fields merchants, drivers and farmers share. Each collection repeats
 * them, so the controller can be written once against this shape.
 */
export interface PartnerRow {
  id: string;
  name: string;
  /** Null only for a farmer who signed up with a phone OTP. */
  email: string | null;
  phoneNumber: string | null;
  phoneVerified?: boolean;
  /** Left out unless the read asks for it (`withPassword`). */
  password?: string | null;
  provider: string;
  firebaseUid: string | null;
  profileStatus: string;
  documents: unknown;
  reviewNote: string | null;
  reviewedAt: Date | null;
  isActive: boolean;
  lastLoginAt: Date | null;
  /** Read only with `withPassword`, like the hash. */
  passwordReset?: PasswordReset | null;
  createdAt: Date;
  /** Merchants only. */
  businessTypes?: string[];
  /** Farmers only: total land, in `landUnit`. */
  landSize?: number | null;
  landUnit?: string;
}

/**
 * What the partner controller needs from a partner collection. Merchants,
 * drivers and farmers are separate models with different types, so this
 * describes just these calls, and one controller serves all three.
 */
export interface PartnerRepo {
  findById(id: string, withPassword?: boolean): Promise<PartnerRow | null>;
  findByEmail(email: string, withPassword?: boolean): Promise<PartnerRow | null>;
  findByFirebaseUid(uid: string): Promise<PartnerRow | null>;
  /** Only accounts whose number was proved by a phone OTP (`provider` phone or `phoneVerified`), not just typed. */
  findByVerifiedPhone(phoneNumber: string): Promise<PartnerRow | null>;
  create(data: Record<string, unknown>): Promise<PartnerRow>;
  /** The partner as changed. A partner deleted meanwhile is a 404. */
  update(id: string, data: Record<string, unknown>): Promise<PartnerRow>;
  list(status?: string): Promise<PartnerRow[]>;
}

/** The fields the three partner collections share, as one model type. */
type PartnerModel = Model<Doc<PartnerRow>>;

const repoFor = (partners: PartnerModel): PartnerRepo => {
  const findOne = async (filter: QueryFilter<Doc<PartnerRow>>, withPassword = false) => {
    const query = partners.findOne(filter);
    // The password hash and reset code are left out of every read unless asked for.
    if (withPassword) query.select("+password +passwordReset");
    const doc = await query.lean<Doc<PartnerRow>>();
    return doc && toRow(doc);
  };

  return {
    findById: (id, withPassword) => findOne({ _id: id }, withPassword),
    findByEmail: (email, withPassword) => findOne({ email }, withPassword),
    findByFirebaseUid: (firebaseUid) => findOne({ firebaseUid }),
    findByVerifiedPhone: (phoneNumber) =>
      findOne({ phoneNumber, $or: [{ provider: "phone" }, { phoneVerified: true }] }),
    create: async (data) => {
      const doc = await partners.create(data);
      // A create hands back every field, the hash included; drop it here too.
      const { password: _hash, ...partner } = toRow(doc.toObject<Doc<PartnerRow>>());
      return partner;
    },
    update: async (id, data) =>
      toRow(
        await partners
          .findOneAndUpdate({ _id: id }, { $set: data }, { returnDocument: "after" })
          .orFail()
          .lean<Doc<PartnerRow>>(),
      ),
    list: async (status) =>
      (
        await partners
          .find(status ? { profileStatus: status } : {})
          .sort({ createdAt: -1, _id: 1 })
          .lean<Doc<PartnerRow>[]>()
      ).map(toRow),
  };
};

export const merchantRepo = repoFor(Merchant as unknown as PartnerModel);
export const driverRepo = repoFor(Driver as unknown as PartnerModel);
export const farmerRepo = repoFor(Farmer as unknown as PartnerModel);

export interface PartnerProfile {
  id: string;
  name: string;
  email?: string;
  phoneNumber?: string;
  provider: string;
  profileStatus: ProfileStatus;
  documents: PartnerDocument[];
  reviewNote?: string;
  /** False while the profile is held — the client shows the hold UI. */
  canOperate: boolean;
  /** Merchants only: what kind of business this is. */
  businessTypes?: string[];
  /** Farmers only: their total land (absent until they enter it), in `landUnit`. */
  landSize?: number;
  landUnit?: string;
}

/** An active account whose profile has been approved may trade. */
export const canOperate = (partner: PartnerRow): boolean =>
  partner.isActive && isProfileActive(partner.profileStatus as ProfileStatus);

export const readDocuments = (partner: PartnerRow): PartnerDocument[] =>
  Array.isArray(partner.documents)
    ? (partner.documents as PartnerDocument[])
    : [];

/** One shape for a partner in every response, merchant or driver. */
export const toPartnerProfile = (partner: PartnerRow): PartnerProfile => ({
  id: partner.id,
  name: partner.name,
  email: partner.email ?? undefined,
  phoneNumber: partner.phoneNumber ?? undefined,
  provider: partner.provider,
  profileStatus: partner.profileStatus as ProfileStatus,
  documents: readDocuments(partner),
  reviewNote: partner.reviewNote ?? undefined,
  canOperate: canOperate(partner),
  ...(partner.businessTypes ? { businessTypes: partner.businessTypes } : {}),
  ...(partner.landUnit !== undefined
    ? {
        landUnit: partner.landUnit,
        ...(partner.landSize != null ? { landSize: partner.landSize } : {}),
      }
    : {}),
});

/** A Firebase sign-in older than this no longer proves who is at the device. */
const FRESH_SIGN_IN_SECONDS = 5 * 60;

export type ConfirmResult =
  | { ok: true }
  | { ok: false; status: number; message: string; code: ErrorCode };

const refused = (status: number, message: string, code: ErrorCode): ConfirmResult => ({
  ok: false,
  status,
  message,
  code,
});

/**
 * Proves the person using a partner's session is that partner, before an
 * action that can't be undone. Either proof will do:
 *
 * - `password`: the account's own password (email sign-up);
 * - `idToken`: a Firebase ID token from a phone-OTP or Google sign-in to the
 *   same Firebase account, made in the last few minutes. The age check is
 *   the point: the Firebase SDK can mint a token from an old sign-in without
 *   asking anything, and that proves nothing.
 *
 * Wrong proof is a 403, not a 401: the session itself is still good.
 */
export const confirmPartner = async (
  repo: PartnerRepo,
  id: string,
  { password, idToken }: { password?: unknown; idToken?: unknown },
): Promise<ConfirmResult> => {
  const partner = await repo.findById(id, true);
  if (!partner) return refused(404, "Account not found", ERROR_CODES.NOT_FOUND);

  if (typeof password === "string" && password !== "") {
    return (await matchPassword(password, partner.password))
      ? { ok: true }
      : refused(403, "Wrong password", ERROR_CODES.INVALID_CREDENTIALS);
  }

  if (typeof idToken === "string" && idToken !== "") {
    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified.ok) {
      return verified.status === 503
        ? verified
        : refused(403, "That code could not be verified. Try again.", ERROR_CODES.INVALID_CREDENTIALS);
    }
    const { uid, auth_time } = verified.decoded;
    if (!partner.firebaseUid || uid !== partner.firebaseUid) {
      return refused(403, "That sign-in is for a different account", ERROR_CODES.INVALID_CREDENTIALS);
    }
    if (Date.now() / 1000 - auth_time > FRESH_SIGN_IN_SECONDS) {
      return refused(403, "That sign-in is too old. Verify again.", ERROR_CODES.INVALID_CREDENTIALS);
    }
    return { ok: true };
  }

  return refused(
    400,
    "Confirm with your password, or a code sent to your phone",
    ERROR_CODES.VALIDATION_FAILED,
  );
};

export const signPartnerToken = (partner: PartnerRow, role: Role): string =>
  generateToken({ id: partner.id, role });

/** Statuses a reviewer may move a profile to. */
export const REVIEWABLE_STATUSES: ProfileStatus[] = [
  PROFILE_STATUS.APPROVED,
  PROFILE_STATUS.REJECTED,
  PROFILE_STATUS.SUSPENDED,
  PROFILE_STATUS.UNDER_REVIEW,
];

/**
 * Where a profile lands after documents are submitted.
 *
 * Re-submitting after a rejection puts the profile back in the queue, but an
 * already-approved partner is not knocked out of service for adding a
 * document — that would take a working shop offline for a routine upload.
 */
export const nextStatusAfterSubmission = (
  current: ProfileStatus,
): ProfileStatus =>
  current === PROFILE_STATUS.APPROVED
    ? PROFILE_STATUS.APPROVED
    : PROFILE_STATUS.UNDER_REVIEW;

/** A suspended account is a decision, not a queue state — no re-submitting. */
export const canSubmitDocuments = (current: ProfileStatus): boolean =>
  current !== PROFILE_STATUS.SUSPENDED;

export interface DocumentSubmission {
  kind: string;
  url: string;
}

/** Validates a submission payload, returning the first problem found. */
export const validateSubmissions = (
  submissions: unknown,
): string | undefined => {
  if (!Array.isArray(submissions) || submissions.length === 0) {
    return "At least one document is required";
  }
  for (const doc of submissions) {
    if (!doc?.kind || !doc?.url) return "Each document needs a kind and a url";
    // Admins open these as links, so only a web address is accepted: a
    // `javascript:` URL would run in the admin's signed-in page.
    if (!isWebUrl(doc.url)) return "Each document url must be an http(s) address";
  }
  return undefined;
};

const isWebUrl = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
};
