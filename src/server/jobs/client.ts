/**
 * Sending background jobs.
 *
 * pg-boss stores its queue in Postgres (schema "pgboss"). That means a job can
 * be created in the SAME transaction as the data it is about: if the request
 * fails and rolls back, the job disappears too, and if it commits, the job is
 * guaranteed to exist. No "saved the photo but lost the processing job" gaps.
 *
 * The web app uses a send-only pg-boss instance on its restricted connection:
 * it does not run maintenance, schedules or schema migrations.
 */
import { sql } from "drizzle-orm";
import { PgBoss, fromDrizzle } from "pg-boss";
import type { Tx } from "../db";
import { queues, type JobPayload, type QueueName } from "./queues";

export const PGBOSS_SCHEMA = "pgboss";

const globalForBoss = globalThis as unknown as { __teamspaceSender?: Promise<PgBoss> };

/** A send-only pg-boss instance bound to the given connection string. */
export async function startSender(connectionString: string): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    migrate: false,
    supervise: false,
    schedule: false,
    // The instance registry is for workers; a sender has nothing to report.
    registerInstance: false,
    max: 2,
    application_name: "teamspace-jobs-sender",
  });
  boss.on("error", (err) => console.error("[jobs] sender error", err));
  await boss.start();
  return boss;
}

export function getSender(connectionString: string): Promise<PgBoss> {
  globalForBoss.__teamspaceSender ??= startSender(connectionString).catch((err) => {
    globalForBoss.__teamspaceSender = undefined;
    throw err;
  });
  return globalForBoss.__teamspaceSender;
}

/**
 * Enqueue a job inside an existing transaction (from withUser/asSystem).
 * The payload is validated against the queue's schema before it is stored.
 */
export async function enqueueInTx<Q extends QueueName>(
  boss: PgBoss,
  tx: Tx,
  name: Q,
  payload: JobPayload<Q>,
  options: { singletonKey?: string; startAfter?: number | string | Date } = {},
): Promise<string | null> {
  const data = queues[name].payload.parse(payload) as object;
  return boss.send(name, data, { ...options, db: fromDrizzle(tx, sql) });
}
