// Origins are matched exactly against the browser's Origin header, which never
// has a trailing slash or path.
const allowOrigins = [
  "http://localhost:5173",
  // Admin and Farmer web apps (dev)
  "http://localhost:5174",
  "http://localhost:5175",
  // Expo web (CustomerApp, MerchantApp, DriverApp; ports pinned in their `web` scripts)
  "http://localhost:8081",
  "http://localhost:8082",
  "http://localhost:8083",
  "https://localmart.live",
  "https://www.localmart.live",
  "https://admin.localmart.live",
  "https://farmer.localmart.live",
];

// Add environment-specific origins (comma-separated allowed)
if (process.env.NODE_ENV === "production" && process.env.FRONTEND_URL) {
  for (const url of process.env.FRONTEND_URL.split(",")) {
    const origin = url.trim().replace(/\/+$/, "");
    if (origin && !allowOrigins.includes(origin)) allowOrigins.push(origin);
  }
}

export default allowOrigins;
