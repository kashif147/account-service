// Suppress Application Insights warnings if not configured
// Azure App Service auto-injects Application Insights, but warnings appear if key is missing
if (
  process.env.APPLICATIONINSIGHTS_CONNECTION_STRING &&
  process.env.APPLICATIONINSIGHTS_CONNECTION_STRING.trim() === ""
) {
  process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = undefined;
}
if (
  !process.env.APPINSIGHTS_INSTRUMENTATIONKEY ||
  process.env.APPINSIGHTS_INSTRUMENTATIONKEY.trim() === ""
) {
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = function (chunk, encoding, callback) {
    const message = chunk.toString();
    if (
      message.includes("ApplicationInsights") &&
      (message.includes("instrumentation key") || message.includes("iKey"))
    ) {
      return true;
    }
    return originalStderrWrite(chunk, encoding, callback);
  };

  const originalConsoleWarn = console.warn;
  const originalConsoleError = console.error;

  console.warn = function (...args) {
    const message = args.join(" ");
    if (
      message.includes("ApplicationInsights") &&
      (message.includes("instrumentation key") || message.includes("iKey"))
    ) {
      return;
    }
    originalConsoleWarn.apply(console, args);
  };

  console.error = function (...args) {
    const message = args.join(" ");
    if (
      message.includes("ApplicationInsights") &&
      (message.includes("instrumentation key") || message.includes("iKey"))
    ) {
      return;
    }
    originalConsoleError.apply(console, args);
  };
}

import express from "express";
import multer from "multer";
import compression from "compression";
import pinoHttp from "pino-http";
import { safeRequestLogFields, safeResponseLogFields } from "./helpers/requestLogFields.js";
import helmet from "helmet";
import bodyParser from "body-parser";
import { corsMiddleware } from "./config/cors.js";
import { securityHeaders } from "./config/security.js";
import { limiterGeneral } from "./config/rateLimiters.js";
import { swaggerServe, swaggerSetup } from "./config/swagger.js";
import requestId from "./middlewares/requestId.js";
import {
  correlationIdMiddleware,
  logErrorMiddleware,
  createSystemLogsRouter,
} from "@projectShell/logging-lib";
import bizLogger from "./config/bizLogger.js";
import loggerMiddleware from "./middlewares/logger.mw.js";
import responseMiddleware from "./middlewares/response.mw.js";
import notFound from "./middlewares/notFound.js";
import errorHandler from "./middlewares/errorHandler.js";
import routes from "./routes/index.js";
import { ensureAuthenticated } from "./middlewares/auth.js";
import { defaultPolicyMiddleware } from "./middlewares/policy.middleware.js";
import { createBatchDetail } from "./controllers/batch.detail.controller.js";
import logger from "./config/logger.js";
import { getIdempotencyCacheSize } from "./middlewares/idempotency.js";
import Payment from "./models/payment.model.js";
import Refund from "./models/refund.model.js";
import webhookRoutes from "./routes/webhook.routes.js";
import {
  initEventSystem,
  setupConsumers,
  shutdownEventSystem,
} from "./rabbitMQ/index.js";
import {
  startBatchProcessingCron,
  drainBatchProcessing,
} from "./services/batch.processing.cron.service.js";
import {
  startDirectDebitPrepareCron,
  stopDirectDebitPrepareCron,
} from "./services/directDebitPrepare.cron.service.js";
import { startOutboxRelay, stopOutboxRelay } from "./services/outbox.service.js";
import { registerPaymentLinkWebhookHooks } from "./services/paymentLink.service.js";
import {
  startAuthorisationExpiryCron,
  stopAuthorisationExpiryCron,
} from "./services/authorisationExpiry.cron.service.js";

const app = express();

// Behind Azure / reverse proxy so X-Forwarded-For and per-user rate limits work
if (process.env.TRUST_PROXY !== "0") {
  app.set("trust proxy", 1);
}

// Disable Express automatic ETag generation (304 responses)
app.set("etag", false);

// Initialize event system - Now using middleware
let eventSystemInitialized = false;

export async function initializeMessagingMiddleware() {
  const rabbitUrl = process.env.RABBIT_URL || process.env.RABBITMQ_URL;
  if (!rabbitUrl) {
    logger.warn(
      "RABBIT_URL / RABBITMQ_URL not configured, skipping RabbitMQ initialization"
    );
    return;
  }
  if (!process.env.RABBIT_URL && process.env.RABBITMQ_URL) {
    process.env.RABBIT_URL = process.env.RABBITMQ_URL;
  }

  try {
    logger.info("RabbitMQ URL configured, initializing with middleware...");
    await initEventSystem();
    await setupConsumers();
    eventSystemInitialized = true;
    logger.info("Event system initialized successfully with middleware");
  } catch (error) {
    logger.warn(
      { error: error.message },
      "Event system initialization failed, continuing without messaging"
    );
  }
}

startBatchProcessingCron();
startDirectDebitPrepareCron();
registerPaymentLinkWebhookHooks();
if (process.env.NODE_ENV !== "test") {
  startOutboxRelay();
  startAuthorisationExpiryCron();
}

// Graceful shutdown
process.on("SIGTERM", async () => {
  logger.info("SIGTERM received, shutting down gracefully...");
  // the running batch stops at a payment boundary and gets a guarded retry after the restart (c2)
  await drainBatchProcessing();
  stopOutboxRelay();
  stopAuthorisationExpiryCron();
  if (eventSystemInitialized) {
    await shutdownEventSystem();
  }
  process.exit(0);
});

