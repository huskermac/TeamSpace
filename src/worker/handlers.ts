/**
 * What the worker does for each queue. One function per queue in
 * src/server/jobs/queues.ts; TypeScript fails the build if one is missing.
 *
 * Handlers run on the owner connection (no RLS), because background work is
 * system work (for example processing any school's uploads). They must scope
 * every query by the IDs in the job payload.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "../server/db";
import {
  auditLog,
  eras,
  invitations,
  joinRequests,
  memberships,
  schools,
  users,
} from "../server/db/schema";
import { bootstrapAdminEmails, FIRST_SCHOOL, grantAdmin } from "../server/admin/bootstrap";
import { PermanentEmailError, type EmailMessage, type EmailTransport } from "../server/email";
import {
  invitationEmail,
  joinDecisionEmail,
  joinRequestForModeratorsEmail,
} from "../server/email/templates";
import { inviteToken, inviteUrl } from "../server/enrollment/tokens";
import type { JobPayload, QueueName } from "../server/jobs/queues";
import { mediaHandlers } from "./media";

export type HandlerContext = {
  db: Db;
  log: Logger;
  jobId: string;
  email: EmailTransport;
  /** True on the last try: a handler can record a permanent failure instead of throwing. */
  finalAttempt: boolean;
  /** Send a follow-up job (outside any transaction). */
  enqueue: <Q extends QueueName>(
    name: Q,
    payload: JobPayload<Q>,
    options?: { singletonKey?: string; startAfter?: number | string | Date },
  ) => Promise<string | null>;
};

/**
 * Send, treating answers that retrying cannot fix (a malformed address, for
 * example) as final: log them and finish the job instead of retrying for an hour.
 */
async function sendOnce(ctx: HandlerContext, msg: EmailMessage): Promise<boolean> {
  try {
    const res = await ctx.email.send(msg);
    return res.delivered;
  } catch (err) {
    if (err instanceof PermanentEmailError) {
      ctx.log.error({ err, to: msg.to }, "email rejected permanently; not retrying");
      return false;
    }
    throw err;
  }
}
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
  },

  "invitations.send-email": async ({ invitationId, baseUrl }, ctx) => {
    const { db, log } = ctx;
    const [row] = await db
      .select({ inv: invitations, schoolName: schools.name, inviterName: users.displayName })
      .from(invitations)
      .innerJoin(schools, eq(schools.id, invitations.schoolId))
      .innerJoin(users, eq(users.id, invitations.invitedBy))
      .where(eq(invitations.id, invitationId));
    if (!row) return log.warn({ invitationId }, "invitation no longer exists");
    const { inv } = row;
    if (inv.status !== "pending" || inv.expiresAt <= new Date() || !inv.email) {
      return log.info({ invitationId, status: inv.status }, "invitation not sendable; skipping");
    }
    if (inv.sentAt) return log.info({ invitationId }, "invitation already emailed");

    let eraName: string | null = null;
    if (inv.eraId) {
      const [era] = await db.select({ name: eras.name }).from(eras).where(eq(eras.id, inv.eraId));
      eraName = era?.name ?? null;
    }
    const link = inviteUrl(baseUrl, inviteToken(inv.id));
    const content = invitationEmail({
      inviterName: row.inviterName,
      schoolName: row.schoolName,
      inviteeName: inv.inviteeName,
      eraName,
      link,
      expiresAt: inv.expiresAt,
    });
    const delivered = await sendOnce(ctx, {
      to: [inv.email],
      ...content,
      idempotencyKey: `invitation/${inv.id}`,
    });
    if (delivered) {
      await db
        .update(invitations)
        .set({ sentAt: new Date() })
        .where(and(eq(invitations.id, inv.id), isNull(invitations.sentAt)));
      log.info({ invitationId }, "invitation emailed");
    }
  },

  "join-requests.notify-moderators": async ({ requestId, baseUrl }, ctx) => {
    const { db, log } = ctx;
    const [row] = await db
      .select({
        req: joinRequests,
        schoolName: schools.name,
        schoolSlug: schools.slug,
        requesterName: users.displayName,
        requesterEmail: users.email,
      })
      .from(joinRequests)
      .innerJoin(schools, eq(schools.id, joinRequests.schoolId))
      .innerJoin(users, eq(users.id, joinRequests.userId))
      .where(eq(joinRequests.id, requestId));
    if (!row) return log.warn({ requestId }, "join request no longer exists");
    if (row.req.status !== "pending") return log.info({ requestId }, "already decided; skipping");

    const moderators = await db
      .select({ email: users.email })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(memberships.schoolId, row.req.schoolId),
          eq(memberships.status, "active"),
          inArray(memberships.role, ["moderator", "admin"]),
          isNull(users.deletedAt),
        ),
      );
    const to = [...new Set(moderators.map((m) => m.email).filter((e): e is string => !!e))];
    if (to.length === 0) return log.warn({ requestId }, "school has no moderators with email");

    let eraName: string | null = null;
    if (row.req.eraId) {
      const [era] = await db
        .select({ name: eras.name })
        .from(eras)
        .where(eq(eras.id, row.req.eraId));
      eraName = era?.name ?? null;
    }
    const content = joinRequestForModeratorsEmail({
      requesterName: row.requesterName,
      requesterEmail: row.requesterEmail,
      schoolName: row.schoolName,
      eraName,
      yearsText: row.req.yearsText,
      position: row.req.position,
      message: row.req.message,
      link: `${baseUrl}/s/${row.schoolSlug}/manage`,
    });
    // One message per recipient, so moderators do not see each other's addresses.
    for (const address of to) {
      await sendOnce(ctx, {
        to: [address],
        ...content,
        idempotencyKey: `join-request/${requestId}/notify/${address}`,
      });
    }
    log.info({ requestId, recipients: to.length }, "moderators notified");
  },

  "join-requests.notify-decision": async ({ requestId, baseUrl }, ctx) => {
    const { db, log } = ctx;
    const [row] = await db
      .select({
        req: joinRequests,
        schoolName: schools.name,
        schoolSlug: schools.slug,
        name: users.displayName,
        email: users.email,
      })
      .from(joinRequests)
      .innerJoin(schools, eq(schools.id, joinRequests.schoolId))
      .innerJoin(users, eq(users.id, joinRequests.userId))
      .where(eq(joinRequests.id, requestId));
    if (!row) return log.warn({ requestId }, "join request no longer exists");
    if (row.req.status === "pending") return log.warn({ requestId }, "not decided yet; skipping");
    if (!row.email) return log.warn({ requestId }, "requester has no email address");
    const approved = row.req.status === "approved";
    const content = joinDecisionEmail({
      approved,
      name: row.name,
      schoolName: row.schoolName,
      note: row.req.decisionNote,
      link: `${baseUrl}/s/${row.schoolSlug}`,
    });
    await sendOnce(ctx, {
      to: [row.email],
      ...content,
      idempotencyKey: `join-request/${requestId}/decision`,
    });
    log.info({ requestId, approved }, "requester notified");
  },

  ...mediaHandlers,
};
