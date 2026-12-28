import type { MongoDBStore } from "./mongodb-store";
import { logger } from "./logger";

type RecorderStore = Pick<MongoDBStore, "hasEarlierSessionRow" | "advanceEditedHour" | "getEditedHour">;

export const createEditActivityRecorder = (deps: {
  store: RecorderStore;
  bucketMs: number;
  now?: () => number;
}) => {
  const { store, bucketMs, now = Date.now } = deps;
  // A cache only: editedHour in DocumentMeta is the record.
  const recorded = new Map<string, number>();
  let currentBucket = -1;

  const run = async (documentId: string, sessionDid: string, seq: number): Promise<void> => {
    const bucket = Math.floor(now() / bucketMs) * bucketMs;
    if (bucket !== currentBucket) {
      recorded.clear();
      currentBucket = bucket;
    }
    if (recorded.get(documentId) === bucket) return;
    // A session's first row seeds its empty log.
    if (!(await store.hasEarlierSessionRow(documentId, sessionDid, seq))) return;
    if (await store.advanceEditedHour(documentId, bucket)) {
      recorded.set(documentId, bucket);
      return;
    }
    const stored = await store.getEditedHour(documentId);
    if (stored === undefined) {
      logger.warn({ documentId }, "edit activity: no document meta");
      return;
    }
    if (stored !== null && stored >= bucket) recorded.set(documentId, bucket);
  };

  return {
    record: (input: { documentId: string; sessionDid: string; seq: number }): Promise<void> =>
      run(input.documentId, input.sessionDid, input.seq).catch((err) => {
        logger.error({ err, documentId: input.documentId }, "edit activity: record failed");
      }),
  };
};
