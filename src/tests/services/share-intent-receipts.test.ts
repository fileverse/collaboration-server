import { describe, it, expect, vi } from "vitest";
import {
  runPostAnchor,
  settleAnchoredIntents,
  settleAnchoringIntents,
} from "../../services/share-intent-receipts";
import { canTransition, type ShareIntentWorkerRow } from "../../services/share-intent-store";
import type { UserOperationOutcome } from "../../utils/bundler";
import type { GateCallOutcome } from "../../utils/gate";
import type { ShareIntentPostAnchorCall } from "../../database/models";

const anchoring = (
  id: string,
  userOpHash: string | null,
  updatedAt: number,
  over: Partial<ShareIntentWorkerRow> = {}
): ShareIntentWorkerRow => ({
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
  postAnchor: null,
  postAnchorAttempts: 0,
  onFail: null,
  grant: null,
  hadGrant: false,
  owesDrop: false,
  ...over,
});

const revokeCall = (
  over: Partial<
    ShareIntentWorkerRow["postAnchor"] extends infer _
      ? { addToDenylist: boolean; epoch: number }
      : never
  > = {}
) => ({
  kind: "revoke" as const,
  docId: "doc-1",
  idHash: "h1",
  epoch: 3,
  addToDenylist: true,
  ownerUcan: "owner-ucan",
  identityUcan: "identity-ucan",
  ...over,
});

const gateOk = vi.fn(async (): Promise<GateCallOutcome> => ({ outcome: "ok" }));
const withGate = { callGate: gateOk, maxAttempts: 10 };

