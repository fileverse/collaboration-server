import mongoose, { Schema, Document as MongooseDocument } from "mongoose";

interface IDocumentUpdate extends MongooseDocument {
  _id: string;
  documentId: string;
  data: string;
  updateType: string;
  committed: boolean;
  commitCid: string | null;
  createdAt: number;
  sessionDid: string;
  appType: "ddoc" | "dsheet";
  seq: number;
  publishedMarker: string | null;
  floorSeq: number | null;
  agentAddress?: string;
}

const DocumentUpdateSchema = new Schema<IDocumentUpdate>({
  _id: { type: String, required: true },
  documentId: { type: String, required: true, index: true },
  data: { type: String, required: true },
  updateType: { type: String, required: true },
  committed: { type: Boolean, default: false, index: true },
  commitCid: { type: String, default: null },
  createdAt: { type: Number, required: true, index: true },
  sessionDid: { type: String, required: true },
  // Which Fileverse app produced this update. Absent ⇒ "ddoc" (legacy).
  appType: { type: String, enum: ["ddoc", "dsheet"], default: "ddoc" },
  seq: { type: Number, required: true },
  publishedMarker: { type: String, default: null },
  // Snapshot rows only: the author's contiguous floor this snapshot is complete up to.
  floorSeq: { type: Number, default: null },
  // Set only on updates an agent's socket sent.
  agentAddress: { type: String },
});

// Unique only on seq-bearing rows: legacy rows predate seq, so excluding them lets
// this index build on a populated collection instead of colliding on (documentId, null).
DocumentUpdateSchema.index(
  { documentId: 1, seq: 1 },
  { unique: true, background: true, partialFilterExpression: { seq: { $exists: true } } }
);

DocumentUpdateSchema.index({ documentId: 1, committed: 1, createdAt: 1 }, { background: true });

DocumentUpdateSchema.index(
  { documentId: 1, createdAt: 1 },
  {
    partialFilterExpression: { committed: false },
    background: true,
  }
);

DocumentUpdateSchema.index({ documentId: 1, sessionDid: 1 }, { background: true });

// Snapshot-only partial index: getHydrationRange's newest-snapshot findOne must not
// scan the session's whole row set (measured: 47k docsExamined, 20-65s cold) — this
// serves it with one key. Covers only updateType:"snapshot" rows, so write cost ~0.
DocumentUpdateSchema.index(
  { documentId: 1, sessionDid: 1, seq: -1 },
  { background: true, partialFilterExpression: { updateType: "snapshot" } }
);

// Supports per-app lifecycle/analytics queries (e.g. "all dsheet updates").
DocumentUpdateSchema.index({ appType: 1, createdAt: 1 }, { background: true });

export const DocumentUpdateModel = mongoose.model<IDocumentUpdate>(
  "DocumentUpdate",
  DocumentUpdateSchema
);

export type { IDocumentUpdate };
