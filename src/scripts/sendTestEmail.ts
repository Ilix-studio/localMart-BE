import "dotenv/config";

import { emailFrom } from "../config/resend";
import { sendEmail } from "../services/email.service";

/**
 * `npm run email:test -- you@example.com` — sends one email through Resend,
 * to check RESEND_API_KEY and the sender's domain.
 */
const main = async () => {
  const to = process.argv[2];
  if (!to) throw new Error("Usage: npm run email:test -- you@example.com");
  const id = await sendEmail({
    to,
    subject: "Local Mart email works",
    html: "<p>This is a test email from the <strong>Local Mart</strong> server.</p>",
    text: "This is a test email from the Local Mart server.",
  });
  console.log(`Sent from ${emailFrom()} to ${to} (Resend id ${id})`);
};

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
