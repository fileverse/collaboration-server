import { describe, expect, it, vi } from "vitest";
import { createEditActivityRecorder } from "../../services/edit-activity";

const HOUR = 3_600_000;
const at = (hours: number, minutes = 0) => () => hours * HOUR + minutes * 60_000;

const makeStore = (over: Record<string, unknown> = {}) => ({
  hasEarlierSessionRow: vi.fn().mockResolvedValue(true),
  advanceEditedHour: vi.fn().mockResolvedValue(true),
  getEditedHour: vi.fn().mockResolvedValue(null),
  ...over,
});

const input = { documentId: "doc-1", sessionDid: "room-1", seq: 5 };

describe("edit activity recorder", () => {
  it("skips a session's first row (a seed) and checks again on the next update", async () => {
    const store = makeStore({
      hasEarlierSessionRow: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
    });
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: at(10, 5) });
    await recorder.record({ ...input, seq: 1 });
    expect(store.advanceEditedHour).not.toHaveBeenCalled();
    await recorder.record({ ...input, seq: 2 });
    expect(store.hasEarlierSessionRow).toHaveBeenLastCalledWith("doc-1", "room-1", 2);
    expect(store.advanceEditedHour).toHaveBeenCalledWith("doc-1", 10 * HOUR);
  });

  it("skips a new session's first row, whatever the document seq", async () => {
    const store = makeStore({ hasEarlierSessionRow: vi.fn().mockResolvedValue(false) });
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: at(10) });
    await recorder.record({ documentId: "doc-1", sessionDid: "room-2", seq: 900 });
    expect(store.hasEarlierSessionRow).toHaveBeenCalledWith("doc-1", "room-2", 900);
    expect(store.advanceEditedHour).not.toHaveBeenCalled();
  });

  it("writes once per document per bucket", async () => {
    const store = makeStore();
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: at(10, 5) });
    await recorder.record(input);
    await recorder.record({ ...input, seq: 6 });
    expect(store.hasEarlierSessionRow).toHaveBeenCalledTimes(1);
    expect(store.advanceEditedHour).toHaveBeenCalledTimes(1);
  });

  it("writes again in the next bucket", async () => {
    const store = makeStore();
    let now = 10 * HOUR + 59 * 60_000;
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: () => now });
    await recorder.record(input);
    now = 11 * HOUR + 1;
    await recorder.record({ ...input, seq: 6 });
    expect(store.advanceEditedHour).toHaveBeenNthCalledWith(1, "doc-1", 10 * HOUR);
    expect(store.advanceEditedHour).toHaveBeenNthCalledWith(2, "doc-1", 11 * HOUR);
  });

  it("remembers a bucket another process already stored", async () => {
    const store = makeStore({
      advanceEditedHour: vi.fn().mockResolvedValue(false),
      getEditedHour: vi.fn().mockResolvedValue(10 * HOUR),
    });
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: at(10, 5) });
    await recorder.record(input);
    await recorder.record({ ...input, seq: 6 });
    expect(store.advanceEditedHour).toHaveBeenCalledTimes(1);
  });

  it("does not remember anything when the meta row is missing", async () => {
    const store = makeStore({
      advanceEditedHour: vi.fn().mockResolvedValue(false),
      getEditedHour: vi.fn().mockResolvedValue(undefined),
    });
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: at(10, 5) });
    await recorder.record(input);
    await recorder.record({ ...input, seq: 6 });
    expect(store.advanceEditedHour).toHaveBeenCalledTimes(2);
  });

  it("never rejects when the store fails", async () => {
    const store = makeStore({ hasEarlierSessionRow: vi.fn().mockRejectedValue(new Error("db down")) });
    const recorder = createEditActivityRecorder({ store: store as any, bucketMs: HOUR, now: at(10) });
    await expect(recorder.record(input)).resolves.toBeUndefined();
  });
});
