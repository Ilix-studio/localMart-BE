import app from "./app";
import connectDB from "./config/dbConnection";
import initFirebaseAdmin from "./config/firebaseAdmin";
import { startCheckoutSweeper } from "./services/checkout.service";

const PORT = process.env.PORT || 8080;

// Firebase Admin (non-fatal: logs and continues if credentials are missing)
initFirebaseAdmin();

connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || "development"}`);
  });
  // Unpaid checkouts hold stock; this hands it back once they lapse.
  startCheckoutSweeper();
});

export default app;
// Note: server.ts is the entry point. It starts Firebase, the database and the
// listener; the app itself (middleware, routes, error handling) is in app.ts.
