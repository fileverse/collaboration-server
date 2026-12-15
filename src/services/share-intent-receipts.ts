import type { ShareIntentStore, ShareIntentWorkerRow } from "./share-intent-store";
import type { UserOperationOutcome } from "../utils/bundler";
import type { GateCallOutcome } from "../utils/gate";
import type { ShareIntentPostAnchorCall } from "../database/models";

// The receipt sweep (TEC-3404 P1): an intent the device marked `anchoring`
// with its user-operation hash normally gets its `settled` PATCH from the
// same tab. A tab closed after the send never reports back, so this pass asks
// the bundler itself for intents left in `anchoring` longer than `minAgeMs`.
// Best-effort: a pending or unreadable outcome is left for the next pass. An
// op the bundler dropped before inclusion goes back to `admitted` so the next
// executor runs it again; only a revert or an explicit failure marks `failed`.
// Every write is conditioned on the hash the pass read, so a tab that re-sent
// the anchor meanwhile is never overwritten with a verdict on the old one.
//
// P2: an included anchor whose row carries `postAnchor` still owes the gate a
// call (the revoke that advances the gate's epoch). The row moves to
// `anchored` and the call runs at once with the staged op-scoped tokens; a
// transient gate error leaves it `anchored` for the gate pass below.

export interface PostAnchorDeps {
  store: Pick<ShareIntentStore, "patchIntent" | "recordPostAnchorAttempt">;
  callGate: (call: ShareIntentPostAnchorCall) => Promise<GateCallOutcome>;
  /** transient gate failures tolerated before the row fails */
  maxAttempts: number;
  /** the wait before the next attempt, from the attempts made so far */
  backoffMs?: (attempts: number) => number;
}

export type PostAnchorResult = "settled" | "retry" | "failed" | "gone";

/**
 * Run the row's post-anchor calls in order. A stale epoch is final for a
 * denylisting revoke: the gate moved past the target without this member's
 * cut, so the change must run again from the panel (Retry re-anchors at the
 * current epoch and revokes there). For a mechanical epoch bump a stale
 * epoch means the bump already happened.
 */
export const runPostAnchor = async (
  row: ShareIntentWorkerRow,
  deps: PostAnchorDeps
): Promise<PostAnchorResult> => {
  const calls = row.postAnchor?.calls ?? [];
  for (const call of calls) {
    const result = await deps.callGate(call);
    if (result.outcome === "ok") continue;
    if (result.outcome === "stale-epoch" && call.kind === "revoke" && !call.addToDenylist) continue;
    // The member was re-invited after this pair was minted (a re-run of a call
    // whose answer was lost): there is nothing to cut, the call is done.
    if (result.outcome === "reinstated-since") continue;
    const reason =
      result.outcome === "stale-epoch"
        ? "the access gate moved on before this change applied; retry it"
        : result.reason;
    if (result.outcome === "unavailable") {
      const attempts = await deps.store.recordPostAnchorAttempt(
        row.documentId,
        row.id,
        reason,
        deps.backoffMs
      );
      if (attempts === null) return "gone";
      if (attempts < deps.maxAttempts) return "retry";
    }
    const failed = await deps.store.patchIntent(row.documentId, row.id, {
      state: "failed",
      error: reason,
    });
    return failed ? "failed" : "gone";
  }
  const settled = await deps.store.patchIntent(row.documentId, row.id, { state: "settled" });
  return settled ? "settled" : "gone";
};

export type FailedGrantResult = "cleared" | "retry" | "given-up" | "gone";

/**
 * A failed row whose grant let a member in owes the gate an unenroll (instant
 * access). The tab runs it on failure when alive; this runs it for the rows
 * whose tab did not. The call moves no epoch and is idempotent, so a row both
 * ran is fine. A transient gate error waits out the backoff; a rejection or
 * the attempt budget clears the row and is logged, since the member then
 * stays enrolled with no voucher on chain until the owner removes them or
 * re-runs the share (a cut drops only the members it names).
 */
