import type { MongoDBStore } from "./mongodb-store";
import type { EditActivityItem, EditActivityStatus } from "../types/index";

export const pushEditActivity = async (deps: {
  store: Pick<MongoDBStore, "listPendingEditActivity" | "settleEditActivity">;
  post: (items: EditActivityItem[]) => Promise<EditActivityStatus[]>;
  batchSize: number;
  maxMisses: number;
}): Promise<{ sent: number; applied: number; notFound: number; invalid: number }> => {
  const { store, post, batchSize, maxMisses } = deps;
  const counts = { sent: 0, applied: 0, notFound: 0, invalid: 0 };

  const pending = await store.listPendingEditActivity(batchSize);
  if (pending.length === 0) return counts;

  const statuses = await post(
    pending.map((p) => ({ portalAddress: p.portalAddress, appFileId: p.appFileId, editedAt: p.editedHour }))
  );
  await store.settleEditActivity(
    pending.map((p, i) => ({ documentId: p.documentId, editedHour: p.editedHour, status: statuses[i] })),
    maxMisses
  );

  counts.sent = pending.length;
  for (const status of statuses) counts[status] += 1;
  return counts;
};
