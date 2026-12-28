import type { Job } from "agenda";
import { agenda } from "../agenda.js";
import { config } from "../../config/index.js";
import { mongodbStore } from "../../services/mongodb-store.js";
import { pushEditActivity } from "../../services/edit-activity-push.js";
import { postEditActivity } from "../../utils/indexer-client.js";
import { logger } from "../../services/logger";

const jobName = "EDIT_ACTIVITY_PUSH";
// About an hour of one-minute runs before a doc the indexer never finds stops being sent.
const MAX_MISSES = 60;

async function jobDefinition(_job: Job, done: (err?: Error) => void) {
  const { indexerUrl, indexerOrigin, apiKey, batchSize } = config.editActivity;
  try {
    const counts = await pushEditActivity({
      store: mongodbStore,
      post: (items) =>
        postEditActivity({ indexerUrl: indexerUrl!, indexerOrigin: indexerOrigin!, apiKey: apiKey!, items }),
      batchSize,
      maxMisses: MAX_MISSES,
    });
    if (counts.sent > 0) {
      logger.info(
        `[${jobName}] sent=${counts.sent} applied=${counts.applied} notFound=${counts.notFound} invalid=${counts.invalid}`
      );
    }
    done();
  } catch (err: any) {
    logger.error(`[${jobName}] ${err?.message ?? err}`);
    done(err);
  }
}

async function setupJob() {
  const { enabled, indexerUrl, indexerOrigin, apiKey, interval } = config.editActivity;
  if (!enabled) {
    logger.info(`[${jobName}] disabled`);
    return;
  }
  if (!indexerUrl || !indexerOrigin || !apiKey) {
    logger.error(`[${jobName}] INDEXER_URL, INDEXER_ORIGIN or EDIT_ACTIVITY_API_KEY missing; not scheduled`);
    return;
  }
  agenda.define(jobName, jobDefinition);
  await agenda.every(interval, jobName);
}

export default { setupJob };
