import { CounterModel, ShareIntentModel } from "../database/models";
import type { IShareIntent, ShareIntentKind, ShareIntentState } from "../database/models";
import type { ShareIntentRecord } from "../types/index";
import { logger } from "./logger";

// Share intents keep their own per-document counter so their seq never
// interleaves with the update stream's (Counter._id = documentId).
export const shareIntentCounterId = (documentId: string): string => `${documentId}::share-intent`;

// The state machine a PATCH may drive. Anything else is a 409 for the caller:
// a stale tab must not move a settled intent back, and a settled or failed
// intent only leaves `failed` through Retry (failed → admitted).
const ALLOWED_TRANSITIONS: Record<ShareIntentState, readonly ShareIntentState[]> = {
  queued: ["admitted", "failed"],
  admitted: ["anchoring", "failed"],
  anchoring: ["settled", "failed", "admitted"],
  settled: [],
  failed: ["admitted"],
};

export const canTransition = (from: ShareIntentState, to: ShareIntentState): boolean =>
  ALLOWED_TRANSITIONS[from].includes(to);

export const toShareIntentRecord = (row: Pick<
  IShareIntent,
  "_id" | "documentId" | "seq" | "kind" | "delta" | "baseGateHash" | "state" | "userOpHash" | "error" | "createdAt" | "updatedAt"
>): ShareIntentRecord => ({
  id: row._id,
  documentId: row.documentId,
  seq: row.seq,
  kind: row.kind,
  delta: row.delta,
  baseGateHash: row.baseGateHash ?? null,
  state: row.state,
  userOpHash: row.userOpHash ?? null,
  error: row.error ?? null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export interface CreateShareIntentInput {
  id: string;
  documentId: string;
  kind: ShareIntentKind;
  delta: string;
  baseGateHash: string | null;
  state: Extract<ShareIntentState, "queued" | "admitted">;
}

export interface PatchShareIntentInput {
  state: ShareIntentState;
  userOpHash?: string | null;
  error?: string | null;
}

export class ShareIntentStore {
  /**
   * Insert one intent with the next seq for its document. Idempotent on the
   * intent id: a replayed POST returns the stored row and `created:false`.
   */
  async createIntent(input: CreateShareIntentInput): Promise<{ created: boolean; intent: ShareIntentRecord }> {
    const existing = await ShareIntentModel.findById(input.id).lean();
    if (existing) {
      if ((existing as IShareIntent).documentId !== input.documentId) {
        throw new ShareIntentConflictError("intent id already used on another document");
      }
      return { created: false, intent: toShareIntentRecord(existing as IShareIntent) };
    }

    const counter = await CounterModel.findOneAndUpdate(
      { _id: shareIntentCounterId(input.documentId) },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const now = Date.now();
    const row = new ShareIntentModel({
      _id: input.id,
      documentId: input.documentId,
      seq: counter!.seq,
      kind: input.kind,
      delta: input.delta,
      baseGateHash: input.baseGateHash,
      state: input.state,
      userOpHash: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    try {
      await row.save();
    } catch (error) {
      // A concurrent replay of the same id lost the insert race: serve the winner.
      if ((error as { code?: number })?.code === 11000) {
        const winner = await ShareIntentModel.findById(input.id).lean();
        if (winner) return { created: false, intent: toShareIntentRecord(winner as IShareIntent) };
      }
      logger.error({ err: error }, "Error creating share intent");
      throw error;
    }
    return { created: true, intent: toShareIntentRecord(row) };
  }

  /** Move an intent's state; `null` when there is no such intent on this document. */
  async patchIntent(
    documentId: string,
    intentId: string,
    patch: PatchShareIntentInput
  ): Promise<ShareIntentRecord | null> {
    const row = await ShareIntentModel.findOne({ _id: intentId, documentId });
    if (!row) return null;
    if (row.state !== patch.state && !canTransition(row.state, patch.state)) {
      throw new ShareIntentConflictError(`cannot move intent from ${row.state} to ${patch.state}`);
    }
    row.state = patch.state;
    if (patch.userOpHash !== undefined) row.userOpHash = patch.userOpHash;
    if (patch.error !== undefined) row.error = patch.error;
    if (patch.state === "admitted") row.error = null; // Retry clears the last failure
    row.updatedAt = Date.now();
    await row.save();
    return toShareIntentRecord(row);
  }

  /** The document's intents in seq order, optionally only those after `sinceSeq`. */
  async listIntents(documentId: string, sinceSeq = 0): Promise<ShareIntentRecord[]> {
    const rows = await ShareIntentModel.find({ documentId, seq: { $gt: sinceSeq } })
      .sort({ seq: 1 })
      .lean();
    return (rows as IShareIntent[]).map(toShareIntentRecord);
  }

  /** Intents the device sent whose receipt nobody has reported for `minAgeMs`. */
  async listAnchoringOlderThan(cutoffMs: number, limit: number): Promise<ShareIntentRecord[]> {
    const rows = await ShareIntentModel.find({
      state: "anchoring",
      userOpHash: { $ne: null },
      updatedAt: { $lt: cutoffMs },
    })
      .sort({ updatedAt: 1 })
      .limit(limit)
      .lean();
    return (rows as IShareIntent[]).map(toShareIntentRecord);
  }
}

export class ShareIntentConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareIntentConflictError";
  }
}

export const shareIntentStore = new ShareIntentStore();
