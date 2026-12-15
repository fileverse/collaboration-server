import type { Job } from "agenda";
import { agenda } from "../agenda.js";
import { config } from "../../config/index.js";
import { shareIntentStore } from "../../services/share-intent-store";
import {
  settleAnchoredIntents,
  settleAnchoringIntents,
  settleFailedGrants,
} from "../../services/share-intent-receipts";
import { getUserOperationOutcome, isBundlerConfigured } from "../../utils/bundler";
import { callGateForIntent, isGateConfigured } from "../../utils/gate";
import { logger } from "../../services/logger";

const jobName = "SHARE_INTENT_RECEIPTS";

// Runs in the reconcile worker next to the publish reconcile job. It only
// writes state; the owner's tab reads it on its next list. The bundler URL is
// required: without the sweep an intent whose tab closed after the send would
// stay `anchoring` for good. The gate URL is required too (P2): without it a
// cut whose tab closed would leave the removed member reading until the
// owner's next open.
//
// A missing variable disables THIS job only. The worker also runs the publish
// reconcile job, which predates share intents and must keep running whatever
// the state of the intent env; throwing here would take the whole process
// down with it. Returns true when the job was registered.
async function setupJob(): Promise<boolean> {
  const missing = [
    ...(isBundlerConfigured() ? [] : ["BUNDLER_RPC_URL"]),
    ...(isGateConfigured() ? [] : ["GATE_URL"]),
  ];
  if (missing.length > 0) {
    logger.error(
      `[${jobName}] not started: ${missing.join(" and ")} unset. Share intents left by a closed tab will not settle until it is set.`
    );
    return false;
  }
  agenda.define(jobName, async (job: Job, done: (err?: Error) => void) => {
    try {
      const common = {
        store: shareIntentStore,
        callGate: callGateForIntent,
        maxAttempts: config.shareIntents.postAnchorMaxAttempts,
        now: Date.now(),
        minAgeMs: config.shareIntents.receiptMinAgeMs,
        batchSize: config.shareIntents.batchSize,
      };
      const receipts = await settleAnchoringIntents({
        ...common,
        readOutcome: getUserOperationOutcome,
      });
      if (receipts.scanned > 0)
        logger.info(
          `[${jobName}] scanned=${receipts.scanned} settled=${receipts.settled} anchored=${receipts.anchored} failed=${receipts.failed} requeued=${receipts.requeued}`
        );
      const gate = await settleAnchoredIntents({
        ...common,
        maxBackoffMs: config.shareIntents.postAnchorMaxBackoffMs,
      });
      if (gate.scanned > 0)
        logger.info(
          `[${jobName}] gate scanned=${gate.scanned} settled=${gate.settled} retried=${gate.retried} failed=${gate.failed}`
        );
      // Failed rows whose pending grant let a member in owe the gate an unenroll.
      const grants = await settleFailedGrants({
        ...common,
        maxBackoffMs: config.shareIntents.postAnchorMaxBackoffMs,
        onGivenUp: (row, reason) =>
          logger.error(
            `[${jobName}] gave up unenrolling the members a failed grant let in: doc=${row.documentId} intent=${row.id} ${reason}. They stay enrolled at the gate with no voucher on chain until the owner removes them or re-runs the share.`
          ),
      });
      if (grants.scanned > 0)
        logger.info(
          `[${jobName}] grants scanned=${grants.scanned} cleared=${grants.cleared} retried=${grants.retried} givenUp=${grants.givenUp}`
        );
      done();
    } catch (err: any) {
      logger.error(`[${jobName}] ${err?.message ?? err}`);
      done(err);
    }
  });
  await agenda.every(config.shareIntents.receiptInterval, jobName);
  return true;
}

export default { setupJob };
