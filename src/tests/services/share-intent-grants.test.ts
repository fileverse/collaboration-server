import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

const findOne = vi.fn();
const findOneAndUpdate = vi.fn();
const find = vi.fn();
const updateOne = vi.fn();

vi.mock("../../config/index", () => ({
  config: { shareIntents: { leaseMs: 300_000 } },
}));
vi.mock("../../database/models", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ShareIntentModel: {
    findOne: (...a: unknown[]) => findOne(...a),
    findOneAndUpdate: (...a: unknown[]) => findOneAndUpdate(...a),
    find: (...a: unknown[]) => find(...a),
    updateOne: (...a: unknown[]) => updateOne(...a),
  },
  CounterModel: {},
}));

import {
  ShareIntentStore,
  ShareIntentConflictError,
  type ShareIntentWorkerRow,
} from "../../services/share-intent-store";
import {
  createShareIntentGrantsHandler,
  createShareIntentPatchHandler,
} from "../../services/share-intent-routes";
import { runOnFail, settleFailedGrants } from "../../services/share-intent-receipts";
import { handleGrantJoin } from "../../services/share-intent-grants";
import type { GateCallOutcome } from "../../utils/gate";

const lean = (value: unknown) => ({ lean: () => Promise.resolve(value) });
const grant = {
  envelope: { accessBlob: "sealed-staged" },
  baseTag: "tag-base",
  grantedRoles: { h1: "view" as const },
  postedAt: 10,
};
const row = (over: Record<string, unknown> = {}) => ({
  _id: "i-1",
  documentId: "doc-1",
  seq: 1,
  kind: "add",
  delta: "sealed",
  baseGateHash: null,
  state: "admitted",
  userOpHash: null,
  error: null,
  grant: null,
  hadGrant: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
// An opaque link id: a grant on it reads like any other, since it carries the
// blob inline and nothing that names the on-chain file.
const OPAQUE_ID = "0xAbCdEfGhJkLmNpQrSt";
const unenrollCall = {
  kind: "unenroll" as const,
  docId: "doc-1",
  idHash: "h1",
  reinstateSeq: 1,
  ownerUcan: "owner-ucan",
  identityUcan: "identity-ucan",
};

describe("pending grants on the store", () => {
  const store = new ShareIntentStore();
  const events: unknown[] = [];
  beforeEach(() => {
    vi.clearAllMocks();
    events.length = 0;
    store.setGrantListener((e) => events.push(e));
  });

  it("stores a grant with its unenroll on an admitted row from the holder, marks hadGrant, and pushes it", async () => {
    findOneAndUpdate.mockReturnValue(lean(row({ grant, hadGrant: true })));
    const out = await store.patchIntent("doc-1", "i-1", {
      state: "admitted",
      holder: "tab-1",
      grant,
      onFail: { calls: [unenrollCall] },
    });
    const $set = findOneAndUpdate.mock.calls[0][1].$set;
    expect($set).toMatchObject({ grant, hadGrant: true, onFail: { calls: [unenrollCall] } });
    // The row's record names the base and the members, never the blob.
    expect(out?.grant).toEqual({
      intentId: "i-1",
      idHashes: ["h1"],
      baseTag: "tag-base",
      postedAt: 10,
    });
    expect(out?.grant).not.toHaveProperty("envelope");
    expect(out?.hadGrant).toBe(true);
    // The push is a bare ping: the recipient reads the blob back.
    expect(events).toEqual([{ type: "grant", documentId: "doc-1", intentId: "i-1" }]);
  });

  it("ignores a grant sent without a holder or off an admitted move", async () => {
    findOneAndUpdate.mockReturnValue(lean(row()));
    await store.patchIntent("doc-1", "i-1", { state: "admitted", grant });
    expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("grant");
    await store.patchIntent("doc-1", "i-1", {
      state: "anchoring",
      holder: "tab-1",
      grant,
      userOpHash: "0x1",
    });
    expect(findOneAndUpdate.mock.calls[1][1].$set).not.toHaveProperty("grant");
    expect(events).toEqual([]);
  });

  it("stores and pushes a grant on an opaque file like any other", async () => {
    findOneAndUpdate.mockReturnValue(lean(row({ documentId: OPAQUE_ID, grant, hadGrant: true })));
    await store.patchIntent(OPAQUE_ID, "i-1", {
      state: "admitted",
      holder: "tab-1",
      grant,
      onFail: { calls: [unenrollCall] },
    });
    const $set = findOneAndUpdate.mock.calls[0][1].$set;
    expect($set).toMatchObject({ grant, hadGrant: true, onFail: { calls: [unenrollCall] } });
    expect(events).toEqual([{ type: "grant", documentId: OPAQUE_ID, intentId: "i-1" }]);
  });

  it("drops the grant on every final state and announces the drop for a row that had one", async () => {
    for (const state of ["settled", "failed", "superseded"] as const) {
      findOneAndUpdate.mockReturnValueOnce(lean(row({ state, hadGrant: true })));
      await store.patchIntent("doc-1", "i-1", { state });
      expect(findOneAndUpdate.mock.calls.at(-1)![1].$set).toMatchObject({ grant: null });
    }
    expect(events).toEqual([
      { type: "grant-gone", documentId: "doc-1", intentId: "i-1" },
      { type: "grant-gone", documentId: "doc-1", intentId: "i-1" },
      { type: "grant-gone", documentId: "doc-1", intentId: "i-1" },
    ]);
  });

  it("keeps the owed unenroll on failed for the worker, clears it when the tab says it ran it, and on settled", async () => {
    findOneAndUpdate.mockReturnValue(lean(row({ state: "failed", hadGrant: true })));
    await store.patchIntent("doc-1", "i-1", { state: "failed", error: "anchor reverted" });
    expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("onFail");
    await store.patchIntent("doc-1", "i-1", {
      state: "failed",
      error: "anchor reverted",
      onFail: null,
    });
    expect(findOneAndUpdate.mock.calls[1][1].$set).toMatchObject({ onFail: null });
    findOneAndUpdate.mockReturnValue(lean(row({ state: "settled", hadGrant: true })));
    await store.patchIntent("doc-1", "i-1", { state: "settled" });
    expect(findOneAndUpdate.mock.calls[2][1].$set).toMatchObject({ onFail: null, grant: null });
  });

  it("never clears the owed drop on a re-admit, and records a new one from the holder", async () => {
    findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted", hadGrant: true })));
    // Retry, or the executor taking a row the sweep requeued: the drop stays
    // owed until the run's add re-admits the member and records a new pair.
    await store.patchIntent("doc-1", "i-1", { state: "admitted", holder: "tab-1" });
    expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("onFail");
    expect(findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({ postAnchor: null });
    // The run re-admitted the member at the gate: the new pair replaces the old.
    const fresh = { ...unenrollCall, reinstateSeq: 2 };
    await store.patchIntent("doc-1", "i-1", {
      state: "admitted",
      holder: "tab-1",
      onFail: { calls: [fresh] },
    });
    expect(findOneAndUpdate.mock.calls[1][1].$set).toMatchObject({ onFail: { calls: [fresh] } });
  });

  it("keeps the owed unenroll on the sweep's requeue (no holder): nothing re-admitted anyone", async () => {
    findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted", hadGrant: true })));
    await store.patchIntent("doc-1", "i-1", { state: "admitted", userOpHash: null, error: null });
    expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("onFail");
    expect(findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({ postAnchor: null });
  });

  it("refuses to supersede a row with a live grant, and says why", async () => {
    findOneAndUpdate.mockReturnValue(lean(null));
    findOne.mockReturnValue(lean(row({ state: "admitted", grant, hadGrant: true })));
    await expect(
      store.patchIntent("doc-1", "i-1", { state: "superseded", holder: "tab-2" })
    ).rejects.toThrow(/handed out a grant/);
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({
      hadGrant: { $ne: true },
      onFail: null,
    });
  });

  it("refuses to supersede a row that owes a drop with no grant yet (its run re-admitted the member, then died)", async () => {
    findOneAndUpdate.mockReturnValue(lean(null));
    findOne.mockReturnValue(
      lean(
        row({ state: "admitted", grant: null, hadGrant: false, onFail: { calls: [unenrollCall] } })
      )
    );
    await expect(
      store.patchIntent("doc-1", "i-1", { state: "superseded", holder: "tab-2" })
    ).rejects.toThrow(/owes the gate a drop/);
  });

  it("lists live grants newest first, one entry per staged blob, with the rows that vouch on it", async () => {
    find.mockReturnValue({
      sort: () => ({
        lean: () =>
          Promise.resolve([
            // a later batch's blob
            {
              _id: "i-3",
              seq: 3,
              grant: { ...grant, envelope: { accessBlob: "sealed-later" }, baseTag: "tag-2" },
            },
            // two add rows of one batch carry the same blob: served once
            { _id: "i-2", seq: 2, grant: { ...grant, grantedRoles: { h2: "comment" } } },
            { _id: "i-1", seq: 1, grant },
          ]),
      }),
    });
    const grants = await store.listGrants(OPAQUE_ID);
    expect(find.mock.calls[0][0]).toEqual({
      documentId: OPAQUE_ID,
      state: { $in: ["admitted", "anchoring", "anchored"] },
      grant: { $ne: null },
      "grant.postedAt": { $gt: expect.any(Number) },
    });
    expect(grants).toEqual([
      {
        baseTag: "tag-2",
        envelope: { accessBlob: "sealed-later" },
        rows: [{ intentId: "i-3", idHashes: ["h1"], baseTag: "tag-2", postedAt: 10 }],
      },
      {
        baseTag: "tag-base",
        envelope: { accessBlob: "sealed-staged" },
        rows: [
          { intentId: "i-2", idHashes: ["h2"], baseTag: "tag-base", postedAt: 10 },
          { intentId: "i-1", idHashes: ["h1"], baseTag: "tag-base", postedAt: 10 },
        ],
      },
    ]);
    // The recipient learns which idHashes a row vouches for, never the roles.
    expect(JSON.stringify(grants)).not.toContain("grantedRoles");
    expect(JSON.stringify(grants)).not.toContain("onFail");
  });
});

describe("PATCH with a grant", () => {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const res = { status } as unknown as Response;
  const patchIntent = vi.fn();
  const handler = createShareIntentPatchHandler({
    authService: { verifyOwnerOp: vi.fn(async () => true) },
    sessionManager: { getSession: vi.fn(async () => ({ ownerDid: "did:o" })) } as never,
    shareIntentStore: { createIntent: vi.fn(), patchIntent, listIntents: vi.fn() },
  });
  const req = (body: Record<string, unknown>) =>
    ({
      params: { documentId: "doc-1", intentId: "i-1" },
      body: { sessionDid: "s", ...body },
    }) as unknown as Request;

  beforeEach(() => {
    vi.clearAllMocks();
    patchIntent.mockResolvedValue(row({ grant, hadGrant: true }));
  });

  it("takes a well-formed grant with its unenroll on admitted and stamps postedAt", async () => {
    const { postedAt: _p, ...sent } = grant;
    await handler(
      req({ state: "admitted", holder: "tab-1", grant: sent, onFail: { calls: [unenrollCall] } }),
      res
    );
    expect(status).toHaveBeenCalledWith(200);
    const patch = patchIntent.mock.calls[0][2];
    expect(patch.grant).toMatchObject(sent);
    expect(typeof patch.grant.postedAt).toBe("number");
    expect(patch.onFail).toEqual({ calls: [unenrollCall] });
  });

  it("refuses a grant off admitted, a malformed grant, and an owed drop off admitted", async () => {
    const { postedAt: _p, ...sent } = grant;
    await handler(
      req({ state: "anchoring", holder: "tab-1", userOpHash: "0x1", grant: sent }),
      res
    );
    expect(status).toHaveBeenLastCalledWith(400);
    await handler(
      req({
        state: "admitted",
        holder: "tab-1",
        grant: { ...sent, grantedRoles: { h1: "owner" } },
      }),
      res
    );
    expect(status).toHaveBeenLastCalledWith(400);
    await handler(
      req({
        state: "anchoring",
        holder: "tab-1",
        userOpHash: "0x1",
        onFail: { calls: [unenrollCall] },
      }),
      res
    );
    expect(status).toHaveBeenLastCalledWith(400);
    expect(patchIntent).not.toHaveBeenCalled();
  });

  it("refuses an envelope that is not the ciphertext alone (the owner's sealed envelope would name the gate file)", async () => {
    const { postedAt: _p, ...sent } = grant;
    for (const envelope of [
      { accessBlob: "sealed", ownerPermissionSet: "owner-sealed" },
      { accessBlob: "" },
      { accessBlob: "x".repeat(1_048_577) },
      "sealed",
      {},
    ]) {
      await handler(req({ state: "admitted", holder: "tab-1", grant: { ...sent, envelope } }), res);
      expect(status).toHaveBeenLastCalledWith(400);
    }
    await handler(
      req({ state: "admitted", holder: "tab-1", grant: { ...sent, baseTag: "" } }),
      res
    );
    expect(status).toHaveBeenLastCalledWith(400);
    expect(patchIntent).not.toHaveBeenCalled();
  });

  it("takes the owed drop on its own from the holder (recorded right after the re-admit), and refuses null with admitted", async () => {
    await handler(
      req({ state: "admitted", holder: "tab-1", onFail: { calls: [unenrollCall] } }),
      res
    );
    expect(status).toHaveBeenCalledWith(200);
    expect(patchIntent.mock.calls[0][2]).toMatchObject({
      state: "admitted",
      onFail: { calls: [unenrollCall] },
    });
    patchIntent.mockClear();
    await handler(req({ state: "admitted", holder: "tab-1", onFail: null }), res);
    expect(status).toHaveBeenLastCalledWith(400);
    expect(patchIntent).not.toHaveBeenCalled();
  });

  it("takes an owed drop for more members than a cut's post-anchor cap (an add of five people)", async () => {
    const calls = [1, 2, 3, 4, 5].map((n) => ({ ...unenrollCall, idHash: `h${n}` }));
    await handler(req({ state: "admitted", holder: "tab-1", onFail: { calls } }), res);
    expect(status).toHaveBeenLastCalledWith(200);
    expect(patchIntent.mock.calls[0][2]).toMatchObject({ onFail: { calls } });
  });

  it("refuses an unenroll call without the reinstate sequence the pair was signed for", async () => {
    const { reinstateSeq: _s, ...unsigned } = unenrollCall;
    const { postedAt: _p, ...posted } = grant;
    await handler(
      req({ state: "admitted", holder: "tab-1", grant: posted, onFail: { calls: [unsigned] } }),
      res
    );
    expect(status).toHaveBeenLastCalledWith(400);
    expect(patchIntent).not.toHaveBeenCalled();
  });

  it("takes onFail: null with failed (the tab ran the unenroll itself)", async () => {
    await handler(req({ state: "failed", error: "reverted", onFail: null }), res);
    expect(status).toHaveBeenCalledWith(200);
    expect(patchIntent.mock.calls[0][2]).toMatchObject({ state: "failed", onFail: null });
  });
});

describe("GET /documents/:id/grants", () => {
  it("serves the live grants without a session, and 404 for a tombstoned doc", async () => {
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const res = { status } as unknown as Response;
    const listGrants = vi.fn(async () => [
      {
        baseTag: "tag-base",
        envelope: { accessBlob: "sealed" },
        rows: [{ intentId: "i-1", idHashes: ["h1"], baseTag: "tag-base", postedAt: 1 }],
      },
    ]);
    const isTombstoned = vi.fn(async (id: string) => id === "gone");
    const handler = createShareIntentGrantsHandler({
      shareIntentStore: { listGrants },
      mongodbStore: { isTombstoned },
    });
    await handler({ params: { documentId: "doc-1" } } as unknown as Request, res);
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ ok: true, grants: await listGrants() });
    await handler({ params: { documentId: "gone" } } as unknown as Request, res);
    expect(status).toHaveBeenLastCalledWith(404);
  });
});

describe("the worker's failed-grant pass", () => {
  const failedRow = (over: Partial<ShareIntentWorkerRow> = {}): ShareIntentWorkerRow => ({
    id: "i-1",
    documentId: "doc-1",
    seq: 1,
    kind: "add",
    delta: "sealed",
    baseGateHash: null,
    state: "failed",
    userOpHash: null,
    error: "reverted",
    grant: null,
    hadGrant: true,
    owesDrop: true,
    createdAt: 1,
    updatedAt: 1,
    postAnchor: null,
    postAnchorAttempts: 0,
    onFail: { calls: [unenrollCall] },
    ...over,
  });
  const store = () => ({
    readOwedUnenroll: vi.fn(
      async (): Promise<{ calls: (typeof unenrollCall)[] } | null> => ({
        calls: [unenrollCall],
      })
    ),
    clearOnFail: vi.fn(async () => undefined),
    recordPostAnchorAttempt: vi.fn(async () => 1),
    listFailedOwingOlderThan: vi.fn(async () => [failedRow()]),
    markSwept: vi.fn(async () => undefined),
  });

  it("runs the unenroll and clears the row", async () => {
    const s = store();
    const callGate = vi.fn(async (): Promise<GateCallOutcome> => ({ outcome: "ok" }));
    expect(await runOnFail(failedRow(), { store: s, callGate, maxAttempts: 3 })).toBe("cleared");
    expect(callGate).toHaveBeenCalledWith(unenrollCall);
    expect(s.clearOnFail).toHaveBeenCalledWith("doc-1", "i-1", { calls: [unenrollCall] });
  });

  it("runs the pair the row owes now, not the one the pass listed, and clears only that", async () => {
    const s = store();
    // The pass listed pair A; a Retry since then recorded pair B (a newer lift).
    const pairB = { ...unenrollCall, reinstateSeq: 2 };
    s.readOwedUnenroll.mockResolvedValue({ calls: [pairB] });
    const callGate = vi.fn(async (): Promise<GateCallOutcome> => ({ outcome: "ok" }));
    expect(await runOnFail(failedRow(), { store: s, callGate, maxAttempts: 3 })).toBe("cleared");
    expect(callGate).toHaveBeenCalledTimes(1);
    expect(callGate).toHaveBeenCalledWith(pairB);
    expect(s.clearOnFail).toHaveBeenCalledWith("doc-1", "i-1", { calls: [pairB] });
  });

  it("waits out a gate outage with the attempt counted against the failed row, then gives up loudly", async () => {
    const s = store();
    const callGate = vi.fn(
      async (): Promise<GateCallOutcome> => ({ outcome: "unavailable", reason: "502" })
    );
    expect(await runOnFail(failedRow(), { store: s, callGate, maxAttempts: 3 })).toBe("retry");
    expect(s.recordPostAnchorAttempt).toHaveBeenCalledWith(
      "doc-1",
      "i-1",
      "502",
      undefined,
      "failed"
    );
    expect(s.clearOnFail).not.toHaveBeenCalled();
    s.recordPostAnchorAttempt.mockResolvedValue(3);
    const onGivenUp = vi.fn();
    expect(await runOnFail(failedRow(), { store: s, callGate, maxAttempts: 3, onGivenUp })).toBe(
      "given-up"
    );
    expect(onGivenUp).toHaveBeenCalled();
    expect(s.clearOnFail).toHaveBeenCalledWith("doc-1", "i-1", { calls: [unenrollCall] });
  });

  it("makes no call once a Retry re-admitted the member before its turn in the pass", async () => {
    const s = store();
    s.readOwedUnenroll.mockResolvedValue(null);
    const callGate = vi.fn(async (): Promise<GateCallOutcome> => ({ outcome: "ok" }));
    expect(await runOnFail(failedRow(), { store: s, callGate, maxAttempts: 3 })).toBe("gone");
    expect(callGate).not.toHaveBeenCalled();
    expect(s.clearOnFail).not.toHaveBeenCalled();
  });

  it("gives up on a rejection rather than retrying a call the gate will never take", async () => {
    const s = store();
    const callGate = vi.fn(
      async (): Promise<GateCallOutcome> => ({ outcome: "rejected", reason: "403" })
    );
    expect(await runOnFail(failedRow(), { store: s, callGate, maxAttempts: 3 })).toBe("given-up");
    expect(s.recordPostAnchorAttempt).not.toHaveBeenCalled();
    expect(s.clearOnFail).toHaveBeenCalled();
  });

  it("sweeps failed rows older than the minimum age and reports the counts", async () => {
    const s = store();
    const callGate = vi.fn(async (): Promise<GateCallOutcome> => ({ outcome: "ok" }));
    const out = await settleFailedGrants({
      store: s,
      callGate,
      maxAttempts: 3,
      now: 100_000,
      minAgeMs: 60_000,
      batchSize: 25,
    });
    expect(s.listFailedOwingOlderThan).toHaveBeenCalledWith(40_000, 25, 100_000);
    expect(s.markSwept).toHaveBeenCalledWith(["i-1"], 100_000);
    expect(out).toEqual({ scanned: 1, cleared: 1, retried: 0, givenUp: 0 });
  });
});

describe("the /grants room join", () => {
  it("joins a well-formed doc id and refuses the rest", () => {
    const join = vi.fn();
    const socket = { rooms: new Set(["sock-1"]), join };
    expect(handleGrantJoin(socket, "doc-1")).toBe(true);
    expect(join).toHaveBeenCalledWith("doc-1");
    expect(handleGrantJoin(socket, "")).toBe(false);
    expect(handleGrantJoin(socket, 42)).toBe(false);
    expect(handleGrantJoin(socket, "x".repeat(129))).toBe(false);
    const full = { rooms: new Set(Array.from({ length: 9 }, (_, i) => `r${i}`)), join: vi.fn() };
    expect(handleGrantJoin(full, "doc-2")).toBe(false);
  });
});