describe("settleAnchoringIntents", () => {
  it("settles included ops, fails reverted ones, requeues dropped sends, leaves pending ones, and conditions every write on the hash it read", async () => {
    const store = {
      listAnchoringOlderThan: vi
        .fn()
        .mockResolvedValue([
          anchoring("ok", "0x1", 0),
          anchoring("rev", "0x2", 0),
          anchoring("pending", "0x3", 0),
          anchoring("dropped", "0x4", 0),
          anchoring("nohash", null, 0),
        ]),
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({
        ...anchoring(id, "0x", 0),
        ...patch,
      })),
      markSwept: vi.fn(async () => undefined),
      recordPostAnchorAttempt: vi.fn(),
    };
    const outcomes: Record<string, UserOperationOutcome> = {
      "0x1": { outcome: "success", transactionHash: "0xtx" },
      "0x2": { outcome: "failed", reason: "bundler status reverted" },
      "0x3": { outcome: "pending" },
      "0x4": { outcome: "dropped", reason: "bundler status rejected" },
    };
    const readOutcome = vi.fn(async (h: string) => outcomes[h]);

    const out = await settleAnchoringIntents({
      store,
      readOutcome,
      ...withGate,
      now: 100_000,
      minAgeMs: 60_000,
      batchSize: 50,
    });

    expect(store.listAnchoringOlderThan).toHaveBeenCalledWith(40_000, 50);
    expect(store.markSwept).toHaveBeenCalledWith(
      ["ok", "rev", "pending", "dropped", "nohash"],
      100_000
    );
    expect(out).toEqual({ scanned: 5, settled: 1, anchored: 0, failed: 1, requeued: 1 });
    expect(store.patchIntent).toHaveBeenCalledWith(
      "doc-1",
      "ok",
      { state: "settled" },
      { expectUserOpHash: "0x1" }
    );
    expect(store.patchIntent).toHaveBeenCalledWith(
      "doc-1",
      "rev",
      { state: "failed", error: "bundler status reverted" },
      { expectUserOpHash: "0x2" }
    );
    expect(store.patchIntent).toHaveBeenCalledWith(
      "doc-1",
      "dropped",
      { state: "admitted", userOpHash: null, error: null },
      { expectUserOpHash: "0x4" }
    );
    expect(store.patchIntent).toHaveBeenCalledTimes(3);
    expect(readOutcome).toHaveBeenCalledTimes(4);
    expect(gateOk).not.toHaveBeenCalled();
  });

  it("counts nothing for a row another send took over since the read", async () => {
    const store = {
      listAnchoringOlderThan: vi.fn().mockResolvedValue([anchoring("moved", "0x1", 0)]),
      patchIntent: vi.fn(async () => null),
      markSwept: vi.fn(async () => undefined),
      recordPostAnchorAttempt: vi.fn(),
    };
    const out = await settleAnchoringIntents({
      store,
      readOutcome: vi.fn(async () => ({ outcome: "success" as const, transactionHash: "0xtx" })),
      ...withGate,
      now: 100_000,
      minAgeMs: 60_000,
      batchSize: 50,
    });
    expect(out).toEqual({ scanned: 1, settled: 0, anchored: 0, failed: 0, requeued: 0 });
  });

  it("does nothing when no intent is old enough", async () => {
    const store = {
      listAnchoringOlderThan: vi.fn().mockResolvedValue([]),
      patchIntent: vi.fn(),
      markSwept: vi.fn(),
      recordPostAnchorAttempt: vi.fn(),
    };
    const out = await settleAnchoringIntents({
      store,
      readOutcome: vi.fn(),
      ...withGate,
      now: 1,
      minAgeMs: 1,
      batchSize: 1,
    });
    expect(out).toEqual({ scanned: 0, settled: 0, anchored: 0, failed: 0, requeued: 0 });
    expect(store.patchIntent).not.toHaveBeenCalled();
  });

  it("moves an included anchor that owes a gate call to anchored, makes the call with the staged tokens, then settles", async () => {
    const row = anchoring("cut", "0x1", 0, {
      kind: "remove",
      postAnchor: { calls: [revokeCall()] },
    });
    const store = {
      listAnchoringOlderThan: vi.fn().mockResolvedValue([row]),
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({ ...row, ...patch })),
      markSwept: vi.fn(async () => undefined),
      recordPostAnchorAttempt: vi.fn(),
    };
    const callGate = vi.fn(async (): Promise<GateCallOutcome> => ({ outcome: "ok" }));
    const out = await settleAnchoringIntents({
      store,
      readOutcome: vi.fn(async () => ({ outcome: "success" as const, transactionHash: "0xtx" })),
      callGate,
      maxAttempts: 10,
      now: 100_000,
      minAgeMs: 60_000,
      batchSize: 50,
    });
    expect(out).toEqual({ scanned: 1, settled: 1, anchored: 0, failed: 0, requeued: 0 });
    expect(store.patchIntent.mock.calls[0]).toEqual([
      "doc-1",
      "cut",
      { state: "anchored" },
      { expectUserOpHash: "0x1" },
    ]);
    expect(callGate).toHaveBeenCalledWith(revokeCall());
    expect(store.patchIntent.mock.calls[1]).toEqual(["doc-1", "cut", { state: "settled" }]);
  });

  it("leaves a row anchored on a transient gate error and counts the attempt", async () => {
    const row = anchoring("cut", "0x1", 0, {
      kind: "remove",
      postAnchor: { calls: [revokeCall()] },
    });
    const store = {
      listAnchoringOlderThan: vi.fn().mockResolvedValue([row]),
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({ ...row, ...patch })),
      markSwept: vi.fn(async () => undefined),
      recordPostAnchorAttempt: vi.fn(async () => 1),
    };
    const out = await settleAnchoringIntents({
      store,
      readOutcome: vi.fn(async () => ({ outcome: "success" as const, transactionHash: "0xtx" })),
      callGate: vi.fn(
        async (): Promise<GateCallOutcome> => ({
          outcome: "unavailable",
          reason: "gate /revoke HTTP 503",
        })
      ),
      maxAttempts: 10,
      now: 100_000,
      minAgeMs: 60_000,
      batchSize: 50,
    });
    expect(out).toEqual({ scanned: 1, settled: 0, anchored: 1, failed: 0, requeued: 0 });
    expect(store.recordPostAnchorAttempt).toHaveBeenCalledWith(
      "doc-1",
      "cut",
      "gate /revoke HTTP 503",
      expect.any(Function)
    );
    expect(store.patchIntent).toHaveBeenCalledTimes(1); // only the anchored move
  });
});

