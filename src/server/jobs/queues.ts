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
 * Later phases add queues such as media.process-photo, media.ingest-video
 * and sms.send-invite.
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

const httpUrl = z.url({ protocol: /^https?$/ });

/** Emails: retry for about an hour with backoff, keep the record for a week. */
const emailRetryPolicy = {
  retryLimit: 8,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 2 * 60,
  deleteAfterSeconds: 60 * 60 * 24 * 7,
} satisfies Omit<Queue, "name">;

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

  /**
   * Email an invitation link. The payload carries no token: the worker
   * rebuilds the link from the invitation ID (src/server/enrollment/tokens.ts).
   * baseUrl is the web app's public address (the worker has none of its own).
   */
  "invitations.send-email": defineQueue({
    payload: z.object({ invitationId: z.uuid(), baseUrl: httpUrl }).strict(),
    options: emailRetryPolicy,
  }),

  /** Tell a school's moderators and admins about a new request to join. */
  "join-requests.notify-moderators": defineQueue({
    payload: z.object({ requestId: z.uuid(), baseUrl: httpUrl }).strict(),
    options: emailRetryPolicy,
  }),

  /** Tell the person who asked to join whether they were approved. */
  "join-requests.notify-decision": defineQueue({
    payload: z.object({ requestId: z.uuid(), baseUrl: httpUrl }).strict(),
    options: emailRetryPolicy,
  }),
} as const;

export type QueueName = keyof typeof queues;
export type JobPayload<Q extends QueueName> = z.infer<(typeof queues)[Q]["payload"]>;
export const queueNames = Object.keys(queues) as QueueName[];
