import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { resendConfigured } from "../config/resend";
import { cloudinaryConfigured } from "../config/cloudinaryConfig";
import { uploadBuffer } from "../config/helperUpload";
import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { verifyFirebaseIdToken } from "../services/firebase.service";
import {
  PartnerRepo,
  REVIEWABLE_STATUSES,
  canOperate,
  canSubmitDocuments,
  nextStatusAfterSubmission,
  readDocuments,
  signPartnerToken,
  toPartnerProfile,
  validateSubmissions,
} from "../services/partner.service";
import {
  RESET_CODE_TTL_MS,
  checkResetCode,
  generateResetCode,
  hashResetCode,
  resetSentTooRecently,
  sendResetCodeEmail,
} from "../services/passwordReset.service";
import { hashPassword, matchPassword } from "../utils/password";
import {
  AUTH_PROVIDERS,
  AuthedRequest,
  PROFILE_STATUS,
  ProfileStatus,
  Role,
} from "../types/auth.types";

/**
 * Merchant and driver endpoints are identical in shape — same sign-in, same
 * document hold — so both route files mount handlers built here against
 * their own table.
 *
 * @param repo   the partner table to read and write.
 * @param label  how to name this partner kind in messages ("Merchant").
 * @param role   the role reported back to the client.
 */
const EMAIL_PATTERN = /^\w+([.-]?\w+)*@\w+([.-]?\w+)*(\.\w{2,3})+$/;
const PHONE_PATTERN = /^[6-9]\d{9}$/;

/** Extra signup fields a partner kind needs (a merchant's business type). */
export interface SignupExtras {
  /** Reads and checks the body; returns columns to store, or a message to reject with. */
  fromBody(body: Record<string, unknown>): { data: Record<string, unknown> } | { error: string };
}