describe("runPostAnchor", () => {
  const row = (calls: ReturnType<typeof revokeCall>[]) =>
    anchoring("cut", "0x1", 0, { state: "anchored", kind: "remove", postAnchor: { calls } });
  const makeStore = (attempts: number | null = 1) => ({
    patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({ ...row([]), ...patch })),
    recordPostAnchorAttempt: vi.fn(async () => attempts),
  });

  it("fails a denylisting revoke whose epoch the gate already passed, so the panel's Retry re-anchors it", async () => {
    const store = makeStore();
    const out = await runPostAnchor(row([revokeCall()]), {
      store,
      callGate: vi.fn(async () => ({ outcome: "stale-epoch" as const })),
      maxAttempts: 10,
    });
    expect(out).toBe("failed");
    expect(store.patchIntent).toHaveBeenCalledWith("doc-1", "cut", {
      state: "failed",
      error: "the access gate moved on before this change applied; retry it",
    });
  });

  it("treats a stale epoch as done for a mechanical epoch bump", async () => {
    const store = makeStore();
    const out = await runPostAnchor(row([revokeCall({ addToDenylist: false })]), {
      store,
      callGate: vi.fn(async () => ({ outcome: "stale-epoch" as const })),
      maxAttempts: 10,
    });
    expect(out).toBe("settled");
    expect(store.patchIntent).toHaveBeenCalledWith("doc-1", "cut", { state: "settled" });
  });

  it("fails at once on a rejection, and after the attempt budget on transient errors", async () => {
    let store = makeStore();
    expect(
      await runPostAnchor(row([revokeCall()]), {
        store,
        callGate: vi.fn(async () => ({
          outcome: "rejected" as const,
          reason: "gate /revoke HTTP 403 NOT_DOC_OWNER",
        })),
        maxAttempts: 10,
      })
    ).toBe("failed");
    expect(store.recordPostAnchorAttempt).not.toHaveBeenCalled();
    expect(store.patchIntent).toHaveBeenCalledWith("doc-1", "cut", {
      state: "failed",
      error: "gate /revoke HTTP 403 NOT_DOC_OWNER",
    });

    store = makeStore(10);
    expect(
      await runPostAnchor(row([revokeCall()]), {
        store,
        callGate: vi.fn(async () => ({
          outcome: "unavailable" as const,
          reason: "gate unreachable",
        })),
        maxAttempts: 10,
      })
    ).toBe("failed");
    expect(store.patchIntent).toHaveBeenCalledWith("doc-1", "cut", {
      state: "failed",
      error: "gate unreachable",
    });

    store = makeStore(3);
    expect(
      await runPostAnchor(row([revokeCall()]), {
        store,
        callGate: vi.fn(async () => ({
          outcome: "unavailable" as const,
          reason: "gate unreachable",
        })),
        maxAttempts: 10,
      })
    ).toBe("retry");
    expect(store.patchIntent).not.toHaveBeenCalled();
  });

  it("reports gone when the tab finished the row meanwhile", async () => {
    const store = makeStore(null);
    expect(
      await runPostAnchor(row([revokeCall()]), {
        store,
        callGate: vi.fn(async () => ({ outcome: "unavailable" as const, reason: "x" })),
        maxAttempts: 10,
      })
    ).toBe("gone");
    store.patchIntent.mockResolvedValue(null as never);
    expect(
      await runPostAnchor(row([revokeCall()]), {
        store,
        callGate: vi.fn(async () => ({ outcome: "ok" as const })),
        maxAttempts: 10,
      })
    ).toBe("gone");
  });
});

