/**
 * Background job catalogue.
 *
 * Every queue the system uses is declared here once, with:
 * - the shape of its payload (validated on send AND on receipt), and
 * - its retry/retention policy.
 *
 * Queues are created during deployment (scripts/migrate.ts), so neither the web
 * app nor the worker ever needs permission to change the queue schema.
 *
 * Phase 1 adds queues such as media.process-photo, media.ingest-video,
 * email.send and sms.send-invite.
 */
import type { Queue } from "pg-boss";
import { z } from "zod";

type QueueDef<S extends z.ZodType> = {
  payload: S;
  options: Omit<Queue, "name">;
  /** Optional cron schedule (UTC) for recurring jobs. */
  cron?: string;
};

function defineQueue<S extends z.ZodType>(def: QueueDef<S>): QueueDef<S> {
  return def;
}

export const queues = {
  /**
   * Proves the scheduler and worker are alive end-to-end. Runs every 5
   * minutes; the worker logs it. Cheap, and a missing heartbeat in the logs
   * is an early warning that the worker is down.
   */
  "maintenance.heartbeat": defineQueue({
    payload: z.object({}).strict(),
    options: { retryLimit: 0, expireInSeconds: 60, deleteAfterSeconds: 60 * 60 * 24 },
    cron: "*/5 * * * *",
  }),

  /**
   * Example of a job sent by the web app inside a database transaction:
   * records that a user signed in for the first time. Phase 1 replaces the
   * handler body with a welcome email.
   */
  "users.first-sign-in": defineQueue({
    payload: z.object({ userId: z.uuid() }).strict(),
    options: {
      retryLimit: 5,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 5 * 60,
      deleteAfterSeconds: 60 * 60 * 24 * 7,
    },
  }),
} as const;

export type QueueName = keyof typeof queues;
export type JobPayload<Q extends QueueName> = z.infer<(typeof queues)[Q]["payload"]>;
export const queueNames = Object.keys(queues) as QueueName[];
