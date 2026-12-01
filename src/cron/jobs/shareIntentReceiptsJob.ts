import type { Job } from "agenda";
import { agenda } from "../agenda.js";
import { config } from "../../config/index.js";
import type { AppServer } from "../../types/index";
import type { SessionManager } from "../../services/session-manager";
import { shareIntentStore } from "../../services/share-intent-store";
import { settleAnchoringIntents } from "../../services/share-intent-receipts";
import { pushIntentUpdate } from "../../services/share-intent-routes";
import { getUserOperationOutcome, isBundlerConfigured } from "../../utils/bundler";
import { logger } from "../../services/logger";

const jobName = "SHARE_INTENT_RECEIPTS";

// Runs in the WEB process, not the reconcile worker: a settled intent must be
// pushed to the document's socket rooms, and only the web process holds the
// Socket.IO server (the worker has neither it nor a Redis emitter).
async function setupJob(deps: {
  io: AppServer;
  sessionManager: Pick<SessionManager, "getNonTerminatedSessionsForDocument">;
}) {
  if (!isBundlerConfigured()) {
    logger.warn(`[${jobName}] BUNDLER_RPC_URL is not set; share intents left anchoring by a closed tab will not be settled server-side`);
    return;
  }
  agenda.define(jobName, async (job: Job, done: (err?: Error) => void) => {
    try {
      const { scanned, settled, failed } = await settleAnchoringIntents({
        store: shareIntentStore,
        readOutcome: getUserOperationOutcome,
        onUpdate: (intent) => pushIntentUpdate(deps.io, deps.sessionManager, intent.documentId, intent),
        now: Date.now(),
        minAgeMs: config.shareIntents.receiptMinAgeMs,
        batchSize: config.shareIntents.batchSize,
      });
      if (scanned > 0) logger.info(`[${jobName}] scanned=${scanned} settled=${settled} failed=${failed}`);
      done();
    } catch (err: any) {
      logger.error(`[${jobName}] ${err?.message ?? err}`);
      done(err);
    }
  });
  await agenda.every(config.shareIntents.receiptInterval, jobName);
}

export default { setupJob };
