import type { Job } from "agenda";
import { agenda } from "../agenda.js";
import { config } from "../../config/index.js";
import { shareIntentStore } from "../../services/share-intent-store";
import { settleAnchoredIntents, settleAnchoringIntents } from "../../services/share-intent-receipts";
import { getUserOperationOutcome, isBundlerConfigured } from "../../utils/bundler";
import { isGateConfigured, revokeAtGate } from "../../utils/gate";
import { logger } from "../../services/logger";

const jobName = "SHARE_INTENT_RECEIPTS";

// Runs in the reconcile worker next to the publish reconcile job. It only
// writes state; the owner's tab reads it on its next list. The bundler URL is
// required: without the sweep an intent whose tab closed after the send would
// stay `anchoring` for good. The gate URL is required too (P2): without it a
// cut whose tab closed would leave the removed member reading until the
// owner's next open.
async function setupJob() {
  if (!isBundlerConfigured()) {
    throw new Error(`[${jobName}] BUNDLER_RPC_URL is required for the share intent receipt sweep`);
  }
  if (!isGateConfigured()) {
    throw new Error(`[${jobName}] GATE_URL is required for the share intent post-anchor calls`);
  }
  agenda.define(jobName, async (job: Job, done: (err?: Error) => void) => {
    try {
      const common = {
        store: shareIntentStore,
        callGate: revokeAtGate,
        maxAttempts: config.shareIntents.postAnchorMaxAttempts,
        now: Date.now(),
        minAgeMs: config.shareIntents.receiptMinAgeMs,
        batchSize: config.shareIntents.batchSize,
      };
      const receipts = await settleAnchoringIntents({ ...common, readOutcome: getUserOperationOutcome });
      if (receipts.scanned > 0)
        logger.info(
          `[${jobName}] scanned=${receipts.scanned} settled=${receipts.settled} anchored=${receipts.anchored} failed=${receipts.failed} requeued=${receipts.requeued}`
        );
      const gate = await settleAnchoredIntents(common);
      if (gate.scanned > 0)
        logger.info(
          `[${jobName}] gate scanned=${gate.scanned} settled=${gate.settled} retried=${gate.retried} failed=${gate.failed}`
        );
      done();
    } catch (err: any) {
      logger.error(`[${jobName}] ${err?.message ?? err}`);
      done(err);
    }
  });
  await agenda.every(config.shareIntents.receiptInterval, jobName);
}

export default { setupJob };
