import app from "./app";
import connectDB from "./config/dbConnection";
import initFirebaseAdmin from "./config/firebaseAdmin";
import { assertSafeConfig } from "./config/safety";
import { ensureBuiltInCategories } from "./services/category.service";
import { startFulfilmentSweeper } from "./services/fulfilment.service";
import { startPaymentSweeper } from "./services/paymentReconcile.service";
import { startRefundSweeper } from "./services/refund.service";
import { startDispatchSweeper } from "./services/dispatch.service";
import { startWalletSweeper } from "./services/wallet.service";
import { startPresenceSweeper } from "./services/presence.service";

const PORT = process.env.PORT || 8080;

// Refuse to boot with an unsafe production configuration; warn about risky development ones.
for (const warning of assertSafeConfig()) console.warn(`WARNING: ${warning}`);

// Firebase Admin (non-fatal: logs and continues if credentials are missing)
initFirebaseAdmin();

connectDB().then(async () => {
  await ensureBuiltInCategories();
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || "development"}`);
  });
  // Unpaid checkouts hold stock; this hands it back once they lapse, after asking Razorpay whether any was
  // in fact paid (and confirming those).
  startPaymentSweeper();
  // Retries refunds that failed and finishes ones Razorpay accepted but never reported.
  startRefundSweeper();
  // A paid order a shop leaves unanswered is escalated, then cancelled and refunded; a slow one is chased.
  startFulfilmentSweeper();
  // A delivery offered to a driver who doesn't answer goes on to the next one.
  startDispatchSweeper();
  // A driver whose app went silent is set offline, so they are never offered an order.
  startPresenceSweeper();
  // Delivered earnings are held (48 h by default), then released to the wallet's available balance.
  startWalletSweeper();
});

export default app;
// Note: server.ts is the entry point. It starts Firebase, the database and the
// listener; the app itself (middleware, routes, error handling) is in app.ts.
