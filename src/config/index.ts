import { ServerConfig } from "../types/index";
import dotenv from "dotenv";
dotenv.config();

// A malformed value falls back instead of becoming NaN and silently disabling a feature.
const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config: ServerConfig = {
  port: parseInt(process.env.PORT || "5001"),
  host: process.env.HOST || "0.0.0.0",
  corsOrigins: (process.env.CORS_ORIGINS || "*")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),

  database: {
    uri: process.env.MONGODB_URI || "mongodb://localhost:27017/collaboration",
  },

  redis: {
    url: process.env.REDISCLOUD_URL || "redis://localhost:6379",
    enabled: process.env.REDIS_ENABLED === "true",
  },

  socketio: {
    pingInterval: parseInt(process.env.SOCKETIO_PING_INTERVAL || "20000"),
    pingTimeout: parseInt(process.env.SOCKETIO_PING_TIMEOUT || "10000"),
    maxHttpBufferSize: parseInt(process.env.SOCKETIO_MAX_BUFFER || "10485760"), // 10MB
  },

  auth: {
    serverDid: process.env.SERVER_DID || "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
  },

  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || "900000"), // 15 minutes
    max: parseInt(process.env.RATE_LIMIT_MAX || "100"),
  },
  rpcURL: process.env.RPC_URL || "https://rpc.ankr.com/eth",
  wsURL: process.env.WS_URL || "wss://0.0.0.0:5001",
  nodeEnv: process.env.NODE_ENV || "development",
  publishReconcile: {
    interval: process.env.PUBLISH_RECONCILE_INTERVAL || "15 minutes",
    batchSize: parseInt(process.env.PUBLISH_RECONCILE_BATCH || "500"),
  },
  deleteGrace: {
    windowMs: parseInt(process.env.DELETE_GRACE_WINDOW_MS || "2592000000"), // 30 days
    interval: process.env.DELETE_GRACE_INTERVAL || "1 hour",
    batchSize: parseInt(process.env.DELETE_GRACE_BATCH || "200"),
  },
  agenda: {
    concurrency: parseInt(process.env.AGENDA_DEFAULT_CONCURRENCY || "1"),
    /** how long one run may hold a job's lock before another worker may start it; above the sweep's worst pass */
    lockLifetimeMs: positiveInt(process.env.AGENDA_LOCK_LIFETIME_MS, 30 * 60 * 1000),
  },
  gate: {
    did: process.env.GATE_DID,
    /** the gate's base URL; the reconcile worker's post-anchor calls go here (P2) */
    url: process.env.GATE_URL || undefined,
  },
  collaborator: {
    factoryAddress: process.env.COLLABORATOR_FACTORY_ADDRESS,
  },
  webhook: {
    apiKey: process.env.COLLAB_WEBHOOK_API_KEY,
  },
  wireFormat: {
    target: process.env.WIRE_FORMAT_TARGET === "xchacha" ? "xchacha" : "ecies",
  },
  bundlerRpcUrl: process.env.BUNDLER_RPC_URL || undefined,
  shareIntents: {
    receiptInterval: process.env.SHARE_INTENT_RECEIPT_INTERVAL || "20 seconds",
    receiptMinAgeMs: positiveInt(process.env.SHARE_INTENT_RECEIPT_MIN_AGE_MS, 60000),
    /** rows per pass; with 10 s timeouts a full pass of 25 stays well inside the Agenda lock */
    batchSize: positiveInt(process.env.SHARE_INTENT_RECEIPT_BATCH, 25),
    bundlerTimeoutMs: positiveInt(process.env.SHARE_INTENT_BUNDLER_TIMEOUT_MS, 10000),
    settledTtlSeconds: positiveInt(process.env.SHARE_INTENT_SETTLED_TTL_SECONDS, 7 * 24 * 60 * 60),
    gateTimeoutMs: positiveInt(process.env.SHARE_INTENT_GATE_TIMEOUT_MS, 10000),
    /** worker passes a post-anchor call may fail on a transient gate error before the intent fails;
     *  with the backoff below, 12 attempts span about seven hours */
    postAnchorMaxAttempts: positiveInt(process.env.SHARE_INTENT_POST_ANCHOR_MAX_ATTEMPTS, 12),
    /** the longest wait between two post-anchor attempts on one row */
    postAnchorMaxBackoffMs: positiveInt(
      process.env.SHARE_INTENT_POST_ANCHOR_MAX_BACKOFF_MS,
      60 * 60 * 1000
    ),
    /** how long the device that admitted a row may run it before another device may take it over */
    leaseMs: positiveInt(process.env.SHARE_INTENT_LEASE_MS, 5 * 60 * 1000),
  },
};
