import { beforeEach, describe, expect, it, vi } from "vitest";
import { MongoDBStore } from "../../services/mongodb-store";

vi.mock("../../database/models", () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const DocumentUpdateModel: any = vi.fn().mockImplementation((doc) => ({ ...doc, save }));
  DocumentUpdateModel.exists = vi.fn();
  return {
    DocumentUpdateModel,
    DocumentCommitModel: {},
    CounterModel: { findOneAndUpdate: vi.fn() },
    SessionModel: { findOne: vi.fn() },
    DocumentMetaModel: {
      updateOne: vi.fn(),
      findById: vi.fn(),
      find: vi.fn(),
      bulkWrite: vi.fn().mockResolvedValue(undefined),
    },
    DocumentMirrorModel: {},
    DocumentEditEpochModel: {},
    DocumentWireFormatModel: {},
    WorkspaceMoveRecordModel: {},
  };
});

const models = async () => (await import("../../database/models")) as any;

describe("edit activity store: seed check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("looks for an earlier row in the same session only", async () => {
    const { DocumentUpdateModel } = await models();
    DocumentUpdateModel.exists.mockResolvedValue(null);
    const store = new MongoDBStore();
    expect(await store.hasEarlierSessionRow("doc-1", "room-2", 900)).toBe(false);
    expect(DocumentUpdateModel.exists).toHaveBeenCalledWith({
      documentId: "doc-1",
      sessionDid: "room-2",
      seq: { $lt: 900 },
    });
    DocumentUpdateModel.exists.mockResolvedValue({ _id: "u" });
    expect(await store.hasEarlierSessionRow("doc-1", "room-2", 901)).toBe(true);
  });
});

describe("edit activity store: settling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("settles only the bucket that was sent, and gives up after maxMisses not-found answers", async () => {
    const { DocumentMetaModel } = await models();
    const store = new MongoDBStore();
    await store.settleEditActivity(
      [
        { documentId: "a", editedHour: 1, status: "applied" },
        { documentId: "b", editedHour: 2, status: "invalid" },
        { documentId: "c", editedHour: 3, status: "notFound" },
      ],
      60
    );
    expect(DocumentMetaModel.bulkWrite).toHaveBeenCalledWith([
      { updateOne: { filter: { _id: "a", editedHour: 1 }, update: { $set: { editPushPending: false, editPushMisses: 0 } } } },
      { updateOne: { filter: { _id: "b", editedHour: 2 }, update: { $set: { editPushPending: false, editPushMisses: 0 } } } },
      { updateOne: { filter: { _id: "c", editedHour: 3 }, update: { $inc: { editPushMisses: 1 } } } },
      {
        updateOne: {
          filter: { _id: "c", editedHour: 3, editPushMisses: { $gte: 60 } },
          update: { $set: { editPushPending: false } },
        },
      },
    ]);
  });
});
