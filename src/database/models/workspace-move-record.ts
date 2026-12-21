import mongoose, { Schema, Document as MongooseDocument } from "mongoose";

// A Portal's move onto its Collaborator contract: who each creator identity is on the contract, and the file count before the move.
interface IWorkspaceMoveRecord extends MongooseDocument {
  _id: string; // portal address, lowercased
  members: Array<{ identityDid: string; member: string }>;
  fileCountAtMove: number;
  updatedAt: number;
}

const WorkspaceMoveRecordSchema = new Schema<IWorkspaceMoveRecord>({
  _id: { type: String, required: true },
  members: {
    type: [{ _id: false, identityDid: { type: String, required: true }, member: { type: String, required: true } }],
    default: undefined,
  },
  fileCountAtMove: { type: Number, required: true },
  updatedAt: { type: Number, required: true },
}, { versionKey: false });

export const WorkspaceMoveRecordModel = mongoose.model<IWorkspaceMoveRecord>(
  "WorkspaceMoveRecord",
  WorkspaceMoveRecordSchema
);
export type { IWorkspaceMoveRecord };
