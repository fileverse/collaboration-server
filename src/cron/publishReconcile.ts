import { agenda } from "./agenda.js";
import { databaseService } from "../database/index.js";
import publishReconcileJob from "./jobs/publishReconcileJob.js";
import shareIntentReceiptsJob from "./jobs/shareIntentReceiptsJob.js";
import { logger } from "../services/logger";

async function graceful() {
  await agenda.stop();
  await databaseService.disconnect();
  process.exit(0);
}

(async () => {
  try {
    // The job queries mongoose models, so this worker needs its own DB connection
    // (Agenda's Mongo connection only backs the jobs collection).
    await databaseService.connect();
    await agenda.start();
    await publishReconcileJob.setupJob();
    // Share intent receipt sweep (TEC-3404 P1): state only, the owner's tab
    // pulls it. Skips itself, with an error in the log, when its env is unset;
    // the publish reconcile job above runs either way.
    const sweep = await shareIntentReceiptsJob.setupJob();
    logger.info(`publish-reconcile worker started (share intent sweep: ${sweep ? "on" : "off"})`);
  } catch (err) {
    logger.error(err);
    await graceful();
  }
})();

process.on("SIGTERM", graceful);
process.on("SIGINT", graceful);
