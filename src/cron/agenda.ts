import Agenda from "agenda";
import { config } from "../config/index.js";
import { logger } from "../services/logger";

export const agenda = new Agenda({
  db: { address: config.database.uri },
  defaultConcurrency: config.agenda.concurrency,
  defaultLockLimit: config.agenda.concurrency,
  // Agenda's default is 10 minutes. A receipt sweep pass can run longer than
  // that under slow bundler and gate reads, and a second run on the same rows
  // must not start while the first is still on them.
  defaultLockLifetime: config.agenda.lockLifetimeMs,
});

agenda.on("start", (job) => logger.info("Job %s starting", job.attrs.name));
agenda.on("complete", (job) => logger.info(`Job ${job.attrs.name} finished`));
