import mongoose, { Schema, Document as MongooseDocument } from "mongoose";
import { config } from "../../config/index";

// A sharing change the owner's device asked for and has not yet anchored on
// chain (TEC-3404 P1). The server is the single store of these: the device
// POSTs one per click, the executor tab PATCHes its state as it folds intents
// into an anchor and sees the receipt, and every tab lists them when its share
// panel opens. `delta` is sealed to the owner identity on the device; the
// server never reads it. A settled intent expires after its retention.
export const SHARE_INTENT_KINDS = ["add", "roleUp", "attachGroup", "widenAudience", "workspaceOn"] as const;
export type ShareIntentKind = (typeof SHARE_INTENT_KINDS)[number];

export const SHARE_INTENT_STATES = ["queued", "admitted", "anchoring", "settled", "failed"] as const;
export type ShareIntentState = (typeof SHARE_INTENT_STATES)[number];

interface IShareIntent extends MongooseDocument {
  _id: string; // intentId, minted by the device (idempotency key)
  documentId: string; // off-chain id (ddocId or opaque link id)
  seq: number; // per document, assigned here
  kind: ShareIntentKind;
  delta: string; // opaque: sealed to the owner identity
  baseGateHash: string | null; // the anchored gate the owner saw at click
  state: ShareIntentState;
  userOpHash: string | null; // ERC-4337 user-operation hash, set once the device sent the anchor
  error: string | null;
  /** when the receipt sweep last asked the bundler about it; round-robins the scan */
  sweptAt: number | null;
  /** set on `settled`; the TTL index below expires the row from it */
  settledAt: Date | null;
  createdAt: number;
  updatedAt: number;
}

const ShareIntentSchema = new Schema<IShareIntent>({
  _id: { type: String, required: true },
  documentId: { type: String, required: true },
  seq: { type: Number, required: true },
  kind: { type: String, enum: SHARE_INTENT_KINDS, required: true },
  delta: { type: String, required: true },
  baseGateHash: { type: String, default: null },
  state: { type: String, enum: SHARE_INTENT_STATES, required: true, default: "queued" },
  userOpHash: { type: String, default: null },
  error: { type: String, default: null },
  sweptAt: { type: Number, default: null },
  settledAt: { type: Date, default: null },
  createdAt: { type: Number, required: true },
  updatedAt: { type: Number, required: true },
});

// One ordered stream per document; the executor reads it in seq order.
ShareIntentSchema.index({ documentId: 1, seq: 1 }, { unique: true, background: true });
// The receipt sweep scans intents sent but not yet seen on chain, least recently asked first.
ShareIntentSchema.index({ state: 1, sweptAt: 1, updatedAt: 1 }, { background: true });
// Settled intents are history; Mongo drops them once the retention has passed (null never expires).
ShareIntentSchema.index(
  { settledAt: 1 },
  { expireAfterSeconds: config.shareIntents.settledTtlSeconds, background: true }
);

export const ShareIntentModel = mongoose.model<IShareIntent>("ShareIntent", ShareIntentSchema);
export type { IShareIntent };
