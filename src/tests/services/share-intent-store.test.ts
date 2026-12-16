import { describe, it, expect, vi, beforeEach } from "vitest";

const findById = vi.fn();
const findOne = vi.fn();
const findOneAndUpdate = vi.fn();
const updateMany = vi.fn();
const updateOne = vi.fn();
const find = vi.fn();
const counterFindOneAndUpdate = vi.fn();
const save = vi.fn();

vi.mock("../../config/index", () => ({
  config: { shareIntents: { settledTtlSeconds: 1, leaseMs: 300_000 } },
}));

vi.mock("../../database/models", () => ({
  ShareIntentModel: Object.assign(
    vi.fn().mockImplementation((doc) => ({ ...doc, save })),
    {
      findById: (...a: unknown[]) => findById(...a),
      findOne: (...a: unknown[]) => findOne(...a),
      findOneAndUpdate: (...a: unknown[]) => findOneAndUpdate(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
      updateOne: (...a: unknown[]) => updateOne(...a),
      find: (...a: unknown[]) => find(...a),
    }
  ),
  CounterModel: { findOneAndUpdate: (...a: unknown[]) => counterFindOneAndUpdate(...a) },
}));

import {
  ShareIntentStore,
  ShareIntentConflictError,
  ShareIntentLeaseError,
} from "../../services/share-intent-store";

const lean = (value: unknown) => ({ lean: () => Promise.resolve(value) });
const row = (over: Record<string, unknown> = {}) => ({
  _id: "i-1",
  documentId: "doc-1",
  seq: 1,
  kind: "add",
  delta: "sealed",
  baseGateHash: null,
  state: "anchoring",
  userOpHash: "0xop",
  error: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

describe("ShareIntentStore", () => {
  const store = new ShareIntentStore();
  beforeEach(() => {
    vi.clearAllMocks();
    save.mockResolvedValue(undefined);
  });

  describe("patchIntent", () => {
    it("moves the state in one atomic update whose filter carries the allowed source states", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "settled" })));
      const out = await store.patchIntent("doc-1", "i-1", { state: "settled" });
      expect(out?.state).toBe("settled");
      const [filter, update] = findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({
        _id: "i-1",
        documentId: "doc-1",
        state: { $in: ["admitted", "anchoring", "anchored", "settled", "failed"] },
      });
      expect(update.$set.state).toBe("settled");
      expect(typeof update.$set.updatedAt).toBe("number");
      expect(update.$set.settledAt).toBeInstanceOf(Date); // starts the retention clock
    });

    it("conditions the write on the hash the caller read, and answers null (not a conflict) when the row moved on", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "settled" })));
      await store.patchIntent("doc-1", "i-1", { state: "settled" }, { expectUserOpHash: "0xop" });
      expect(findOneAndUpdate.mock.calls[0][0]).toEqual({
        _id: "i-1",
        documentId: "doc-1",
        state: { $in: ["admitted", "anchoring", "anchored", "settled", "failed"] },
        userOpHash: "0xop",
      });

      findOneAndUpdate.mockReturnValue(lean(null));
      findOne.mockReturnValueOnce(lean(row({ state: "anchoring", userOpHash: "0xresent" })));
      expect(
        await store.patchIntent("doc-1", "i-1", { state: "settled" }, { expectUserOpHash: "0xop" })
      ).toBeNull();
    });

    it("refuses a move the table forbids with a conflict, and reports a missing intent as null", async () => {
      findOneAndUpdate.mockReturnValue(lean(null));
      findOne.mockReturnValueOnce(lean(row({ state: "settled" })));
      await expect(store.patchIntent("doc-1", "i-1", { state: "failed" })).rejects.toBeInstanceOf(
        ShareIntentConflictError
      );
      findOne.mockReturnValueOnce(lean(null));
      expect(await store.patchIntent("doc-1", "nope", { state: "failed" })).toBeNull();
    });

    it("clears the last error, the staged post-anchor calls and the backoff on Retry, and carries the hash on anchoring", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted" })));
      await store.patchIntent("doc-1", "i-1", { state: "admitted" });
      // nextAttemptAt too: a row that failed after a backed-off attempt and is
      // retried inside the hour must not be skipped by the gate pass once it
      // is anchored again.
      expect(findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({
        error: null,
        postAnchor: null,
        postAnchorAttempts: 0,
        nextAttemptAt: null,
      });
      findOneAndUpdate.mockReturnValue(lean(row({ state: "anchoring", userOpHash: "0xnew" })));
      await store.patchIntent("doc-1", "i-1", { state: "anchoring", userOpHash: "0xnew" });
      expect(findOneAndUpdate.mock.calls[1][1].$set.userOpHash).toBe("0xnew");
    });

    it("leases an admitted row to its holder: the filter lets a free, expired or own lease through, the write stamps the holder and expiry", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted" })));
      const before = Date.now();
      await store.patchIntent("doc-1", "i-1", { state: "admitted", holder: "tab-1" });
      const [filter, update] = findOneAndUpdate.mock.calls[0];
      expect(filter.$or).toEqual([
        { leaseUntil: null },
        { leaseUntil: { $lt: expect.any(Number) } },
        { leaseHolder: "tab-1" },
      ]);
      expect(update.$set.leaseHolder).toBe("tab-1");
      expect(update.$set.leaseUntil).toBeGreaterThanOrEqual(before + 1);
    });

    it("refuses another device's admit while the lease runs, as a lease conflict, and lets it through once the lease has run out", async () => {
      findOneAndUpdate.mockReturnValue(lean(null));
      findOne.mockReturnValueOnce(
        lean(row({ state: "admitted", leaseHolder: "tab-1", leaseUntil: Date.now() + 60_000 }))
      );
      await expect(
        store.patchIntent("doc-1", "i-1", { state: "admitted", holder: "tab-2" })
      ).rejects.toBeInstanceOf(ShareIntentLeaseError);
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted", leaseHolder: "tab-2" })));
      const taken = await store.patchIntent("doc-1", "i-1", { state: "admitted", holder: "tab-2" });
      expect(taken?.state).toBe("admitted");
    });

    it("refuses to close a row as superseded while another device's lease on it runs", async () => {
      findOneAndUpdate.mockReturnValue(lean(null));
      findOne.mockReturnValueOnce(
        lean(row({ state: "admitted", leaseHolder: "tab-1", leaseUntil: Date.now() + 60_000 }))
      );
      await expect(
        store.patchIntent("doc-1", "i-1", { state: "superseded", holder: "tab-2" })
      ).rejects.toBeInstanceOf(ShareIntentLeaseError);
      expect(findOneAndUpdate.mock.calls[0][0].$or).toEqual([
        { leaseUntil: null },
        { leaseUntil: { $lt: expect.any(Number) } },
        { leaseHolder: "tab-2" },
      ]);
    });

    it("clears the lease on the sweep's requeue (no holder) and on every final state", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted" })));
      await store.patchIntent("doc-1", "i-1", { state: "admitted", userOpHash: null, error: null });
      expect(findOneAndUpdate.mock.calls[0][0].$or).toBeUndefined();
      expect(findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({
        leaseHolder: null,
        leaseUntil: null,
      });
      for (const state of ["settled", "failed", "superseded"] as const) {
        findOneAndUpdate.mockReturnValueOnce(lean(row({ state })));
        await store.patchIntent("doc-1", "i-1", { state });
        expect(findOneAndUpdate.mock.calls.at(-1)![1].$set).toMatchObject({
          leaseHolder: null,
          leaseUntil: null,
        });
      }
    });

    it("stores a rewritten delta on an admitted row without clearing the calls staged on it", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted", delta: "resealed" })));
      await store.patchIntent("doc-1", "i-1", {
        state: "admitted",
        holder: "tab-1",
        delta: "resealed",
      });
      const $set = findOneAndUpdate.mock.calls[0][1].$set;
      expect($set.delta).toBe("resealed");
      expect($set).not.toHaveProperty("postAnchor");
      findOneAndUpdate.mockReturnValue(lean(row({ state: "settled" })));
      await store.patchIntent("doc-1", "i-1", { state: "settled", delta: "resealed" });
      expect(findOneAndUpdate.mock.calls[1][1].$set).not.toHaveProperty("delta");
    });

    it("drops the staged post-anchor calls on every final state, so the tokens never outlive the row", async () => {
      for (const state of ["settled", "failed", "superseded"] as const) {
        findOneAndUpdate.mockReturnValueOnce(lean(row({ state })));
        await store.patchIntent("doc-1", "i-1", { state });
        expect(findOneAndUpdate.mock.calls.at(-1)![1].$set).toMatchObject({ postAnchor: null });
      }
    });

    it("stages the post-anchor calls the device sends before its anchor", async () => {
      const postAnchor = {
        calls: [
          {
            kind: "revoke" as const,
            docId: "d",
            idHash: "h",
            epoch: 2,
            addToDenylist: true,
            ownerUcan: "o",
            identityUcan: "i",
          },
        ],
      };
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted", postAnchor })));
      await store.patchIntent("doc-1", "i-1", { state: "admitted", postAnchor });
      expect(findOneAndUpdate.mock.calls[0][1].$set.postAnchor).toEqual(postAnchor);
    });
  });

  it("lists anchored rows with calls owed for the gate pass, least recently swept first", async () => {
    const chain = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi
        .fn()
        .mockResolvedValue([
          row({ state: "anchored", postAnchor: { calls: [] }, postAnchorAttempts: 2 }),
        ]),
    };
    find.mockReturnValue(chain);
    const out = await store.listAnchoredOlderThan(40, 10, 100);
    expect(find).toHaveBeenCalledWith(
      {
        state: "anchored",
        postAnchor: { $ne: null },
        updatedAt: { $lt: 40 },
        $or: [{ sweptAt: null }, { sweptAt: { $lt: 40 } }],
        // a row inside its backoff is left out by the query, so it never takes the page
        $and: [{ $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: 100 } }] }],
      },
      // the worker never needs the staged blob
      { "grant.envelope": 0 }
    );
    expect(chain.sort).toHaveBeenCalledWith({ sweptAt: 1, updatedAt: 1 });
    expect(out[0]).toMatchObject({ id: "i-1", postAnchorAttempts: 2, postAnchor: { calls: [] } });
  });

  it("counts a failed post-anchor attempt only while the row is still anchored", async () => {
    findOneAndUpdate.mockReturnValueOnce(lean(row({ state: "anchored", postAnchorAttempts: 3 })));
    expect(await store.recordPostAnchorAttempt("doc-1", "i-1", "gate down")).toBe(3);
    const [filter, update] = findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: "i-1", documentId: "doc-1", state: "anchored" });
    expect(update.$inc).toEqual({ postAnchorAttempts: 1 });
    expect(update.$set.error).toBe("gate down");
    findOneAndUpdate.mockReturnValueOnce(lean(null));
    expect(await store.recordPostAnchorAttempt("doc-1", "i-1", "gate down")).toBeNull();
  });

  it("schedules the next attempt from the backoff for the attempts made so far", async () => {
    findOneAndUpdate.mockReturnValueOnce(lean(row({ state: "anchored", postAnchorAttempts: 3 })));
    updateOne.mockResolvedValue({ matchedCount: 1 });
    const before = Date.now();
    expect(await store.recordPostAnchorAttempt("doc-1", "i-1", "gate down", (n) => n * 1000)).toBe(
      3
    );
    const [filter, update] = updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: "i-1", documentId: "doc-1", state: "anchored" });
    expect(update.$set.nextAttemptAt).toBeGreaterThanOrEqual(before + 3000);
  });

  describe("createIntent", () => {
    it("assigns the next per-document seq and stores the row as queued", async () => {
      findById.mockReturnValue(lean(null));
      counterFindOneAndUpdate.mockResolvedValue({ seq: 7 });
      const out = await store.createIntent({
        id: "i-1",
        documentId: "doc-1",
        kind: "add",
        delta: "sealed",
        baseGateHash: null,
        state: "queued",
      });
      expect(counterFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: "doc-1::share-intent" },
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
      );
      expect(out.created).toBe(true);
      expect(out.intent.seq).toBe(7);
      expect(save).toHaveBeenCalled();
    });

    it("serves the winner of an insert race on the same document, and conflicts across documents", async () => {
      findById
        .mockReturnValueOnce(lean(null))
        .mockReturnValueOnce(lean(row({ documentId: "doc-1" })));
      counterFindOneAndUpdate.mockResolvedValue({ seq: 2 });
      save.mockRejectedValueOnce({ code: 11000 });
      const out = await store.createIntent({
        id: "i-1",
        documentId: "doc-1",
        kind: "add",
        delta: "sealed",
        baseGateHash: null,
        state: "queued",
      });
      expect(out.created).toBe(false);

      findById
        .mockReturnValueOnce(lean(null))
        .mockReturnValueOnce(lean(row({ documentId: "doc-other" })));
      save.mockRejectedValueOnce({ code: 11000 });
      await expect(
        store.createIntent({
          id: "i-1",
          documentId: "doc-1",
          kind: "add",
          delta: "sealed",
          baseGateHash: null,
          state: "queued",
        })
      ).rejects.toBeInstanceOf(ShareIntentConflictError);
    });
  });

  it("lists open and failed intents by default and settled ones only on request", async () => {
    const chain = {
      sort: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([row({ state: "queued" })]),
    };
    find.mockReturnValue(chain);
    const out = await store.listIntents("doc-1");
    expect(find).toHaveBeenCalledWith(
      {
        documentId: "doc-1",
        state: { $nin: ["settled", "superseded"] },
      },
      // the owner's list never carries the staged blob
      { "grant.envelope": 0 }
    );
    expect(chain.sort).toHaveBeenCalledWith({ seq: 1 });
    expect(out[0].id).toBe("i-1");

    await store.listIntents("doc-1", { includeSettled: true });
    expect(find).toHaveBeenLastCalledWith({ documentId: "doc-1" }, { "grant.envelope": 0 });
  });

  it("markSwept stamps the given intents and skips an empty list", async () => {
    updateMany.mockResolvedValue({});
    await store.markSwept(["a", "b"], 42);
    expect(updateMany).toHaveBeenCalledWith(
      { _id: { $in: ["a", "b"] } },
      { $set: { sweptAt: 42 } }
    );
    await store.markSwept([], 42);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});
