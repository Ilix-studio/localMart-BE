// src/config/corsOptions.ts
import { CorsOptions } from "cors";
import allowOrigins from "./allowOrigins";

const corsOptions: CorsOptions = {
  origin: (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    // Allow requests with no origin (mobile apps, Postman, etc.)
    if (!origin) {
      return callback(null, true);
    }

    // Check if origin is in allowed list
    if (allowOrigins.includes(origin)) {
      return callback(null, true);
    }

    // Log the rejected origin for debugging
    console.log(`CORS: Rejected origin - ${origin}`);
    callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
  optionsSuccessStatus: 200,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: [
    "Origin",
    "X-Requested-With",
    "Content-Type",
    "Accept",
    "Authorization",
    "Cache-Control",
    "X-Forwarded-For",
    // Checkout sends one per attempt, so a retried tap returns the same checkout.
    "Idempotency-Key",
  ],
};

export default corsOptions;