export const runOnFail = async (
  row: ShareIntentWorkerRow,
  deps: {
    store: Pick<ShareIntentStore, "clearOnFail" | "recordPostAnchorAttempt" | "readOwedUnenroll">;
    callGate: PostAnchorDeps["callGate"];
    maxAttempts: number;
    backoffMs?: (attempts: number) => number;
    onGivenUp?: (row: ShareIntentWorkerRow, reason: string) => void;
  }
): Promise<FailedGrantResult> => {
  // Run what the row owes now, not what the pass listed: a Retry since then
  // may have re-admitted the member and recorded a newer pair (the older one
  // is then refused by the gate), and the pass can take minutes across its
  // batch. Cleared only while it is still the value that ran.
  const owed = await deps.store.readOwedUnenroll(row.documentId, row.id);
  if (!owed) return "gone";
  for (const call of owed.calls) {
    const result = await deps.callGate(call);
    if (result.outcome === "ok") continue;
    // For a staged revoke they mean the member is already past this call;
    // /unenroll answers reinstated-since when the owner's Retry re-admitted
    // the member after the pair was staged (the gate refuses the pair).
    if (result.outcome === "stale-epoch" || result.outcome === "reinstated-since") continue;
    if (result.outcome === "unavailable") {
      const attempts = await deps.store.recordPostAnchorAttempt(
        row.documentId,
        row.id,
        result.reason,
        deps.backoffMs,
        "failed"
      );
      if (attempts === null) return "gone";
      if (attempts < deps.maxAttempts) return "retry";
    }
    deps.onGivenUp?.(row, result.reason);
    await deps.store.clearOnFail(row.documentId, row.id, owed);
    return "given-up";
  }
  await deps.store.clearOnFail(row.documentId, row.id, owed);
  return "cleared";
};

/** The failed-grant pass: rows left `failed` with an unenroll owed, least recently asked first. */
export const settleFailedGrants = async (deps: {
  store: Pick<
    ShareIntentStore,
    | "listFailedOwingOlderThan"
    | "markSwept"
    | "clearOnFail"
    | "recordPostAnchorAttempt"
    | "readOwedUnenroll"
  >;
  callGate: PostAnchorDeps["callGate"];
  maxAttempts: number;
  now: number;
  minAgeMs: number;
  maxBackoffMs?: number;
  batchSize: number;
  onGivenUp?: (row: ShareIntentWorkerRow, reason: string) => void;
}): Promise<{ scanned: number; cleared: number; retried: number; givenUp: number }> => {
  const { store, now, minAgeMs, batchSize } = deps;
  const maxBackoffMs = deps.maxBackoffMs ?? 60 * 60 * 1000;
  const backoffMs = (attempts: number) => postAnchorBackoffMs(attempts, minAgeMs, maxBackoffMs);
  const candidates = await store.listFailedOwingOlderThan(now - minAgeMs, batchSize, now);
  await store.markSwept(
    candidates.map((c) => c.id),
    now
  );
  let cleared = 0;
  let retried = 0;
  let givenUp = 0;
  for (const row of candidates) {
    const outcome = await runOnFail(row, {
      store,
      callGate: deps.callGate,
      maxAttempts: deps.maxAttempts,
      backoffMs,
      onGivenUp: deps.onGivenUp,
    });
    if (outcome === "cleared") cleared++;
    else if (outcome === "retry") retried++;
    else if (outcome === "given-up") givenUp++;
  }
  return { scanned: candidates.length, cleared, retried, givenUp };
};

