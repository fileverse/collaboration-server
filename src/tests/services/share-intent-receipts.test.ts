import { describe, it, expect, vi } from "vitest";
import { settleAnchoringIntents } from "../../services/share-intent-receipts";
import { canTransition } from "../../services/share-intent-store";
import type { UserOperationOutcome } from "../../utils/bundler";

const anchoring = (id: string, userOpHash: string | null, updatedAt: number) => ({
  id,
  documentId: "doc-1",
  seq: 1,
  kind: "add" as const,
  delta: "sealed",
  baseGateHash: null,
  state: "anchoring" as const,
  userOpHash,
  error: null,
  createdAt: updatedAt,
  updatedAt,
});

describe("settleAnchoringIntents", () => {
  it("settles included ops, fails reverted ones, requeues dropped sends, leaves pending ones, and conditions every write on the hash it read", async () => {
    const store = {
      listAnchoringOlderThan: vi.fn().mockResolvedValue([
        anchoring("ok", "0x1", 0),
        anchoring("rev", "0x2", 0),
        anchoring("pending", "0x3", 0),
        anchoring("dropped", "0x4", 0),
        anchoring("nohash", null, 0),
      ]),
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({ ...anchoring(id, "0x", 0), ...patch })),
      markSwept: vi.fn(async () => undefined),
    };
    const outcomes: Record<string, UserOperationOutcome> = {
      "0x1": { outcome: "success", transactionHash: "0xtx" },
      "0x2": { outcome: "failed", reason: "bundler status reverted" },
      "0x3": { outcome: "pending" },
      "0x4": { outcome: "dropped", reason: "bundler status rejected" },
    };
    const readOutcome = vi.fn(async (h: string) => outcomes[h]);

    const out = await settleAnchoringIntents({
      store, readOutcome, now: 100_000, minAgeMs: 60_000, batchSize: 50,
    });

    expect(store.listAnchoringOlderThan).toHaveBeenCalledWith(40_000, 50);
    expect(store.markSwept).toHaveBeenCalledWith(["ok", "rev", "pending", "dropped", "nohash"], 100_000);
    expect(out).toEqual({ scanned: 5, settled: 1, failed: 1, requeued: 1 });
    expect(store.patchIntent).toHaveBeenCalledWith("doc-1", "ok", { state: "settled" }, { expectUserOpHash: "0x1" });
    expect(store.patchIntent).toHaveBeenCalledWith(
      "doc-1", "rev", { state: "failed", error: "bundler status reverted" }, { expectUserOpHash: "0x2" }
    );
    expect(store.patchIntent).toHaveBeenCalledWith(
      "doc-1", "dropped", { state: "admitted", userOpHash: null, error: null }, { expectUserOpHash: "0x4" }
    );
    expect(store.patchIntent).toHaveBeenCalledTimes(3);
    expect(readOutcome).toHaveBeenCalledTimes(4);
  });

  it("counts nothing for a row another send took over since the read", async () => {
    const store = {
      listAnchoringOlderThan: vi.fn().mockResolvedValue([anchoring("moved", "0x1", 0)]),
      patchIntent: vi.fn(async () => null),
      markSwept: vi.fn(async () => undefined),
    };
    const out = await settleAnchoringIntents({
      store,
      readOutcome: vi.fn(async () => ({ outcome: "success" as const, transactionHash: "0xtx" })),
      now: 100_000, minAgeMs: 60_000, batchSize: 50,
    });
    expect(out).toEqual({ scanned: 1, settled: 0, failed: 0, requeued: 0 });
  });

  it("does nothing when no intent is old enough", async () => {
    const store = { listAnchoringOlderThan: vi.fn().mockResolvedValue([]), patchIntent: vi.fn(), markSwept: vi.fn() };
    const out = await settleAnchoringIntents({
      store, readOutcome: vi.fn(), now: 1, minAgeMs: 1, batchSize: 1,
    });
    expect(out).toEqual({ scanned: 0, settled: 0, failed: 0, requeued: 0 });
    expect(store.patchIntent).not.toHaveBeenCalled();
  });
});

describe("intent state machine", () => {
  it("allows the executor's forward moves and Retry, refuses backward moves", () => {
    expect(canTransition("queued", "admitted")).toBe(true);
    expect(canTransition("admitted", "anchoring")).toBe(true);
    expect(canTransition("admitted", "settled")).toBe(true); // finished with nothing left to anchor
    expect(canTransition("anchoring", "settled")).toBe(true);
    expect(canTransition("anchoring", "failed")).toBe(true);
    expect(canTransition("anchoring", "admitted")).toBe(true); // a dropped send goes back to the queue
    expect(canTransition("failed", "admitted")).toBe(true); // Retry
    expect(canTransition("settled", "admitted")).toBe(false);
    expect(canTransition("settled", "failed")).toBe(false);
    expect(canTransition("queued", "settled")).toBe(false);
  });
});
