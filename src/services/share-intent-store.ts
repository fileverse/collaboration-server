import { CounterModel, ShareIntentModel } from "../database/models";
import type {
  IShareIntent,
  ShareIntentGrant,
  ShareIntentKind,
  ShareIntentPostAnchor,
  ShareIntentState,
} from "../database/models";
import type {
  ShareIntentGrantEnvelopeRecord,
  ShareIntentGrantRecord,
  ShareIntentRecord,
} from "../types/index";
import { createHash } from "node:crypto";
import { logger } from "./logger";
import { config } from "../config/index";

// Share intents keep their own per-document counter so their seq never
// interleaves with the update stream's (Counter._id = documentId).
export const shareIntentCounterId = (documentId: string): string => `${documentId}::share-intent`;

// The state machine a PATCH may drive. Anything else is a 409 for the caller:
// a stale tab must not move a settled intent back, and a settled or failed
// intent only leaves `failed` through Retry (failed → admitted).
const ALLOWED_TRANSITIONS: Record<ShareIntentState, readonly ShareIntentState[]> = {
  // → superseded (P3): a later open intent undid this one (add X then remove X);
  // the executor closes both without an anchor. Only an intent nothing was sent
  // for can be superseded.
  queued: ["admitted", "failed", "superseded"],
  // admitted → settled: the device finished without a publish it could report
  // a hash for (nothing was left to anchor); taken on the device's word, as
  // today's blocking path is.
  admitted: ["anchoring", "settled", "failed", "superseded"],
  // anchoring → anchored: the worker saw the receipt and the row owes a gate
  // call (P2). The device's tab, when alive, makes that call itself and moves
  // straight to settled.
  anchoring: ["anchored", "settled", "failed", "admitted"],
  anchored: ["settled", "failed"],
  settled: [],
  superseded: [],
  // failed → settled: the device made the change another way (P2: a cut the
  // executor refused ran on the panel's blocking path), so the row is closed.
  failed: ["admitted", "settled"],
};

export const canTransition = (from: ShareIntentState, to: ShareIntentState): boolean =>
  ALLOWED_TRANSITIONS[from].includes(to);