process.on("SIGINT", async () => {
  logger.info("SIGINT received, shutting down gracefully...");
  // the running batch stops at a payment boundary and gets a guarded retry after the restart (c2)
  await drainBatchProcessing();
  stopOutboxRelay();
  stopAuthorisationExpiryCron();
  if (eventSystemInitialized) {
    await shutdownEventSystem();
  }
  process.exit(0);
});

// logging first - skip health endpoints
app.use(
  pinoHttp({
    logger,
    autoLogging: {
      ignore: (req) => req.path === "/health" || req.path.startsWith("/health/"),
    },
    // Safe request metadata only: the default serializer logged every header (Authorization
    // bearer tokens, the Stripe webhook signature, x-user-* identity) and the query string.
    serializers: { req: safeRequestLogFields, res: safeResponseLogFields },
  })
);

// hardening
// app.use(corsMiddleware);
app.use(securityHeaders);
app.use(helmet.crossOriginResourcePolicy({ policy: "cross-origin" }));

app.use(correlationIdMiddleware);

// Capture raw body for Stripe webhook BEFORE compression and JSON parsing
// Stripe requires raw body buffer for signature verification
app.use("/api/webhook/stripe", express.raw({ type: "application/json" }));

// Compression - exclude webhook routes to preserve raw body integrity
const compressionMiddleware = compression({
  filter: (req, res) => {
    // Skip compression for webhook routes to preserve raw body
    return !req.path.startsWith("/api/webhook");
  },
});
app.use(compressionMiddleware);

// Mount webhooks BEFORE JSON parser to preserve raw body
app.use("/api/webhook", webhookRoutes);

// JSON body parser for all other routes
// P5 S3: a signed service command (x-svc-sig) is verified over the EXACT transmitted body bytes, so
// keep them for middlewares/serviceAuth.middleware.js. Only signed requests keep a copy.
app.use(
  bodyParser.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      if (req.headers["x-svc-sig"]) req.rawBody = Buffer.from(buf);
    },
  })
);

app.use("/api", createSystemLogsRouter(bizLogger));

// request id for correlation
app.use(requestId);

// custom logger middleware for detailed request/response logging
app.use(loggerMiddleware);

// response middleware for consistent API responses
app.use(responseMiddleware);

// basic, global rate limit
app.use(limiterGeneral);

// health
app.get("/health", (req, res) => {
  res.status(200).json({ status: "UP" });
});
app.get("/ready", (req, res) => res.success({ ok: true }));

// idempotency health check
app.get("/health/idempotency", (req, res) => {
  res.success({
    cacheSize: getIdempotencyCacheSize(),
    status: "healthy",
    timestamp: new Date().toISOString(),
  });
});

// POST /health/idempotency (unauthenticated cache clear) removed: any caller could wipe
// every tenant's idempotency cache and re-trigger replayed writes. Tests clear the cache
// in-process via clearIdempotencyCache() instead.

// logging health check
app.get("/health/logging", (req, res) => {
  res.success({
    status: "healthy",
    level: process.env.LOG_LEVEL || "info",
    timestamp: new Date().toISOString(),
  });
});

// event system health check
app.get("/health/events", (req, res) => {
  res.success({
    status: eventSystemInitialized ? "healthy" : "initializing",
    initialized: eventSystemInitialized,
    timestamp: new Date().toISOString(),
  });
});

// RabbitMQ health check with connection test
app.get("/health/rabbitmq", async (req, res) => {
  try {
    const { publishDomainEvent } = await import("./rabbitMQ/index.js");

    // Test publishing a health check event using middleware
    const testEvent = {
      service: "account-service",
      check: "health",
    };

    const success = await publishDomainEvent("health.check", testEvent, {
      source: "health-check",
    });

    res.success({
      status: success ? "healthy" : "unhealthy",
      connection: "connected",
      testEventPublished: success,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).success({
      status: "unhealthy",
      connection: "disconnected",
      error: error.message,
      timestamp: new Date().toISOString(),
    });
  }
});

// root route
app.get("/", (req, res) => {
  res.success({
    service: "Account Service",
    version: "1.0.0",
    status: "running",
    environment: process.env.NODE_ENV || "development",
    endpoints: {
      health: "/health",
      ready: "/ready",
      api: "/api",
      docs: "/api/docs",
    },
    timestamp: new Date().toISOString(),
  });
});

// swagger
app.use("/api/docs", swaggerServe, swaggerSetup);

const batchUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
}).single("file");

app.use(
  "/api/create-batch",
  ensureAuthenticated,
  (req, res, next) => {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can create batch details",
      });
    }
    next();
  },
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  (req, res, next) => {
    batchUpload(req, res, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: err.message });
      }
      next();
    });
  },
  createBatchDetail
);

// api routes
app.use("/api", routes);

// 404 + errors
app.use(notFound);
app.use(logErrorMiddleware(bizLogger));
app.use(errorHandler);

// Graceful shutdown
process.on("SIGTERM", async () => {
  logger.info("SIGTERM received, shutting down gracefully");
  // the running batch stops at a payment boundary and gets a guarded retry after the restart (c2)
  await drainBatchProcessing();
  stopOutboxRelay();
  stopAuthorisationExpiryCron();
  stopDirectDebitPrepareCron();
  await shutdownEventSystem();
  process.exit(0);
});

process.on("SIGINT", async () => {
  logger.info("SIGINT received, shutting down gracefully");
  // the running batch stops at a payment boundary and gets a guarded retry after the restart (c2)
  await drainBatchProcessing();
  stopOutboxRelay();
  stopAuthorisationExpiryCron();
  stopDirectDebitPrepareCron();
  await shutdownEventSystem();
  process.exit(0);
});

export default app;
