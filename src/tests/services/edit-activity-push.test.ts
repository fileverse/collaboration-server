import { describe, expect, it, vi } from "vitest";
import { pushEditActivity } from "../../services/edit-activity-push";

const pending = [
  { documentId: "d1", portalAddress: "0xp", appFileId: "d1", editedHour: 3_600_000 },
  { documentId: "0xRoom", portalAddress: "0xq", appFileId: "doc-2", editedHour: 7_200_000 },
];

const makeStore = (rows: unknown[]) => ({
  listPendingEditActivity: vi.fn().mockResolvedValue(rows),
  settleEditActivity: vi.fn().mockResolvedValue(undefined),
});

describe("pushEditActivity", () => {
  it("does nothing when nothing is pending", async () => {
    const store = makeStore([]);
    const post = vi.fn();
    const out = await pushEditActivity({ store: store as any, post, batchSize: 200, maxMisses: 60 });
    expect(post).not.toHaveBeenCalled();
    expect(out).toEqual({ sent: 0, applied: 0, notFound: 0, invalid: 0 });
  });

  it("sends portal, app file id and bucket only, then settles each item with its own answer", async () => {
    const store = makeStore(pending);
    const post = vi.fn().mockResolvedValue(["applied", "notFound"]);
    const out = await pushEditActivity({ store: store as any, post, batchSize: 200, maxMisses: 60 });
    expect(store.listPendingEditActivity).toHaveBeenCalledWith(200);
    expect(post).toHaveBeenCalledWith([
      { portalAddress: "0xp", appFileId: "d1", editedAt: 3_600_000 },
      { portalAddress: "0xq", appFileId: "doc-2", editedAt: 7_200_000 },
    ]);
    expect(store.settleEditActivity).toHaveBeenCalledWith(
      [
        { documentId: "d1", editedHour: 3_600_000, status: "applied" },
        { documentId: "0xRoom", editedHour: 7_200_000, status: "notFound" },
      ],
      60
    );
    expect(out).toEqual({ sent: 2, applied: 1, notFound: 1, invalid: 0 });
  });

  it("settles nothing when the post fails", async () => {
    const store = makeStore(pending);
    const post = vi.fn().mockRejectedValue(new Error("indexer 503"));
    await expect(
      pushEditActivity({ store: store as any, post, batchSize: 200, maxMisses: 60 })
    ).rejects.toThrow("503");
    expect(store.settleEditActivity).not.toHaveBeenCalled();
  });
});