export const toShareIntentRecord = (
  row: Pick<
    IShareIntent,
    | "_id"
    | "documentId"
    | "seq"
    | "kind"
    | "delta"
    | "baseGateHash"
    | "state"
    | "userOpHash"
    | "error"
    | "grant"
    | "hadGrant"
    | "createdAt"
    | "updatedAt"
  > &
    Partial<Pick<IShareIntent, "onFail">>
): ShareIntentRecord => ({
  id: row._id,
  documentId: row.documentId,
  seq: row.seq,
  kind: row.kind,
  delta: row.delta,
  baseGateHash: row.baseGateHash ?? null,
  state: row.state,
  userOpHash: row.userOpHash ?? null,
  error: row.error ?? null,
  grant: row.grant ? toGrantRecord(row._id, row.grant) : null,
  hadGrant: row.hadGrant === true,
  // Whether the row owes the gate a drop (never the calls: they carry tokens).
  // A device must not close such a row as superseded; see supersedeFilter.
  owesDrop: row.onFail != null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

// What a row says of its grant: its base and the idHashes the row vouches for
// (the staged blob is the whole batch's, so a recipient must only open as a
// member this row's onFail can drop). The blob itself is served once per batch
// by listGrants; the roles and the staged gate calls stay on the row.
export const toGrantRecord = (
  intentId: string,
  grant: ShareIntentGrant
): ShareIntentGrantRecord => ({
  intentId,
  idHashes: Object.keys(grant.grantedRoles ?? {}),
  baseTag: grant.baseTag,
  postedAt: grant.postedAt,
});

/** The key one staged blob is served under, whatever rows carry it. */
const envelopeKey = (accessBlob: string): string =>
  createHash("sha256").update(accessBlob, "utf8").digest("base64");

/**
 * The recipients' read: every live blob once, newest first, with the rows
 * that vouch on it (newest first). A batch posts the same blob on each of its
 * add rows; serving it per row made a five-person share five copies.
 */
export const groupGrants = (
  rows: Array<{ _id: string; seq: number; grant: ShareIntentGrant }>
): ShareIntentGrantEnvelopeRecord[] => {
  const byEnvelope = new Map<string, ShareIntentGrantEnvelopeRecord>();
  for (const row of [...rows].sort((a, b) => b.seq - a.seq)) {
    const accessBlob = row.grant.envelope?.accessBlob;
    if (typeof accessBlob !== "string" || !accessBlob) continue;
    const key = envelopeKey(accessBlob);
    const entry = byEnvelope.get(key) ?? {
      baseTag: row.grant.baseTag,
      envelope: { accessBlob },
      rows: [],
    };
    entry.rows.push(toGrantRecord(row._id, row.grant));
    byEnvelope.set(key, entry);
  }
  return [...byEnvelope.values()];
};

/** How long a posted grant is served; the app's pendingGrant strategy keeps the same bound. */
export const GRANT_TTL_MS = 60 * 60_000;

/** Rows whose grant a recipient may still open with. */
export const GRANT_LIVE_STATES: readonly ShareIntentState[] = ["admitted", "anchoring", "anchored"];

// The push carries no blob: a recipient re-reads the grants on it.
export type ShareIntentGrantEvent =
  | { type: "grant"; documentId: string; intentId: string }
  | { type: "grant-gone"; documentId: string; intentId: string };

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
  /** the gate calls owed after the receipt (P2); staged by the device before it sends the anchor */
  postAnchor?: ShareIntentPostAnchor | null;
  /**
   * The device making the move (one id per tab). On `admitted` and `anchoring`
   * the row is leased to it: another holder is refused until the lease has
   * run out, so two devices never anchor the same row. A move to `admitted`
   * without a holder (the sweep requeueing a dropped send) clears the lease.
   */
  holder?: string;
  /** a rewritten delta for an open row (P3 supersede); taken with `admitted` only */
  delta?: string;
  /**
   * The pending grant (instant access): the staged blob the executor uploaded
   * for this batch, posted before it sends the anchor. Taken with `admitted`
   * from the holder only; a re-run of the batch overwrites it.
   */
  grant?: ShareIntentGrant;
  /**
   * The gate calls owed if the row does not land, staged with the grant. `null`
   * on `failed` says the tab ran them itself; the worker runs the rest.
   */
  onFail?: ShareIntentPostAnchor | null;
}

/** A stored row with the fields the worker needs that the wire record leaves out. */
export interface ShareIntentWorkerRow extends ShareIntentRecord {
  postAnchor: ShareIntentPostAnchor | null;
  postAnchorAttempts: number;
  onFail: ShareIntentPostAnchor | null;
}

const toWorkerRow = (row: IShareIntent): ShareIntentWorkerRow => ({
  ...toShareIntentRecord(row),
  postAnchor: row.postAnchor ?? null,
  postAnchorAttempts: row.postAnchorAttempts ?? 0,
  onFail: row.onFail ?? null,
});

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
  private grantListener: ((event: ShareIntentGrantEvent) => void) | null = null;

  /** The /grants namespace hears every grant set and every live grant dropped. */
  setGrantListener(listener: ((event: ShareIntentGrantEvent) => void) | null): void {
    this.grantListener = listener;
  }

  /**
   * The document's live grants, one entry per staged blob, newest first: what
   * a recipient without a session may read. Nothing of a row but its base and
   * the idHashes it vouches for. An opaque link id reads the same as a ddocId:
   * the blob is inline, so nothing here names the on-chain file.
   */
  async listGrants(documentId: string): Promise<ShareIntentGrantEnvelopeRecord[]> {
    const rows = await ShareIntentModel.find(
      {
        documentId,
        state: { $in: GRANT_LIVE_STATES },
        grant: { $ne: null },
        // A grant on a row nobody runs any more (the owner's tab died between
        // the post and the send) is not served for ever; the app applies the
        // same shelf life on its side.
        "grant.postedAt": { $gt: Date.now() - GRANT_TTL_MS },
      },
      { _id: 1, grant: 1, seq: 1 }
    )
      .sort({ seq: -1 })
      .lean();
    return groupGrants(
      (rows as Pick<IShareIntent, "_id" | "seq" | "grant">[])
        .filter((r) => r.grant)
        .map((r) => ({ _id: r._id, seq: r.seq, grant: r.grant as ShareIntentGrant }))
    );
  }

  /**
   * Failed rows still owing the unenroll their grant staged, untouched for
   * `minAgeMs`: the tab did not run it (or did not report that it did), so the
   * worker does. A row inside its backoff waits.
   */
  async listFailedOwingOlderThan(
    cutoffMs: number,
    limit: number,
    now: number = Date.now()
  ): Promise<ShareIntentWorkerRow[]> {
    return this.listForSweep(
      {
        state: "failed",
        onFail: { $ne: null },
        $and: [{ $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] }],
      },
      cutoffMs,
      limit
    );
  }

  /**
   * The row's owed unenroll ran (or was given up on): nothing more for the
   * worker. Only while the row is still failed: a Retry meanwhile re-admitted
   * the member and already cleared it, and must not be clobbered.
   */
  /**
   * Clears a failed row's owed drop, only while it is still the one the
   * caller ran: a Retry in between may have recorded a newer pair, which must
   * be run, not cleared.
   */
  async clearOnFail(
    documentId: string,
    intentId: string,
    ran: ShareIntentPostAnchor
  ): Promise<void> {
    await ShareIntentModel.updateOne(
      { _id: intentId, documentId, state: "failed", onFail: ran },
      { $set: { onFail: null, updatedAt: Date.now() } }
    );
  }

  /**
   * The unenroll a failed row still owes, read right before the worker makes
   * the call: null once a Retry re-admitted the member (the add reinstates
   * them, and a late unenroll would evict them) or the row moved on.
   */
  async readOwedUnenroll(
    documentId: string,
    intentId: string
  ): Promise<ShareIntentPostAnchor | null> {
    const row = (await ShareIntentModel.findOne(
      { _id: intentId, documentId, state: "failed" },
      { onFail: 1 }
    ).lean()) as Pick<IShareIntent, "onFail"> | null;
    return row?.onFail ?? null;
  }

  /**
   * Insert one intent with the next seq for its document. Idempotent on the
   * intent id: a replayed POST returns the stored row and `created:false`.
   */
  async createIntent(
    input: CreateShareIntentInput
  ): Promise<{ created: boolean; intent: ShareIntentRecord }> {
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
    const running = patch.state === "admitted" || patch.state === "anchoring";
    const final =
      patch.state === "settled" || patch.state === "failed" || patch.state === "superseded";
    // A row being run is leased to the holder that admitted it. Another holder
    // may take it only once the lease has run out (the first device is gone).
    // Closing a row as superseded honours the lease too: a device pairing an
    // open add with a later remove must not close an add another device is
    // anchoring at that moment, or the add lands and the remove never runs.
    const leaseChecked = (running || patch.state === "superseded") && !!patch.holder;
    const leaseFilter = leaseChecked
      ? { $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }, { leaseHolder: patch.holder }] }
      : {};
    // A rewritten delta (P3 supersede) is only ever stored on an open row.
    const resealed = patch.delta !== undefined && patch.state === "admitted";
    // A grant is posted by the device running the row, on an open row only.
    const granting = patch.grant !== undefined && patch.state === "admitted" && !!patch.holder;
    // A row that ever handed out a grant is never closed as superseded: the
    // member the grant let in must leave through a real cut, not a cancelled
    // add. `hadGrant`, not the live grant: a retried row has dropped its grant
    // but that member may still be at the gate.
    // A row that owes a drop is refused too: its run re-admitted the member at
    // the gate (lifting any denylist) before any grant existed, and closing it
    // would clear the drop with nothing putting the denylist back.
    const supersedeFilter =
      patch.state === "superseded" ? { hadGrant: { $ne: true }, onFail: null } : {};
    const updated = await ShareIntentModel.findOneAndUpdate(
      {
        _id: intentId,
        documentId,
        state: { $in: allowedFrom },
        ...(opts.expectUserOpHash !== undefined ? { userOpHash: opts.expectUserOpHash } : {}),
        ...leaseFilter,
        ...supersedeFilter,
      },
      {
        $set: {
          state: patch.state,
          updatedAt: now,
          ...(patch.userOpHash !== undefined ? { userOpHash: patch.userOpHash } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
          ...(resealed ? { delta: patch.delta } : {}),
          // Retry clears the last failure and the calls staged for the run that
          // failed: the next run stages its own, at the epoch it lands on. A
          // reseal keeps them: the row stays with the run that staged them.
          ...(patch.state === "admitted" && !resealed
            ? {
                error: null,
                postAnchor: null,
                postAnchorAttempts: 0,
                nextAttemptAt: null,
              }
            : {}),
          // A re-admit (Retry, the executor taking a requeued row, the sweep's
          // requeue) never clears the drop a row owes: the run records a new
          // pair the moment its add re-admits the member at the gate, which
          // outdates the old one there, and a run that fails before that still
          // owes the old one.
          // A final row owes the gate nothing: the staged tokens must not outlive it
          // (a settled row keeps its retention, a failed one has none).
          ...(final ? { postAnchor: null } : {}),
          ...(patch.postAnchor !== undefined && patch.state === "admitted"
            ? { postAnchor: patch.postAnchor }
            : {}),
          // The grant lives while the row is open and goes on every final state.
          // A landed row needs none (the chain lists them); a failed row owes
          // the unenroll in `onFail`, which stays for the worker unless the tab
          // reports it ran the calls itself (`onFail: null`); a superseded row
          // never had one (filter above).
          ...(granting
            ? { grant: patch.grant, hadGrant: true, postAnchorAttempts: 0, nextAttemptAt: null }
            : {}),
          ...(patch.onFail !== undefined &&
          ((patch.state === "admitted" && !!patch.holder) || patch.state === "failed")
            ? { onFail: patch.onFail }
            : {}),
          ...(final ? { grant: null } : {}),
          ...(patch.state === "settled" || patch.state === "superseded" ? { onFail: null } : {}),
          // The lease: taken or refreshed by a named holder, cleared by the
          // sweep's requeue (no holder) and on every final state.
          ...(running && patch.holder
            ? { leaseHolder: patch.holder, leaseUntil: now + config.shareIntents.leaseMs }
            : running || final
              ? { leaseHolder: null, leaseUntil: null }
              : {}),
          ...(patch.state === "settled" || patch.state === "superseded"
            ? { settledAt: new Date(now) }
            : {}), // starts the retention clock
        },
      },
      { new: true }
    ).lean();
    if (updated) {
      const record = toShareIntentRecord(updated as IShareIntent);
      if (granting && record.grant) {
        this.grantListener?.({ type: "grant", documentId, intentId });
      } else if (final && record.hadGrant) {
        // The update cleared the grant in the same write, so `hadGrant` is the
        // signal. A row that failed, was retried without a new grant and failed
        // again announces a drop nobody holds; a listener keeps its session on
        // a drop regardless, so that is noise, not harm, and saves a read.
        this.grantListener?.({ type: "grant-gone", documentId, intentId });
      }
      return record;
    }
    const current = await ShareIntentModel.findOne({ _id: intentId, documentId }).lean();
    if (!current) return null;
    const row = current as IShareIntent;
    if (opts.expectUserOpHash !== undefined && row.userOpHash !== opts.expectUserOpHash) {
      // The row moved on to another send since the caller read it: not a conflict, just not ours.
      return null;
    }
    if (patch.state === "superseded" && row.hadGrant && allowedFrom.includes(row.state)) {
      throw new ShareIntentConflictError("intent handed out a grant and cannot be superseded");
    }
    if (patch.state === "superseded" && row.onFail != null && allowedFrom.includes(row.state)) {
      throw new ShareIntentConflictError("intent owes the gate a drop and cannot be superseded");
    }
    if (
      leaseChecked &&
      allowedFrom.includes(row.state) &&
      row.leaseHolder &&
      row.leaseHolder !== patch.holder &&
      (row.leaseUntil ?? 0) >= now
    ) {
      throw new ShareIntentLeaseError("intent is held by another device");
    }
    throw new ShareIntentConflictError(`cannot move intent from ${row.state} to ${patch.state}`);
  }

  /**
   * The document's open and failed intents in seq order; with `includeSettled`,
   * the settled ones still within their retention too.
   */
  async listIntents(
    documentId: string,
    opts: ListShareIntentsOptions = {}
  ): Promise<ShareIntentRecord[]> {
    const rows = await ShareIntentModel.find(
      {
        documentId,
        ...(opts.includeSettled ? {} : { state: { $nin: ["settled", "superseded"] } }),
      },
      // The blob is the recipients' read; the owner's list never carries it.
      { "grant.envelope": 0 }
    )
      .sort({ seq: 1 })
      .lean();
    return (rows as IShareIntent[]).map(toShareIntentRecord);
  }

  /**
   * Intents the device sent whose receipt nobody has reported for `minAgeMs`,
   * least recently asked first, and none asked again within `minAgeMs`: a
   * permanently pending op cannot sit at the head of every pass.
   */
  async listAnchoringOlderThan(cutoffMs: number, limit: number): Promise<ShareIntentWorkerRow[]> {
    return this.listForSweep({ state: "anchoring", userOpHash: { $ne: null } }, cutoffMs, limit);
  }

  /**
   * Intents whose receipt landed with a gate call still owed (P2), untouched
   * for `minAgeMs`: the device's tab did not finish the call, so the worker
   * runs it with the op-scoped tokens the device staged.
   */
  async listAnchoredOlderThan(
    cutoffMs: number,
    limit: number,
    now: number = Date.now()
  ): Promise<ShareIntentWorkerRow[]> {
    return this.listForSweep(
      {
        state: "anchored",
        postAnchor: { $ne: null },
        // a row still inside its backoff waits; it must not take the page from a fresh one
        $and: [{ $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] }],
      },
      cutoffMs,
      limit
    );
  }

  private async listForSweep(
    match: Record<string, unknown>,
    cutoffMs: number,
    limit: number
  ): Promise<ShareIntentWorkerRow[]> {
    const rows = await ShareIntentModel.find(
      {
        ...match,
        updatedAt: { $lt: cutoffMs },
        $or: [{ sweptAt: null }, { sweptAt: { $lt: cutoffMs } }],
      },
      { "grant.envelope": 0 }
    )
      .sort({ sweptAt: 1, updatedAt: 1 })
      .limit(limit)
      .lean();
    return (rows as IShareIntent[]).map(toWorkerRow);
  }

  /**
   * One more worker pass could not finish the row's post-anchor calls. Counts
   * the attempt and keeps the gate's last error on the row; the row stays
   * `anchored` for the next pass. Returns the attempts so far, or null when
   * the row is no longer anchored (the tab finished it meanwhile).
   */
  async recordPostAnchorAttempt(
    documentId: string,
    intentId: string,
    error: string,
    /** the wait before the next attempt, from the attempts made so far; none means ask next pass */
    backoffMs?: (attempts: number) => number,
    /** the state the row must still be in: `anchored` for post-anchor calls, `failed` for a grant's unenroll */
    state: Extract<ShareIntentState, "anchored" | "failed"> = "anchored"
  ): Promise<number | null> {
    const now = Date.now();
    // A failed row keeps the error the panel shows (why the share failed);
    // the gate's transient reason is the worker's business, not the owner's.
    const updated = await ShareIntentModel.findOneAndUpdate(
      { _id: intentId, documentId, state },
      {
        $inc: { postAnchorAttempts: 1 },
        $set: { updatedAt: now, ...(state === "anchored" ? { error } : {}) },
      },
      { new: true }
    ).lean();
    if (!updated) return null;
    const attempts = (updated as IShareIntent).postAnchorAttempts ?? 0;
    if (backoffMs) {
      await ShareIntentModel.updateOne(
        { _id: intentId, documentId, state },
        { $set: { nextAttemptAt: now + backoffMs(attempts) } }
      );
    }
    return attempts;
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

/** The row is leased to another device whose lease has not run out. */
export class ShareIntentLeaseError extends ShareIntentConflictError {}

export const shareIntentStore = new ShareIntentStore();
