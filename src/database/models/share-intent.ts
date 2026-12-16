import mongoose, { Schema, Document as MongooseDocument } from "mongoose";
import { config } from "../../config/index";

// A sharing change the owner's device asked for and has not yet anchored on
// chain (TEC-3404 P1). The server is the single store of these: the device
// POSTs one per click, the executor tab PATCHes its state as it folds intents
// into an anchor and sees the receipt, and every tab lists them when its share
// panel opens. `delta` is sealed to the owner identity on the device; the
// server never reads it. A settled intent expires after its retention.
export const SHARE_INTENT_KINDS = [
  "add",
  "roleUp",
  "attachGroup",
  "widenAudience",
  "workspaceOn",
  // P2: the cuts. These may owe the gate a call after the receipt (postAnchor).
  "remove",
  "roleDown",
  "detachGroup",
  "narrowAudience",
] as const;
export type ShareIntentKind = (typeof SHARE_INTENT_KINDS)[number];

// `anchored` (P2): the receipt landed and a post-anchor gate call is still owed.
// `superseded` (P3): a later click undid this one before it anchored (add X then
// remove X); closed by the executor without an anchor, retained like settled.
export const SHARE_INTENT_STATES = [
  "queued",
  "admitted",
  "anchoring",
  "anchored",
  "settled",
  "failed",
  "superseded",
] as const;
export type ShareIntentState = (typeof SHARE_INTENT_STATES)[number];

/**
 * A gate call the change owes once its anchor is on chain (P2). The owner's
 * device mints the pair right before it sends the anchor: an owner UCAN whose
 * capability is `gate/REVOKE` and whose facts equal this call, and an identity
 * UCAN bound to the same operation. The gate accepts the pair for this one
 * call and nothing else, so it is stored in the clear. The worker runs it on
 * the receipt when the device's tab is gone.
 */
export interface ShareIntentRevokeCall {
  kind: "revoke";
  docId: string;
  idHash: string;
  epoch: number;
  addToDenylist: boolean;
  ownerUcan: string;
  identityUcan?: string;
}
/**
 * The gate call a pending grant owes when its anchor never lands: drop the
 * member the grant let in (`gate/UNENROLL`, no epoch move). Staged in `onFail`
 * with the grant, run by the tab on failure or by the worker when the tab is gone.
 */
export interface ShareIntentUnenrollCall {
  kind: "unenroll";
  docId: string;
  idHash: string;
  /** the gate's reinstate sequence the pair is signed for; a later reinstate (Retry) refuses it */
  reinstateSeq: number;
  ownerUcan: string;
  identityUcan?: string;
}
export type ShareIntentPostAnchorCall = ShareIntentRevokeCall | ShareIntentUnenrollCall;
export interface ShareIntentPostAnchor {
  calls: ShareIntentPostAnchorCall[];
}

/**
 * A pending grant: the staged access blob of a `members` batch, posted by the
 * executor after it uploaded the blob and before it sent the anchor, so a
 * recipient can open before the chain lists them. The blob travels inline,
 * never by address: a CID would map an opaque link id to its on-chain file
 * (the portal's events carry the gate CID in clear) and this read is open to
 * anyone with the id. `envelope` is the link-key ciphertext alone, exactly
 * what the apps coordinator's bundle serves after the anchor; the server never
 * reads it. `baseTag` is the SHA-256 (base64) of the anchored blob's ciphertext
 * the batch was built on: a recipient uses the grant only while the blob it
 * holds has that tag. `grantedRoles` (idHash → role) lets a later cut know what
 * the gate handed out when the chain never listed it. Dropped on every final
 * state.
 */
export interface ShareIntentGrant {
  envelope: { accessBlob: string };
  baseTag: string;
  grantedRoles: Record<string, "view" | "comment" | "edit">;
  postedAt: number;
}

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
  /** the gate calls owed after the receipt, with the op-scoped tokens that make them (P2) */
  postAnchor: ShareIntentPostAnchor | null;
  /** worker passes that tried the post-anchor calls and could not finish them */
  postAnchorAttempts: number;
  /** the pending grant while the row is open (admitted, anchoring, anchored); null once final */
  grant: ShareIntentGrant | null;
  /** the gate calls owed if the row does not land (unenroll per granted member); run on `failed` */
  onFail: ShareIntentPostAnchor | null;
  /** a grant was handed out on this row at some point; survives the drop, so the panel can tell */
  hadGrant: boolean;
  /** not before this does the gate pass ask again; set with each failed attempt */
  nextAttemptAt: number | null;
  /** when the receipt sweep last asked the bundler about it; round-robins the scan */
  sweptAt: number | null;
  /** the device (one id per tab) that admitted the row, and until when it may run it alone */
  leaseHolder: string | null;
  leaseUntil: number | null;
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
  postAnchor: { type: Schema.Types.Mixed, default: null },
  postAnchorAttempts: { type: Number, default: 0 },
  grant: { type: Schema.Types.Mixed, default: null },
  onFail: { type: Schema.Types.Mixed, default: null },
  hadGrant: { type: Boolean, default: false },
  nextAttemptAt: { type: Number, default: null },
  sweptAt: { type: Number, default: null },
  leaseHolder: { type: String, default: null },
  leaseUntil: { type: Number, default: null },
  settledAt: { type: Date, default: null },
  createdAt: { type: Number, required: true },
  updatedAt: { type: Number, required: true },
});

// One ordered stream per document; the executor reads it in seq order.
ShareIntentSchema.index({ documentId: 1, seq: 1 }, { unique: true, background: true });
// The receipt sweep scans intents sent but not yet seen on chain, and the gate
// pass the ones anchored with a call still owed, least recently asked first.
ShareIntentSchema.index({ state: 1, sweptAt: 1, updatedAt: 1 }, { background: true });
// Settled intents are history; Mongo drops them once the retention has passed (null never expires).
ShareIntentSchema.index(
  { settledAt: 1 },
  { expireAfterSeconds: config.shareIntents.settledTtlSeconds, background: true }
);

export const ShareIntentModel = mongoose.model<IShareIntent>("ShareIntent", ShareIntentSchema);
export type { IShareIntent };
