import { emailFrom, resendClient, resendConfigured } from "../config/resend";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";

/** One email. `from` is always the configured sender (`emailFrom`). */
export interface EmailMessage {
  to: string | string[];
  subject: string;
  html: string;
  /** A plain-text copy, for mail clients that don't show HTML. */
  text?: string;
  replyTo?: string | string[];
}

/**
 * Sends an email through Resend and returns Resend's id for it. Throws 503
 * when email isn't set up and 502 when Resend refuses it. When the email is
 * a side effect (say, an order confirmation), catch and log so the request
 * itself still succeeds.
 */
export const sendEmail = async (message: EmailMessage): Promise<string> => {
  if (!resendConfigured()) {
    throw ErrorResponse.unavailable("Email isn't set up: set RESEND_API_KEY on the server.");
  }
  // The SDK doesn't throw: refusals and network failures come back as `error`.
  const { data, error } = await resendClient().emails.send({ from: emailFrom(), ...message });
  if (error) {
    logger.error(`Resend refused an email (${error.name}): ${error.message}`);
    throw new ErrorResponse("The email couldn't be sent. Try again.", 502, ERROR_CODES.UNAVAILABLE);
  }
  return data.id;
};
