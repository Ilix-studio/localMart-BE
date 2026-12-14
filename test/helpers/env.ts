/**
 * Points the app at a disposable database and fixes the secrets the tests
 * sign with. Every test file imports this first, before anything reads the
 * database settings, so the real `.env` can never aim a test at a real database.
 */
const url = process.env.MONGODB_URI_TEST;
if (!url) {
  throw new Error(
    "Set MONGODB_URI_TEST to a disposable MongoDB database (its name must contain 'test'), " +
      "e.g. mongodb+srv://USER:PASS@cluster0.xxxxx.mongodb.net/localmart_test. It is emptied by the tests.",
  );
}
if (!/test/i.test(new URL(url).pathname)) {
  throw new Error(`Refusing to run: "${new URL(url).pathname}" does not look like a test database`);
}

process.env.NODE_ENV = "test";
process.env.DB_TARGET = "local";
process.env.MONGODB_URI_LOCAL = url;
process.env.JWT_SECRET = "test-only-jwt-secret-not-used-anywhere-else";
process.env.WMS_SYNC_KEY = "wms-test-key-0123456789abcdef0123456789";
process.env.RAZOR_PAYMENTS_KEY_ID = "rzp_test_unit";
process.env.RAZOR_PAYMENTS_KEY_SECRET = "razorpay-test-secret";
process.env.RAZOR_PAYMENTS_WEBHOOK_SECRET = "razorpay-webhook-test-secret";
// Stock mode follows the data, whatever the developer's .env forces.
process.env.CATALOG_STOCK_MODE = "auto";
