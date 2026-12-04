import type { ShareIntentStore } from "./share-intent-store";
import type { UserOperationOutcome } from "../utils/bundler";

// The receipt sweep (TEC-3404 P1): an intent the device marked `anchoring`
// with its user-operation hash normally gets its `settled` PATCH from the
// same tab. A tab closed after the send never reports back, so this pass asks
// the bundler itself for intents left in `anchoring` longer than `minAgeMs`.
// Best-effort: a pending or unreadable outcome is left for the next pass. An
// op the bundler dropped before inclusion goes back to `admitted` so the next
// executor runs it again; only a revert or an explicit failure marks `failed`.
// Every write is conditioned on the hash the pass read, so a tab that re-sent
// the anchor meanwhile is never overwritten with a verdict on the old one.
export const settleAnchoringIntents = async (deps: {
  store: Pick<ShareIntentStore, "listAnchoringOlderThan" | "patchIntent" | "markSwept">;
  readOutcome: (userOpHash: string) => Promise<UserOperationOutcome>;
  now: number;
  minAgeMs: number;
  batchSize: number;
}): Promise<{ scanned: number; settled: number; failed: number; requeued: number }> => {
  const { store, readOutcome, now, minAgeMs, batchSize } = deps;
  const candidates = await store.listAnchoringOlderThan(now - minAgeMs, batchSize);
  // Mark the pass first so a hung bundler read cannot pin these rows to the head of every pass.
  await store.markSwept(
    candidates.map((c) => c.id),
    now
  );
  let settled = 0;
  let failed = 0;
  let requeued = 0;
  for (const intent of candidates) {
    if (!intent.userOpHash) continue;
    const result = await readOutcome(intent.userOpHash);
    if (result.outcome === "pending") continue;
    const patch =
      result.outcome === "success"
        ? { state: "settled" as const }
        : result.outcome === "failed"
          ? { state: "failed" as const, error: result.reason }
          : { state: "admitted" as const, userOpHash: null, error: null };
    const updated = await store.patchIntent(intent.documentId, intent.id, patch, {
      expectUserOpHash: intent.userOpHash,
    });
    if (!updated) continue;
    if (result.outcome === "success") settled++;
    else if (result.outcome === "failed") failed++;
    else requeued++;
  }
  return { scanned: candidates.length, settled, failed, requeued };
};
