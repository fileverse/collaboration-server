import type { ShareIntentRecord } from "../types/index";
import type { ShareIntentStore } from "./share-intent-store";
import type { UserOperationOutcome } from "../utils/bundler";

// The receipt sweep (TEC-3404 P1): an intent the device marked `anchoring`
// with its user-operation hash normally gets its `settled` PATCH from the
// same tab. A tab closed after the send never reports back, so this pass asks
// the bundler itself for intents left in `anchoring` longer than `minAgeMs`.
// Best-effort: a pending or unreadable outcome is left for the next pass.
export const settleAnchoringIntents = async (deps: {
  store: Pick<ShareIntentStore, "listAnchoringOlderThan" | "patchIntent" | "markSwept">;
  readOutcome: (userOpHash: string) => Promise<UserOperationOutcome>;
  onUpdate: (intent: ShareIntentRecord) => Promise<void>;
  now: number;
  minAgeMs: number;
  batchSize: number;
}): Promise<{ scanned: number; settled: number; failed: number }> => {
  const { store, readOutcome, onUpdate, now, minAgeMs, batchSize } = deps;
  const candidates = await store.listAnchoringOlderThan(now - minAgeMs, batchSize);
  // Mark the pass first so a hung bundler read cannot pin these rows to the head of every pass.
  await store.markSwept(
    candidates.map((c) => c.id),
    now
  );
  let settled = 0;
  let failed = 0;
  for (const intent of candidates) {
    if (!intent.userOpHash) continue;
    const result = await readOutcome(intent.userOpHash);
    if (result.outcome === "pending") continue;
    const updated = await store.patchIntent(intent.documentId, intent.id, {
      state: result.outcome === "success" ? "settled" : "failed",
      ...(result.outcome === "failed" ? { error: result.reason } : {}),
    });
    if (!updated) continue;
    if (result.outcome === "success") settled++;
    else failed++;
    await onUpdate(updated);
  }
  return { scanned: candidates.length, settled, failed };
};
