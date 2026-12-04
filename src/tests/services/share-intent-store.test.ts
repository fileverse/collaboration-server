import { describe, it, expect, vi, beforeEach } from "vitest";

const findById = vi.fn();
const findOne = vi.fn();
const findOneAndUpdate = vi.fn();
const updateMany = vi.fn();
const find = vi.fn();
const counterFindOneAndUpdate = vi.fn();
const save = vi.fn();

vi.mock("../../config/index", () => ({
  config: { shareIntents: { settledTtlSeconds: 1 } },
}));

vi.mock("../../database/models", () => ({
  ShareIntentModel: Object.assign(
    vi.fn().mockImplementation((doc) => ({ ...doc, save })),
    {
      findById: (...a: unknown[]) => findById(...a),
      findOne: (...a: unknown[]) => findOne(...a),
      findOneAndUpdate: (...a: unknown[]) => findOneAndUpdate(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
      find: (...a: unknown[]) => find(...a),
    }
  ),
  CounterModel: { findOneAndUpdate: (...a: unknown[]) => counterFindOneAndUpdate(...a) },
}));

import { ShareIntentStore, ShareIntentConflictError } from "../../services/share-intent-store";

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
      expect(filter).toEqual({ _id: "i-1", documentId: "doc-1", state: { $in: ["admitted", "anchoring", "settled"] } });
      expect(update.$set.state).toBe("settled");
      expect(typeof update.$set.updatedAt).toBe("number");
      expect(update.$set.settledAt).toBeInstanceOf(Date); // starts the retention clock
    });

    it("conditions the write on the hash the caller read, and answers null (not a conflict) when the row moved on", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "settled" })));
      await store.patchIntent("doc-1", "i-1", { state: "settled" }, { expectUserOpHash: "0xop" });
      expect(findOneAndUpdate.mock.calls[0][0]).toEqual({
        _id: "i-1", documentId: "doc-1", state: { $in: ["admitted", "anchoring", "settled"] }, userOpHash: "0xop",
      });

      findOneAndUpdate.mockReturnValue(lean(null));
      findOne.mockReturnValueOnce(lean(row({ state: "anchoring", userOpHash: "0xresent" })));
      expect(await store.patchIntent("doc-1", "i-1", { state: "settled" }, { expectUserOpHash: "0xop" })).toBeNull();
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

    it("clears the last error on Retry and carries the hash on anchoring", async () => {
      findOneAndUpdate.mockReturnValue(lean(row({ state: "admitted" })));
      await store.patchIntent("doc-1", "i-1", { state: "admitted" });
      expect(findOneAndUpdate.mock.calls[0][1].$set.error).toBeNull();
      findOneAndUpdate.mockReturnValue(lean(row({ state: "anchoring", userOpHash: "0xnew" })));
      await store.patchIntent("doc-1", "i-1", { state: "anchoring", userOpHash: "0xnew" });
      expect(findOneAndUpdate.mock.calls[1][1].$set.userOpHash).toBe("0xnew");
    });
  });

  describe("createIntent", () => {
    it("assigns the next per-document seq and stores the row as queued", async () => {
      findById.mockReturnValue(lean(null));
      counterFindOneAndUpdate.mockResolvedValue({ seq: 7 });
      const out = await store.createIntent({
        id: "i-1", documentId: "doc-1", kind: "add", delta: "sealed", baseGateHash: null, state: "queued",
      });
      expect(counterFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: "doc-1::share-intent" }, { $inc: { seq: 1 } }, { new: true, upsert: true }
      );
      expect(out.created).toBe(true);
      expect(out.intent.seq).toBe(7);
      expect(save).toHaveBeenCalled();
    });

    it("serves the winner of an insert race on the same document, and conflicts across documents", async () => {
      findById.mockReturnValueOnce(lean(null)).mockReturnValueOnce(lean(row({ documentId: "doc-1" })));
      counterFindOneAndUpdate.mockResolvedValue({ seq: 2 });
      save.mockRejectedValueOnce({ code: 11000 });
      const out = await store.createIntent({
        id: "i-1", documentId: "doc-1", kind: "add", delta: "sealed", baseGateHash: null, state: "queued",
      });
      expect(out.created).toBe(false);

      findById.mockReturnValueOnce(lean(null)).mockReturnValueOnce(lean(row({ documentId: "doc-other" })));
      save.mockRejectedValueOnce({ code: 11000 });
      await expect(
        store.createIntent({
          id: "i-1", documentId: "doc-1", kind: "add", delta: "sealed", baseGateHash: null, state: "queued",
        })
      ).rejects.toBeInstanceOf(ShareIntentConflictError);
    });
  });

  it("lists open and failed intents by default and settled ones only on request", async () => {
    const chain = { sort: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue([row({ state: "queued" })]) };
    find.mockReturnValue(chain);
    const out = await store.listIntents("doc-1");
    expect(find).toHaveBeenCalledWith({ documentId: "doc-1", state: { $ne: "settled" } });
    expect(chain.sort).toHaveBeenCalledWith({ seq: 1 });
    expect(out[0].id).toBe("i-1");

    await store.listIntents("doc-1", { includeSettled: true });
    expect(find).toHaveBeenLastCalledWith({ documentId: "doc-1" });
  });

  it("markSwept stamps the given intents and skips an empty list", async () => {
    updateMany.mockResolvedValue({});
    await store.markSwept(["a", "b"], 42);
    expect(updateMany).toHaveBeenCalledWith({ _id: { $in: ["a", "b"] } }, { $set: { sweptAt: 42 } });
    await store.markSwept([], 42);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});