export const createPartnerController = (
  repo: PartnerRepo,
  label: string,
  role: Role,
  extras?: SignupExtras,
) => ({
  /**
   * @desc    Register a partner. The profile starts held. With `phoneIdToken`
   *          (a Firebase phone-OTP ID token for the number typed) the phone is
   *          stored as verified, so a later text-message sign-in finds this account.
   * @route   POST /register
   * @access  Public
   */
  register: asyncHandler(async (req: Request, res: Response) => {
    const { name, email, password, phoneNumber, phoneIdToken } = req.body;

    if (!name || !email || !password) {
      throw ErrorResponse.validation("Name, email and password are required");
    }

    if (String(password).length < 6) {
      throw ErrorResponse.validation("Password must be at least 6 characters");
    }
    if (String(password).length > 128) {
      throw ErrorResponse.validation("Password must be at most 128 characters");
    }

    const cleanName = String(name).replace(/\s+/g, " ").trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      throw ErrorResponse.validation("Name must be 2 to 80 characters");
    }

    if (String(email).trim().length > 254) {
      throw ErrorResponse.validation("Please add a valid email");
    }

    const normalisedEmail = String(email).toLowerCase().trim();

    if (!EMAIL_PATTERN.test(normalisedEmail)) {
      throw ErrorResponse.validation("Please add a valid email");
    }

    if (phoneNumber && !PHONE_PATTERN.test(String(phoneNumber).trim())) {
      throw ErrorResponse.validation("Please provide a valid 10-digit phone number");
    }

    if (await repo.findByEmail(normalisedEmail)) {
      throw ErrorResponse.conflict(`A ${label.toLowerCase()} with this email already exists`);
    }

    const extra = extras?.fromBody(req.body);
    if (extra && "error" in extra) {
      throw ErrorResponse.validation(extra.error);
    }

    // Only the decoded token proves the number; the typed one must match it.
    let verifiedPhone: { phone: string; uid: string } | undefined;
    if (phoneIdToken) {
      const verified = await verifyFirebaseIdToken(String(phoneIdToken));
      if (!verified.ok) {
        logger.info(`Failed ${label} registration: phone token rejected`);
        throw new ErrorResponse(verified.message, verified.status, verified.code);
      }
      const { uid, phone_number } = verified.decoded;
      if (!phone_number) {
        throw ErrorResponse.validation("A verified phone number is required");
      }
      const phone = phone_number.replace(/\D/g, "").slice(-10);
      if (phoneNumber && String(phoneNumber).trim() !== phone) {
        throw ErrorResponse.validation("The verified phone number does not match the one entered");
      }
      if ((await repo.findByFirebaseUid(uid)) ?? (await repo.findByVerifiedPhone(phone))) {
        throw ErrorResponse.conflict(
          `A ${label.toLowerCase()} with this phone number already exists. Sign in with a text-message code.`,
        );
      }
      verifiedPhone = { phone, uid };
    }

    // profileStatus is never taken from the body — a registration that could
    // set it to "approved" would hand out an unreviewed partner.
    const partner = await repo.create({
      name: cleanName,
      email: normalisedEmail,
      password: await hashPassword(String(password)),
      phoneNumber: verifiedPhone?.phone ?? (phoneNumber ? String(phoneNumber).trim() : undefined),
      ...(verifiedPhone ? { phoneVerified: true, firebaseUid: verifiedPhone.uid } : {}),
      provider: AUTH_PROVIDERS.PASSWORD,
      profileStatus: PROFILE_STATUS.PENDING_DOCUMENTS,
      ...(extra?.data ?? {}),
    });

    const token = signPartnerToken(partner, role);
    logger.info(`${label} registered: ${partner.email}`);

    res.status(201).json({
      success: true,
      message: "Registration successful. Upload your documents for review.",
      data: {
        id: partner.id,
        name: partner.name,
        email: partner.email,
        role,
        profileStatus: partner.profileStatus,
        canOperate: canOperate(partner),
        ...(partner.businessTypes ? { businessTypes: partner.businessTypes } : {}),
        token,
      },
    });
  }),

  /**
   * @desc    Sign in with email and password
   * @route   POST /login
   * @access  Public
   *
   * A held partner still gets a token: they need to be inside to upload
   * documents and watch their status. The hold is enforced per-route by
   * requireApprovedProfile, not at this gate.
   */
  login: asyncHandler(async (req: Request, res: Response) => {
    const { email, password } = req.body;

    if (!email || !password) {
      throw ErrorResponse.validation("Email and password are required");
    }

    const partner = await repo.findByEmail(
      String(email).toLowerCase().trim(),
      true,
    );

    // One response for both failures, so this cannot enumerate accounts.
    if (!partner || !(await matchPassword(String(password), partner.password))) {
      logger.info(`Failed ${label} login: ${email}`);
      throw ErrorResponse.invalidCredentials("Invalid credentials");
    }

    if (!partner.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    const signedIn = await repo.update(partner.id, {
      lastLoginAt: new Date(),
    });

    const token = signPartnerToken(signedIn, role);
    logger.info(`${label} logged in: ${partner.email}`);

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        id: partner.id,
        name: partner.name,
        email: partner.email,
        role,
        profileStatus: partner.profileStatus,
        canOperate: canOperate(partner),
        ...(partner.businessTypes ? { businessTypes: partner.businessTypes } : {}),
        token,
      },
    });
  }),

  /**
   * @desc    Sign in with Google, proved by a Firebase ID token
   * @route   POST /auth/google
   * @access  Public
   */
  loginWithGoogle: asyncHandler(async (req: Request, res: Response) => {
    const { idToken, phoneNumber } = req.body;

    if (!idToken) {
      throw ErrorResponse.validation("idToken is required");
    }

    if (phoneNumber && !PHONE_PATTERN.test(String(phoneNumber).trim())) {
      throw ErrorResponse.validation("Please provide a valid 10-digit phone number");
    }

    const verified = await verifyFirebaseIdToken(idToken);

    if (!verified.ok) {
      logger.info(`Failed ${label} Google login: token rejected`);
      throw new ErrorResponse(verified.message, verified.status, verified.code);
    }

    const { uid, email: googleEmail, email_verified, name } = verified.decoded;

    // An unverified email must not link to an existing account — otherwise
    // anyone could claim a partner by signing up with their address.
    if (!googleEmail || email_verified === false) {
      throw ErrorResponse.validation("A verified Google email is required to sign in");
    }

    const email = googleEmail.toLowerCase();
    // Same inbox, same person: link rather than duplicate.
    const existing =
      (await repo.findByFirebaseUid(uid)) ?? (await repo.findByEmail(email));

    if (existing && !existing.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    // A new account has to say what it is; a returning one already has.
    const extra = existing ? undefined : extras?.fromBody(req.body);
    if (extra && "error" in extra) {
      throw ErrorResponse.validation(extra.error);
    }

    const isNew = !existing;
    const partner = existing
      ? await repo.update(existing.id, {
          firebaseUid: uid,
          lastLoginAt: new Date(),
        })
      : await repo.create({
          name: name || email.split("@")[0],
          email,
          phoneNumber: phoneNumber ? String(phoneNumber).trim() : undefined,
          firebaseUid: uid,
          provider: AUTH_PROVIDERS.GOOGLE,
          profileStatus: PROFILE_STATUS.PENDING_DOCUMENTS,
          lastLoginAt: new Date(),
          ...(extra?.data ?? {}),
        });

    const token = signPartnerToken(partner, role);
    logger.info(`${label} logged in with Google: ${partner.email}`);

    res.status(isNew ? 201 : 200).json({
      success: true,
      message: isNew ? "Account created" : "Login successful",
      data: {
        id: partner.id,
        name: partner.name,
        email: partner.email,
        role,
        profileStatus: partner.profileStatus,
        canOperate: canOperate(partner),
        ...(partner.businessTypes ? { businessTypes: partner.businessTypes } : {}),
        isNew,
        token,
      },
    });
  }),

  /**
   * @desc    Sign in or sign up with a phone number, proved by a Firebase
   *          phone-OTP ID token
   * @route   POST /auth/phone
   * @access  Public
   */
  loginWithPhone: asyncHandler(async (req: Request, res: Response) => {
    const { idToken, name } = req.body;

    if (!idToken) {
      throw ErrorResponse.validation("idToken is required");
    }

    const verified = await verifyFirebaseIdToken(idToken);

    if (!verified.ok) {
      logger.info(`Failed ${label} phone login: token rejected`);
      throw new ErrorResponse(verified.message, verified.status, verified.code);
    }

    // Only the decoded token is trusted; a phone number in the body is not.
    const { uid, phone_number } = verified.decoded;
    if (!phone_number) {
      throw ErrorResponse.validation("A verified phone number is required");
    }
    // Firebase gives "+919876543210"; we store the 10 digits partners type.
    const phone = phone_number.replace(/\D/g, "").slice(-10);

    // Matching on phone alone is limited to accounts that proved their number
    // by OTP: a typed number on an email or Google account is unverified, and
    // linking to it would hand that account to whoever owns the number.
    const existing =
      (await repo.findByFirebaseUid(uid)) ??
      (await repo.findByVerifiedPhone(phone));

    if (existing && !existing.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    const extra = existing ? undefined : extras?.fromBody(req.body);
    if (extra && "error" in extra) {
      throw ErrorResponse.validation(extra.error);
    }

    const isNew = !existing;
    const partner = existing
      ? await repo.update(existing.id, {
          firebaseUid: uid,
          lastLoginAt: new Date(),
        })
      : await repo.create({
          name: String(name ?? "").trim() || label,
          phoneNumber: phone,
          phoneVerified: true,
          firebaseUid: uid,
          provider: AUTH_PROVIDERS.PHONE,
          profileStatus: PROFILE_STATUS.PENDING_DOCUMENTS,
          lastLoginAt: new Date(),
          ...(extra?.data ?? {}),
        });

    const token = signPartnerToken(partner, role);
    logger.info(`${label} logged in with phone: ${phone}`);

    res.status(isNew ? 201 : 200).json({
      success: true,
      message: isNew ? "Account created" : "Login successful",
      data: {
        id: partner.id,
        name: partner.name,
        email: partner.email ?? undefined,
        role,
        profileStatus: partner.profileStatus,
        canOperate: canOperate(partner),
        ...(partner.businessTypes ? { businessTypes: partner.businessTypes } : {}),
        isNew,
        token,
      },
    });
  }),

  /**
   * @desc    Email a six-digit password-reset code
   * @route   POST /password/forgot
   * @access  Public
   *
   * Always answers the same, whether or not the email has an account, so it
   * can't be used to find out who is registered. A code sent less than a
   * minute ago isn't replaced or re-sent.
   */
  forgotPassword: asyncHandler(async (req: Request, res: Response) => {
    const email = String(req.body.email ?? "").toLowerCase().trim();
    if (!EMAIL_PATTERN.test(email)) {
      throw ErrorResponse.validation("Please add a valid email");
    }

    // Checked before the lookup, so a 503 doesn't tell which emails have accounts.
    if (!resendConfigured()) {
      throw ErrorResponse.unavailable("Password reset by email isn't set up yet. Ask Local Mart support.");
    }

    const partner = await repo.findByEmail(email, true);
    if (partner?.isActive && !resetSentTooRecently(partner.passwordReset)) {
      const code = generateResetCode();
      const now = new Date();
      await repo.update(partner.id, {
        passwordReset: {
          hash: hashResetCode(partner.id, code),
          expiresAt: new Date(now.getTime() + RESET_CODE_TTL_MS),
          attempts: 0,
          sentAt: now,
        },
      });
      try {
        await sendResetCodeEmail(email, partner.name, code);
      } catch (error) {
        // Say so here, not in the reply: a failure only for real accounts would give them away.
        // Clearing the code lets the next ask go out without waiting out the minute.
        await repo.update(partner.id, { passwordReset: null });
        logger.error(`${label} password reset email failed for ${email}: ${(error as Error).message}`);
      }
    }

    res.status(200).json({
      success: true,
      message: "If that email has an account, we've sent a code to it",
    });
  }),

  /**
   * @desc    Set a new password with the emailed code
   * @route   POST /password/reset
   * @access  Public
   */
  resetPassword: asyncHandler(async (req: Request, res: Response) => {
    const { code, newPassword } = req.body;
    const email = String(req.body.email ?? "").toLowerCase().trim();

    if (!email || !code || !newPassword) {
      throw ErrorResponse.validation("Email, code and new password are required");
    }
    if (String(newPassword).length < 6) {
      throw ErrorResponse.validation("Password must be at least 6 characters");
    }

    const partner = await repo.findByEmail(email, true);
    const check = partner?.isActive
      ? checkResetCode(partner.id, String(code).trim(), partner.passwordReset)
      : "none";

    if (!partner || check === "none" || check === "wrong") {
      if (partner && check === "wrong" && partner.passwordReset) {
        await repo.update(partner.id, {
          passwordReset: { ...partner.passwordReset, attempts: partner.passwordReset.attempts + 1 },
        });
      }
      throw ErrorResponse.validation("That code isn't right. Check it and try again.");
    }
    if (check === "expired" || check === "locked") {
      throw ErrorResponse.validation("That code has expired. Ask for a new one.");
    }

    // The code is single-use: it goes in the same write as the new password.
    await repo.update(partner.id, {
      password: await hashPassword(String(newPassword)),
      passwordReset: null,
    });
    logger.info(`${label} password reset: ${email}`);

    res.status(200).json({ success: true, message: "Password changed. Sign in with the new one." });
  }),

  /**
   * @desc    The partner's own profile, including why it is held
   * @route   GET /me
   * @access  Merchant | Driver
   */
  getProfile: asyncHandler(async (req: AuthedRequest, res: Response) => {
    const partner = await repo.findById(String(req.auth?.id));

    if (!partner) {
      throw ErrorResponse.notFound(`${label} not found`);
    }

    res.status(200).json({ success: true, data: toPartnerProfile(partner) });
  }),

  /**
   * @desc    Submit documents and enter the review queue
   * @route   POST /me/documents
   * @access  Merchant | Driver
   *
   * Takes already-hosted URLs; the upload itself belongs to the
   * multer/Cloudinary pipeline, which is still a stub.
   */
  submitDocuments: asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { documents } = req.body;

    const problem = validateSubmissions(documents);
    if (problem) {
      throw ErrorResponse.validation(problem);
    }

    const partner = await repo.findById(String(req.auth?.id));

    if (!partner) {
      throw ErrorResponse.notFound(`${label} not found`);
    }

    if (!canSubmitDocuments(partner.profileStatus as ProfileStatus)) {
      throw ErrorResponse.onHold("This account is suspended. Contact support.");
    }

    const next = nextStatusAfterSubmission(
      partner.profileStatus as ProfileStatus,
    );
    const submitted = await repo.update(partner.id, {
      documents: [
        ...readDocuments(partner),
        ...documents.map((doc: { kind: string; url: string }) => ({
          kind: doc.kind,
          url: doc.url,
          submittedAt: new Date().toISOString(),
        })),
      ],
      ...(next !== partner.profileStatus
        ? { profileStatus: next, reviewNote: null }
        : {}),
    });

    logger.info(
      `${label} submitted ${documents.length} document(s): ${partner.email}`,
    );

    res.status(200).json({
      success: true,
      message: "Documents submitted for review",
      data: toPartnerProfile(submitted),
    });
  }),

  /**
   * @desc    Host one document file and return its URL. The client then sends
   *          the URLs to /me/documents, so a failed upload doesn't lose the others.
   * @route   POST /me/documents/upload (multipart, field "file")
   * @access  The partner, held or not
   */
  uploadDocument: asyncHandler(async (req: AuthedRequest, res: Response) => {
    const file = (req as AuthedRequest & { file?: Express.Multer.File }).file;
    if (!file) {
      throw ErrorResponse.validation("Attach a JPG, PNG, WebP or PDF file under 5 MB");
    }
    if (!cloudinaryConfigured()) {
      throw new ErrorResponse(
        "Document upload is not available right now",
        503,
        ERROR_CODES.INTERNAL,
      );
    }
    const url = await uploadBuffer(
      file.buffer,
      `local-mart/${role.toLowerCase()}-documents/${req.auth?.id}`,
    );
    res.status(201).json({ success: true, data: { url } });
  }),

  /**
   * @desc    The review queue
   * @route   GET /?status=under-review
   * @access  Admin
   */
  list: asyncHandler(async (req: Request, res: Response) => {
    const status = req.query.status as ProfileStatus | undefined;
    const partners = await repo.list(status);

    res.status(200).json({
      success: true,
      count: partners.length,
      data: partners.map(toPartnerProfile),
    });
  }),

  /**
   * @desc    Approve, reject or suspend a held profile
   * @route   PATCH /:id/review
   * @access  Admin (Super-Admin | Manager)
   */
  review: asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { status, note } = req.body;

    if (!REVIEWABLE_STATUSES.includes(status)) {
      throw ErrorResponse.validation(`Status must be one of: ${REVIEWABLE_STATUSES.join(", ")}`);
    }

    // Anything other than an approval has to say why, or the partner is left
    // held with no idea what to fix.
    if (status !== PROFILE_STATUS.APPROVED && !note) {
      throw ErrorResponse.validation("A note is required when not approving");
    }

    const partner = await repo.findById(String(req.params.id));

    if (!partner) {
      throw ErrorResponse.notFound(`${label} not found`);
    }

    const reviewed = await repo.update(partner.id, {
      profileStatus: status,
      reviewNote: note,
      reviewedAt: new Date(),
    });

    logger.info(
      `${label} ${partner.email} set to ${status} by admin ${req.auth?.id}`,
    );

    res.status(200).json({
      success: true,
      message: `${label} profile ${status}`,
      data: toPartnerProfile(reviewed),
    });
  }),
});
