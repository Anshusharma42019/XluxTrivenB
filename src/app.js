import express from "express";
import helmet from "helmet";
import cors from "cors";
import { config } from "./config/config.js";
import { errorConverter, errorHandler } from "./middleware/error.js";
import ApiError from "./utils/ApiError.js";
import routes from "./routes/index.js";
import { webhook } from "./modules/shiprocket/shiprocket.controller.js";
import { shipmaxxWebhook, runCronSyncWebhook } from "./modules/shipmaxx/shipmaxx.controller.js";
import { processWeeklyCnpAndCallAgain } from "./modules/cron/weeklyCnpCallAgain.cron.js";
import { cacheInvalidatorMiddleware } from "./middleware/cache.js";

const app = express();

// set security HTTP headers
app.use(helmet({ referrerPolicy: { policy: "no-referrer-when-downgrade" } }));
 
// parse json request body (limit raised to support base64 image uploads)
app.use(express.json({ limit: "10mb" }));

// parse urlencoded request body
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// enable cors
const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5000',
  'http://127.0.0.1:5500',
  'http://localhost:5500',
  'https://xluxtriven.de',
  'https://www.xluxtriven.de',
  'https://support.trivenayurveda.in',
  'https://support.triven.in',
  'https://trivenayurveda.com',
  'https://www.trivenayurveda.com',
  'https://www.trivenayurveda.in',
  'https://www.triven.in',
  'https://triven.in',
  'https://triven-backend.vercel.app',
  'https://trivenayurveda.vercel.app',
  'https://triven-website.vercel.app',
  'https://your-hostinger-domain.com',
  "https://support.trivenayurveda.in"
];
app.use(
  cors({
    origin: (origin, callback) => {
      if (
        !origin ||
        config.cors.origin === '*' ||
        allowedOrigins.includes(origin) ||
        origin.includes("vercel.app") ||
        origin.includes("xluxtriven.de")
      ) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
  }),
);

// Health check — keeps server warm, prevents cold start
app.get("/ping", (req, res) => res.json({ ok: true }));

// Root route - prevents 404 when visiting the base URL
app.get("/", (req, res) => res.json({ 
  status: "success", 
  message: "Welcome to the API! The server is running smoothly." 
}));

// Shiprocket webhook (no auth — Shiprocket calls this directly)
app.post("/webhook/shiprocket", webhook);
app.post("/api/v1/webhook/shiprocket", webhook);

// ShipMaxx webhook & Cron triggers (no auth — external callers)
app.post("/webhook/shipmaxx", shipmaxxWebhook);
app.post("/api/v1/webhook/shipmaxx", shipmaxxWebhook);
app.get("/cron/shipmaxx-sync", runCronSyncWebhook);
app.get("/api/shipmaxx/cron/shipmaxx-sync", runCronSyncWebhook);
app.get("/api/v1/shipmaxx/cron/shipmaxx-sync", runCronSyncWebhook);
app.get("/cron/weekly-cnp", async (req, res, next) => {
  try {
    const result = await processWeeklyCnpAndCallAgain();
    res.json({ status: "success", data: result });
  } catch (err) {
    next(err);
  }
});

// v1 api routes
app.use(cacheInvalidatorMiddleware);
app.use("/api/v1", routes);

// Pincode proxy — avoids CORS/referrer issues with external API
app.get("/api/v1/pincode/:pin", async (req, res) => {
  const pin = String(req.params.pin || "").trim();
  if (!/^\d{6}$/.test(pin)) {
    return res.status(400).json({ Status: "Error", Message: "Invalid 6-digit pincode" });
  }

  const urls = [
    `https://api.postalpincode.in/pincode/${pin}`,
    `http://www.postalpincode.in/api/pincode/${pin}`,
  ];

  let lastError = null;
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "XluxTriven-Backend/1.0",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        lastError = new Error(`Upstream ${url} returned ${response.status}`);
        continue;
      }
      const data = await response.json();
      return res.json(data);
    } catch (err) {
      lastError = err;
    }
  }

  console.error("[Pincode Proxy] Failed for", pin, lastError?.message);
  return res.status(502).json({ error: "Failed to fetch pincode data" });
});

// send back a 404 error for any unknown api request
app.use((req, res, next) => {
  next(new ApiError(404, "Not found"));
});

// convert error to ApiError, if needed
app.use(errorConverter);

// handle error
app.use(errorHandler);

export default app;
