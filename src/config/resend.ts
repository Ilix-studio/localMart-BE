import { Resend } from "resend";

/** Email goes out once RESEND_API_KEY is set; without it sending answers 503. */
export const resendConfigured = (): boolean => Boolean(process.env.RESEND_API_KEY);

/**
 * The sender. Its domain must be verified in Resend (localmart.live is);
 * EMAIL_FROM overrides it, e.g. with "Local Mart <orders@localmart.live>".
 */
export const emailFrom = (): string => process.env.EMAIL_FROM || "Local Mart <noreply@localmart.live>";

/** A client per call: it's cheap, and it picks up RESEND_BASE_URL, which tests can point at a fake server. */
export const resendClient = (): Resend => new Resend(process.env.RESEND_API_KEY);
