import express, { Application, Request, Response } from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import corsOptions from "./config/corOptions";
import { errorHandler, routeNotFound } from "./middleware/errorMiddleware";
import { requestId } from "./middleware/requestId";

//Routes
import auth from "./routes/Admin/auth";
import adminStats from "./routes/Admin/stats";
import customerRoutes from "./routes/Customer/auth";
import merchantRoutes from "./routes/Merchant";
import driverRoutes from "./routes/Driver";
import farmerRoutes from "./routes/Farmer";
import seedAdminHandler from "./aPrivilege/seeder";
import seedCatalogData from "./aPrivilege/catalogSeeder";
import catalogRoutes from "./routes/Catalog/catalog";
import productRoutes from "./routes/Catalog/products";
import restaurantRoutes from "./routes/Catalog/restaurants";
import bannerRoutes from "./routes/Banner/banners";
import orderRoutes from "./routes/Order/orders";
import cartRoutes from "./routes/Cart/cart";
import paymentRoutes, { razorpayWebhookRouter } from "./routes/Payment/payments";
import notificationRoutes from "./routes/notifications";

/**
 * The Express app: middleware, routes and error handling, with no side
 * effects. server.ts starts it; tests mount it on a throwaway port.
 */
const app: Application = express();

// Behind the Nginx gateway (or Cloud Run) every request arrives from the proxy,
// so trust its X-Forwarded-For hop. Without this, the rate limiter below would
// treat all clients as one IP. Set TRUST_PROXY=1 when proxied.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);

// First, so every log line and error reply can carry the request's id.
app.use(requestId);

//CORS
app.use(cors(corsOptions));

// Razorpay signs the raw request body, so its webhook is mounted before the
// JSON parser below can consume it. Server-to-server: no rate limit, the
// signature is the gate.
app.use("/api/payments/razorpay/webhook", razorpayWebhookRouter);

// Body Parsers
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Rate limiting (only applied to auth routes)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 requests per windowMs
  message: "Too many requests from this IP, please try again after 15 minutes",
});

// Shopping is tap-heavy (every + and − on a cart line is a request), so it
// gets a per-minute budget instead of the login one.
const shoppingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  message: "Too many requests from this IP, please slow down",
});

// Health check endpoints (no rate limiting)
app.get("/", (_req: Request, res: Response) => {
  res.status(200).type("html").send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Local Mart  API</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #10131a; color: #eef2ff; font: 16px system-ui, sans-serif; }
      main { max-width: 36rem; padding: 2rem; }
      h1 { margin-bottom: .5rem; }
      p { color: #aeb8cc; line-height: 1.6; }
      a { color: #72e4c2; }
      code { color: #d7def0; }
    </style>
  </head>
  <body>
    <main>
      <h1>Local Mart  API</h1>
      <p>The API service is running. Use the application to access Local Mart, or check the service status below.</p>
      <p><a href="/health">Health</a> · <a href="/ready">Readiness</a></p>
      <p>API routes are available under <code>/api</code>.</p>
    </main>
  </body>
</html>`);
});
app.get("/_ah/health", (req: Request, res: Response) => {
  res.status(200).send("OK");
});

app.get("/_ah/start", (req: Request, res: Response) => {
  res.status(200).send("OK");
});

// Admin & Auth (rate limiting only on auth)
app.use("/api/admin/auth", apiLimiter, auth);
app.use("/api/admin/stats", apiLimiter, adminStats);

// Seeding mints privileged accounts, so it is rate limited like a login and
// stays disabled unless ALLOW_ADMIN_SEED=true (enforced in the handler).
app.post("/api/admin/seed", apiLimiter, seedAdminHandler);

// Actors. Auth-bearing routes are rate limited on the same budget as login.
app.use("/api/customers", apiLimiter, customerRoutes);
app.use("/api/merchants", apiLimiter, merchantRoutes);
app.use("/api/drivers", apiLimiter, driverRoutes);
app.use("/api/farmers", apiLimiter, farmerRoutes);

// Catalogue. Reads are public and un-rate-limited: browsing the aisles is
// the busiest thing the app does, and a shopper paging through products
// must not be throttled on the login budget.
app.use("/api/products", productRoutes);
app.use("/api/restaurants", restaurantRoutes);
// Home-screen banners: public reads like the catalogue, admin writes.
app.use("/api/banners", bannerRoutes);

// Orders carry a bearer token on every call, same budget as the actor routes.
app.use("/api/orders", apiLimiter, orderRoutes);

// The customer's cart, checkout and payment.
app.use("/api/cart", shoppingLimiter, cartRoutes);
app.use("/api/payments", shoppingLimiter, paymentRoutes);

// Device-token registration for order alerts (Admin / Merchant).
app.use("/api/notifications", apiLimiter, notificationRoutes);

// Seeding writes to the live catalogue, so it is rate limited and stays
// disabled unless ALLOW_CATALOG_SEED=true (enforced in the handler).
app.post("/api/catalog/seed", apiLimiter, seedCatalogData);
app.use("/api/catalog", apiLimiter, catalogRoutes);

// 404 handler
app.use(routeNotFound);

// Custom error handler
app.use(errorHandler);

export default app;