export const settleAnchoringIntents = async (deps: {
  store: Pick<
    ShareIntentStore,
    "listAnchoringOlderThan" | "patchIntent" | "markSwept" | "recordPostAnchorAttempt"
  >;
  readOutcome: (userOpHash: string) => Promise<UserOperationOutcome>;
  callGate: PostAnchorDeps["callGate"];
  maxAttempts: number;
  now: number;
  minAgeMs: number;
  /** the longest wait between two post-anchor attempts on one row */
  maxBackoffMs?: number;
  batchSize: number;
}): Promise<{
  scanned: number;
  settled: number;
  anchored: number;
  failed: number;
  requeued: number;
}> => {
  const { store, readOutcome, now, minAgeMs, batchSize } = deps;
  const candidates = await store.listAnchoringOlderThan(now - minAgeMs, batchSize);
  // Mark the pass first so a hung bundler read cannot pin these rows to the head of every pass.
  await store.markSwept(
    candidates.map((c) => c.id),
    now
  );
  let settled = 0;
  let anchored = 0;
  let failed = 0;
  let requeued = 0;
  for (const intent of candidates) {
    if (!intent.userOpHash) continue;
    const result = await readOutcome(intent.userOpHash);
    if (result.outcome === "pending") continue;
    const owesGate = result.outcome === "success" && intent.postAnchor !== null;
    const patch =
      result.outcome === "success"
        ? { state: owesGate ? ("anchored" as const) : ("settled" as const) }
        : result.outcome === "failed"
          ? { state: "failed" as const, error: result.reason }
          : { state: "admitted" as const, userOpHash: null, error: null };
    const updated = await store.patchIntent(intent.documentId, intent.id, patch, {
      expectUserOpHash: intent.userOpHash,
    });
    if (!updated) continue;
    if (owesGate) {
      const outcome = await runPostAnchor(intent, {
        store,
        callGate: deps.callGate,
        maxAttempts: deps.maxAttempts,
        backoffMs: (attempts) =>
          postAnchorBackoffMs(attempts, minAgeMs, deps.maxBackoffMs ?? 60 * 60 * 1000),
      });
      if (outcome === "settled") settled++;
      else if (outcome === "failed") failed++;
      else if (outcome === "retry") anchored++;
    } else if (result.outcome === "success") settled++;
    else if (result.outcome === "failed") failed++;
    else requeued++;
  }
  return { scanned: candidates.length, settled, anchored, failed, requeued };
};

/**
 * How long a row waits after its n-th failed post-anchor attempt before the
 * gate pass asks again: `minAgeMs` doubled per attempt, capped. A gate deploy
 * or an incident of an hour or two is ridden out instead of spending the
 * whole attempt budget in the first fifteen minutes.
 */
export const postAnchorBackoffMs = (
  attempts: number,
  minAgeMs: number,
  maxBackoffMs: number
): number => Math.min(minAgeMs * 2 ** Math.max(0, attempts), maxBackoffMs);

/**
 * The gate pass (P2): rows left `anchored` for `minAgeMs`, least recently
 * asked first. The device's tab did not finish the call; this runs it. A row
 * that already failed attempts waits out its backoff before it is asked again.
 */
export const settleAnchoredIntents = async (deps: {
  store: Pick<
    ShareIntentStore,
    "listAnchoredOlderThan" | "patchIntent" | "markSwept" | "recordPostAnchorAttempt"
  >;
  callGate: PostAnchorDeps["callGate"];
  maxAttempts: number;
  now: number;
  minAgeMs: number;
  /** the longest wait between two attempts on one row */
  maxBackoffMs?: number;
  batchSize: number;
}): Promise<{ scanned: number; settled: number; retried: number; failed: number }> => {
  const { store, now, minAgeMs, batchSize } = deps;
  const maxBackoffMs = deps.maxBackoffMs ?? 60 * 60 * 1000;
  const backoffMs = (attempts: number) => postAnchorBackoffMs(attempts, minAgeMs, maxBackoffMs);
  // Rows still inside their backoff are left out by the query itself (their
  // nextAttemptAt is ahead of now), so they never take the page from a row
  // that just reached anchored.
  const candidates = await store.listAnchoredOlderThan(now - minAgeMs, batchSize, now);
  await store.markSwept(
    candidates.map((c) => c.id),
    now
  );
  let settled = 0;
  let retried = 0;
  let failed = 0;
  for (const row of candidates) {
    const outcome = await runPostAnchor(row, {
      store,
      callGate: deps.callGate,
      maxAttempts: deps.maxAttempts,
      backoffMs,
    });
    if (outcome === "settled") settled++;
    else if (outcome === "failed") failed++;
    else if (outcome === "retry") retried++;
  }
  return { scanned: candidates.length, settled, retried, failed };
};
