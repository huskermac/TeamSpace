/**
 * Worker process entry point (Railway service "worker").
 * Built to dist/worker.mjs by `npm run build:worker`.
 */
import { logger } from "../server/log";
import { startWorker } from "./runtime";

async function main() {
  const log = logger.child({ component: "worker" });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    log.fatal("DATABASE_URL is required");
    process.exit(1);
  }

  const worker = await startWorker({ databaseUrl, log });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "shutdown requested");
    try {
      await worker.stop();
      process.exit(0);
    } catch (err) {
      log.error({ err }, "error during shutdown");
      process.exit(1);
    }
  };
  // Railway sends SIGTERM on redeploy; finish current jobs before exiting.
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logger.fatal({ err }, "worker failed to start");
  process.exit(1);
});
