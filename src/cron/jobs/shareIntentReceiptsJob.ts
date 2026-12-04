import type { Job } from "agenda";
import { agenda } from "../agenda.js";
import { config } from "../../config/index.js";
import { shareIntentStore } from "../../services/share-intent-store";
import { settleAnchoringIntents } from "../../services/share-intent-receipts";
import { getUserOperationOutcome, isBundlerConfigured } from "../../utils/bundler";
import { logger } from "../../services/logger";

const jobName = "SHARE_INTENT_RECEIPTS";

// Runs in the reconcile worker next to the publish reconcile job. It only
// writes state; the owner's tab reads it on its next list. The bundler URL is
// required: without the sweep an intent whose tab closed after the send would
// stay `anchoring` for good, so a worker without it does not start.
async function setupJob() {
  if (!isBundlerConfigured()) {
    throw new Error(`[${jobName}] BUNDLER_RPC_URL is required for the share intent receipt sweep`);
  }
  agenda.define(jobName, async (job: Job, done: (err?: Error) => void) => {
    try {
      const { scanned, settled, failed, requeued } = await settleAnchoringIntents({
        store: shareIntentStore,
        readOutcome: getUserOperationOutcome,
        now: Date.now(),
        minAgeMs: config.shareIntents.receiptMinAgeMs,
        batchSize: config.shareIntents.batchSize,
      });
      if (scanned > 0)
        logger.info(`[${jobName}] scanned=${scanned} settled=${settled} failed=${failed} requeued=${requeued}`);
      done();
    } catch (err: any) {
      logger.error(`[${jobName}] ${err?.message ?? err}`);
      done(err);
    }
  });
  await agenda.every(config.shareIntents.receiptInterval, jobName);
}

export default { setupJob };
