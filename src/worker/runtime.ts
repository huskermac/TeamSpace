/**
 * The background worker: connects pg-boss to the handlers.
 * Kept separate from index.ts so tests can start and stop it in-process.
 */
import { PgBoss } from "pg-boss";
import type { Logger } from "pino";
import { dbFromPool } from "../server/db";
import { PGBOSS_SCHEMA } from "../server/jobs/client";
import { queueNames, queues, type QueueName } from "../server/jobs/queues";
import { Pool } from "pg";
import { transportFromEnv, type EmailTransport } from "../server/email";
import { handlers } from "./handlers";

export type WorkerOptions = {
  databaseUrl: string;
  log: Logger;
  /** How often idle workers check for new jobs. */
  pollingIntervalSeconds?: number;
  /** Register cron schedules (on by default; tests turn it off). */
  schedules?: boolean;
  /** How email leaves the system. Defaults to Resend, or the log without a key. */
  email?: EmailTransport;
};

export type RunningWorker = { stop: () => Promise<void>; boss: PgBoss };

export async function startWorker(opts: WorkerOptions): Promise<RunningWorker> {
  const { log } = opts;
  const pool = new Pool({
    connectionString: opts.databaseUrl,
    max: 5,
    application_name: "teamspace-worker-db",
  });
  pool.on("error", (err) => log.error({ err }, "idle db client error"));
  const db = dbFromPool(pool);
  const email = opts.email ?? transportFromEnv(log);
  log.info({ transport: email.name }, "email transport");

  const boss = new PgBoss({
    connectionString: opts.databaseUrl,
    schema: PGBOSS_SCHEMA,
    // Schema changes happen only in the deploy step (scripts/migrate.ts). If the
    // schema is out of date, start() fails loudly instead of racing a migration.
    migrate: false,
    schedule: opts.schedules ?? true,
    application_name: "teamspace-worker",
  });
  boss.on("error", (err) => log.error({ err }, "pg-boss error"));
  await boss.start();

  for (const name of queueNames) {
    const def = queues[name];
    const handler = handlers[name] as (
      p: unknown,
      c: Parameters<(typeof handlers)[QueueName]>[1],
    ) => Promise<void>;
    await boss.work(
      name,
      { pollingIntervalSeconds: opts.pollingIntervalSeconds ?? 2, batchSize: 1 },
      async ([job]) => {
        const jobLog = log.child({ queue: name, jobId: job.id });
        // Validate on receipt too: a malformed job fails clearly, never half-runs.
        const payload = def.payload.parse(job.data);
        const started = Date.now();
        const retryLimit = def.options.retryLimit ?? 0;
        try {
          await handler(payload, {
            db,
            log: jobLog,
            jobId: job.id,
            email,
            finalAttempt: job.retryCount >= retryLimit,
            enqueue: (q, p, o) => boss.send(q, queues[q].payload.parse(p) as object, o ?? {}),
          });
          jobLog.debug({ ms: Date.now() - started }, "job done");
        } catch (err) {
          jobLog.error(
            { err, ms: Date.now() - started },
            "job failed (will retry per queue policy)",
          );
          throw err;
        }
      },
    );
    if (opts.schedules !== false && "cron" in def && def.cron) {
      await boss.schedule(name, def.cron, {}, { tz: "UTC" });
    }
  }
  log.info({ queues: queueNames }, "worker started");

  return {
    boss,
    stop: async () => {
      log.info("worker stopping: finishing in-flight jobs");
      await boss.stop({ graceful: true, timeout: 30_000 });
      await pool.end();
      log.info("worker stopped");
    },
  };
}
