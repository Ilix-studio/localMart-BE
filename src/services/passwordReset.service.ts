import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

import { sendEmail } from "./email.service";

/** A reset code works for this long. */
export const RESET_CODE_TTL_MS = 15 * 60 * 1000;
/** Wrong guesses allowed per code; the sixth needs a fresh code. */
export const RESET_MAX_ATTEMPTS = 5;
/** A new code can't be asked for sooner than this after the last one. */
export const RESET_RESEND_MS = 60 * 1000;

/** What a partner row keeps while a reset code is out. Only the hash is stored. */
export interface PasswordReset {
  hash: string;
  expiresAt: Date;
  attempts: number;
  sentAt: Date;
}

/** Six digits, from a CSPRNG. */
export const generateResetCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");

/**
 * Keyed by the account id and the server secret, so a leaked hash can't be
 * brute-forced (a million codes) without the secret, and one account's hash
 * is no use against another.
 */
export const hashResetCode = (partnerId: string, code: string): string =>
  createHmac("sha256", process.env.JWT_SECRET ?? "")
    .update(`${partnerId}:${code}`)
    .digest("hex");

export const codeMatches = (partnerId: string, code: string, hash: string): boolean => {
  const given = Buffer.from(hashResetCode(partnerId, code), "hex");
  const stored = Buffer.from(hash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
};

/** Where an account stands against its outstanding code. */
export type ResetCheck = "ok" | "wrong" | "expired" | "locked" | "none";

export const checkResetCode = (
  partnerId: string,
  code: string,
  reset: PasswordReset | null | undefined,
  now = new Date(),
): ResetCheck => {
  if (!reset) return "none";
  if (reset.expiresAt.getTime() <= now.getTime()) return "expired";
  if (reset.attempts >= RESET_MAX_ATTEMPTS) return "locked";
  return codeMatches(partnerId, code, reset.hash) ? "ok" : "wrong";
};

/** Whether a code was sent so recently that another shouldn't go out yet. */
export const resetSentTooRecently = (reset: PasswordReset | null | undefined, now = new Date()): boolean =>
  Boolean(reset && now.getTime() - reset.sentAt.getTime() < RESET_RESEND_MS);

/** Emails the code to the shop. Throws like `sendEmail` when Resend is down or unset. */
export const sendResetCodeEmail = async (to: string, name: string, code: string): Promise<void> => {
  const minutes = RESET_CODE_TTL_MS / 60_000;
  await sendEmail({
    to,
    subject: `${code} is your Local Mart password reset code`,
    text:
      `Hi ${name},\n\nYour Local Mart password reset code is ${code}. ` +
      `It works for ${minutes} minutes.\n\nIf you didn't ask for this, ignore this email: your password hasn't changed.`,
    html:
      `<p>Hi ${escapeHtml(name)},</p>` +
      `<p>Your Local Mart password reset code is:</p>` +
      `<p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:16px 0">${code}</p>` +
      `<p>It works for ${minutes} minutes.</p>` +
      `<p style="color:#666">If you didn't ask for this, ignore this email: your password hasn't changed.</p>`,
  });
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
