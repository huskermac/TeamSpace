/**
 * What the worker does for each queue. One function per queue in
 * src/server/jobs/queues.ts; TypeScript fails the build if one is missing.
 *
 * Handlers run on the owner connection (no RLS), because background work is
 * system work (for example processing any school's uploads). They must scope
 * every query by the IDs in the job payload.
 */
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "../server/db";
import { auditLog, users } from "../server/db/schema";
import { bootstrapAdminEmails, FIRST_SCHOOL, grantAdmin } from "../server/admin/bootstrap";
import type { JobPayload, QueueName } from "../server/jobs/queues";

export type HandlerContext = { db: Db; log: Logger; jobId: string };
export type Handlers = {
  [Q in QueueName]: (payload: JobPayload<Q>, ctx: HandlerContext) => Promise<void>;
};

export const handlers: Handlers = {
  "maintenance.heartbeat": async (_payload, { log }) => {
    log.info("worker heartbeat");
  },

  "users.first-sign-in": async ({ userId }, { db, log, jobId }) => {
    const [user] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) {
      log.warn({ userId }, "user no longer exists; nothing to do");
      return;
    }
    await db.insert(auditLog).values({
      action: "user.first_sign_in",
      targetType: "user",
      targetId: userId,
      details: { jobId },
    });
    log.info({ userId }, "recorded first sign-in");

    // Bootstrap: the people listed in PLATFORM_ADMIN_EMAILS become admins
    // automatically, so nobody has to run a database command to get started.
    const email = user.email?.toLowerCase();
    if (email && bootstrapAdminEmails().includes(email)) {
      const slug = process.env.BOOTSTRAP_ADMIN_SCHOOL ?? FIRST_SCHOOL.slug;
      await grantAdmin(db, userId, slug, "PLATFORM_ADMIN_EMAILS");
      log.info({ userId, school: slug }, "granted bootstrap admin");
    }
    // Phase 1: send the welcome email via Resend here.
  },
};
