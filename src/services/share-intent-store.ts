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
  // admitted → settled: the device finished without a publish it could report
  // a hash for (nothing was left to anchor); taken on the device's word, as
  // today's blocking path is.
  admitted: ["anchoring", "settled", "failed"],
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

export interface PatchShareIntentOptions {
  /**
   * Only move the intent if it still carries this user-operation hash: the
   * receipt sweep's verdict is about the send it read, and a tab that re-sent
   * the anchor meanwhile owns the row again.
   */
  expectUserOpHash?: string;
}

export interface ListShareIntentsOptions {
  /** also return settled intents still within their retention (default: open and failed only) */
  includeSettled?: boolean;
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
        if (winner && (winner as IShareIntent).documentId !== input.documentId) {
          throw new ShareIntentConflictError("intent id already used on another document");
        }
        if (winner) return { created: false, intent: toShareIntentRecord(winner as IShareIntent) };
      }
      logger.error({ err: error }, "Error creating share intent");
      throw error;
    }
    return { created: true, intent: toShareIntentRecord(row) };
  }

  /**
   * Move an intent's state; `null` when there is no such intent on this
   * document. One atomic update: the transition table is part of the filter,
   * so two writers (the executor tab and the receipt sweep) cannot both pass
   * the check and overwrite each other's terminal state.
   */
  async patchIntent(
    documentId: string,
    intentId: string,
    patch: PatchShareIntentInput,
    opts: PatchShareIntentOptions = {}
  ): Promise<ShareIntentRecord | null> {
    const allowedFrom = (Object.keys(ALLOWED_TRANSITIONS) as ShareIntentState[]).filter(
      (from) => from === patch.state || canTransition(from, patch.state)
    );
    const now = Date.now();
    const updated = await ShareIntentModel.findOneAndUpdate(
      {
        _id: intentId,
        documentId,
        state: { $in: allowedFrom },
        ...(opts.expectUserOpHash !== undefined ? { userOpHash: opts.expectUserOpHash } : {}),
      },
      {
        $set: {
          state: patch.state,
          updatedAt: now,
          ...(patch.userOpHash !== undefined ? { userOpHash: patch.userOpHash } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
          ...(patch.state === "admitted" ? { error: null } : {}), // Retry clears the last failure
          ...(patch.state === "settled" ? { settledAt: new Date(now) } : {}), // starts the retention clock
        },
      },
      { new: true }
    ).lean();
    if (updated) return toShareIntentRecord(updated as IShareIntent);
    const current = await ShareIntentModel.findOne({ _id: intentId, documentId }).lean();
    if (!current) return null;
    if (opts.expectUserOpHash !== undefined && (current as IShareIntent).userOpHash !== opts.expectUserOpHash) {
      // The row moved on to another send since the caller read it: not a conflict, just not ours.
      return null;
    }
    throw new ShareIntentConflictError(
      `cannot move intent from ${(current as IShareIntent).state} to ${patch.state}`
    );
  }

  /**
   * The document's open and failed intents in seq order; with `includeSettled`,
   * the settled ones still within their retention too.
   */
  async listIntents(documentId: string, opts: ListShareIntentsOptions = {}): Promise<ShareIntentRecord[]> {
    const rows = await ShareIntentModel.find({
      documentId,
      ...(opts.includeSettled ? {} : { state: { $ne: "settled" } }),
    })
      .sort({ seq: 1 })
      .lean();
    return (rows as IShareIntent[]).map(toShareIntentRecord);
  }

  /**
   * Intents the device sent whose receipt nobody has reported for `minAgeMs`,
   * least recently asked first, and none asked again within `minAgeMs`: a
   * permanently pending op cannot sit at the head of every pass.
   */
  async listAnchoringOlderThan(cutoffMs: number, limit: number): Promise<ShareIntentRecord[]> {
    const rows = await ShareIntentModel.find({
      state: "anchoring",
      userOpHash: { $ne: null },
      updatedAt: { $lt: cutoffMs },
      $or: [{ sweptAt: null }, { sweptAt: { $lt: cutoffMs } }],
    })
      .sort({ sweptAt: 1, updatedAt: 1 })
      .limit(limit)
      .lean();
    return (rows as IShareIntent[]).map(toShareIntentRecord);
  }

  /** Record that the sweep asked the bundler about these intents. */
  async markSwept(intentIds: string[], at: number): Promise<void> {
    if (intentIds.length === 0) return;
    await ShareIntentModel.updateMany({ _id: { $in: intentIds } }, { $set: { sweptAt: at } });
  }
}

export class ShareIntentConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShareIntentConflictError";
  }
}

export const shareIntentStore = new ShareIntentStore();