describe("settleAnchoredIntents", () => {
  it("asks the store for rows due now (the backoff is on the row, not filtered after the page) and hands each failed attempt its backoff", async () => {
    const { postAnchorBackoffMs } = await import("../../services/share-intent-receipts");
    expect([0, 1, 2, 3, 6, 7].map((n) => postAnchorBackoffMs(n, 60_000, 3_600_000))).toEqual([
      60_000, 120_000, 240_000, 480_000, 3_600_000, 3_600_000,
    ]);
    const due = anchoring("due", "0x1", 0, {
      state: "anchored",
      postAnchor: { calls: [revokeCall()] },
      postAnchorAttempts: 3,
    });
    const store = {
      listAnchoredOlderThan: vi.fn().mockResolvedValue([due]),
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({ ...due, ...patch })),
      markSwept: vi.fn(async () => undefined),
      recordPostAnchorAttempt: vi.fn(async () => 4),
    };
    const callGate = vi.fn(
      async (): Promise<GateCallOutcome> => ({ outcome: "unavailable", reason: "503" })
    );
    const out = await settleAnchoredIntents({
      store,
      callGate,
      maxAttempts: 12,
      now: 100_000,
      minAgeMs: 60_000,
      maxBackoffMs: 3_600_000,
      batchSize: 25,
    });
    expect(store.listAnchoredOlderThan).toHaveBeenCalledWith(40_000, 25, 100_000);
    expect(out).toEqual({ scanned: 1, settled: 0, retried: 1, failed: 0 });
    const backoff = (store.recordPostAnchorAttempt.mock.calls[0] as unknown[])[3] as (
      n: number
    ) => number;
    expect([backoff(1), backoff(4), backoff(9)]).toEqual([120_000, 960_000, 3_600_000]);
  });

  it("treats reinstated-since as done: the member was re-invited after the pair was minted, nothing to cut", async () => {
    const store = {
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({ id, ...patch })),
      recordPostAnchorAttempt: vi.fn(async () => 1),
    };
    const out = await runPostAnchor(
      anchoring("cut", "0x1", 0, { state: "anchored", postAnchor: { calls: [revokeCall()] } }),
      {
        store,
        callGate: vi.fn(async () => ({ outcome: "reinstated-since" as const })),
        maxAttempts: 12,
      }
    );
    expect(out).toBe("settled");
    expect(store.patchIntent).toHaveBeenCalledWith("doc-1", "cut", { state: "settled" });
    expect(store.recordPostAnchorAttempt).not.toHaveBeenCalled();
  });

  it("runs the owed calls of rows left anchored and counts the outcomes", async () => {
    const rows = [
      anchoring("a", "0x1", 0, { state: "anchored", postAnchor: { calls: [revokeCall()] } }),
      anchoring("b", "0x2", 0, {
        state: "anchored",
        postAnchor: { calls: [revokeCall({ epoch: 9 })] },
      }),
    ];
    const store = {
      listAnchoredOlderThan: vi.fn().mockResolvedValue(rows),
      patchIntent: vi.fn(async (_doc: string, id: string, patch: any) => ({
        ...rows[0],
        ...patch,
      })),
      markSwept: vi.fn(async () => undefined),
      recordPostAnchorAttempt: vi.fn(async () => 2),
    };
    const callGate = vi.fn(
      async (call: ShareIntentPostAnchorCall): Promise<GateCallOutcome> =>
        call.kind === "revoke" && call.epoch === 9
          ? { outcome: "unavailable", reason: "gate /revoke HTTP 502" }
          : { outcome: "ok" }
    );
    const out = await settleAnchoredIntents({
      store,
      callGate,
      maxAttempts: 10,
      now: 100_000,
      minAgeMs: 60_000,
      batchSize: 50,
    });
    expect(store.listAnchoredOlderThan).toHaveBeenCalledWith(40_000, 50, 100_000);
    expect(store.markSwept).toHaveBeenCalledWith(["a", "b"], 100_000);
    expect(out).toEqual({ scanned: 2, settled: 1, retried: 1, failed: 0 });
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
    expect(canTransition("anchoring", "anchored")).toBe(true); // receipt seen, a gate call still owed (P2)
    expect(canTransition("anchored", "settled")).toBe(true);
    expect(canTransition("anchored", "failed")).toBe(true);
    expect(canTransition("anchored", "admitted")).toBe(false);
    expect(canTransition("failed", "admitted")).toBe(true); // Retry
    expect(canTransition("failed", "settled")).toBe(true); // made on the blocking path instead (P2)
    expect(canTransition("settled", "admitted")).toBe(false);
    expect(canTransition("settled", "failed")).toBe(false);
    expect(canTransition("queued", "settled")).toBe(false);
    expect(canTransition("queued", "superseded")).toBe(true); // a later click undid it (P3)
    expect(canTransition("admitted", "superseded")).toBe(true);
    expect(canTransition("anchoring", "superseded")).toBe(false); // a send is out
    expect(canTransition("superseded", "admitted")).toBe(false);
  });
});
