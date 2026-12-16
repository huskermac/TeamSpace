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
 * Later phases add queues such as sms.send-invite.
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

/** Media processing: retry with backoff for about half an hour, keep a week. */
const mediaRetryPolicy = {
  retryLimit: 6,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 10 * 60,
  expireInSeconds: 15 * 60,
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

  /**
   * A photo finished uploading: make the gallery tile and screen-sized copy,
   * read the date, remove location data. Sent with the status change.
   */
  "media.process-photo": defineQueue({
    payload: z.object({ mediaId: z.uuid() }).strict(),
    options: mediaRetryPolicy,
  }),

  /** A video finished uploading: hand Mux a short-lived link to the original. */
  "media.ingest-video": defineQueue({
    payload: z.object({ mediaId: z.uuid() }).strict(),
    options: mediaRetryPolicy,
  }),

  /**
   * Bring one Mux asset's state into our database (ready, errored). Sent by the
   * Mux webhook and, as a safety net, by the worker after ingest, so a missed
   * webhook (or local development, where Mux cannot reach us) still finishes.
   * "Still encoding" counts as a failure, so pg-boss retries it with backoff
   * for a few hours.
   */
  "media.sync-video": defineQueue({
    payload: z.object({ assetId: z.string().min(1).max(100) }).strict(),
    options: {
      retryLimit: 20,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 15 * 60,
      expireInSeconds: 5 * 60,
      deleteAfterSeconds: 60 * 60 * 24 * 7,
    },
  }),

  /** Delete a removed item's files and Mux asset, after the grace period. */
  "media.purge": defineQueue({
    payload: z.object({ mediaId: z.uuid() }).strict(),
    options: mediaRetryPolicy,
  }),

  /**
   * Hourly housekeeping: abandon uploads nobody finished, fail items stuck in
   * processing, and purge removed items whose purge job was lost.
   */
  "media.cleanup": defineQueue({
    payload: z.object({}).strict(),
    options: { retryLimit: 1, expireInSeconds: 15 * 60, deleteAfterSeconds: 60 * 60 * 24 * 7 },
    cron: "17 * * * *",
  }),
} as const;

export type QueueName = keyof typeof queues;
export type JobPayload<Q extends QueueName> = z.infer<(typeof queues)[Q]["payload"]>;
export const queueNames = Object.keys(queues) as QueueName[];
