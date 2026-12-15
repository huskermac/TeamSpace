/**
 * Enrollment: invitations, requests to join, and managing members.
 *
 * Every function runs inside withUser(), so Row-Level Security limits what each
 * query can see or change. State changes that a non-member makes (accepting an
 * invitation, asking to join) and approvals go through the database functions
 * in drizzle/0003_enrollment_security.sql, which check the rules themselves.
 * The checks here are the friendly layer on top: clear messages, rate limits,
 * and rules such as "a school always keeps at least one admin".
 *
 * Emails are never sent from here. A job is queued in the same transaction, so
 * it exists if and only if the change it is about was saved.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import { anonymous, withUser, type Tx } from "../db";
import {
  auditLog,
  eras,
  invitations,
  joinRequests,
  membershipEras,
  memberships,
  schools,
  users,
} from "../db/schema";
import { appBaseUrl, appDatabaseUrl } from "../env";
import { enqueueInTx, getSender } from "../jobs/client";
import { hashToken, inviteToken, inviteUrl, isWellFormedToken } from "../enrollment/tokens";

export const INVITATION_LIFETIME_DAYS = 14;
/** Invitations one person may create per 24 hours (a stolen account cannot spam). */
export const DAILY_INVITE_LIMIT = { member: 20, moderator: 200, admin: 200 } as const;

type Role = "member" | "moderator" | "admin";
type Fail = { ok: false; error: string };

async function sender() {
  return getSender(appDatabaseUrl());
}

/** Rows come back as plain objects from tx.execute; this unwraps the first one. */
async function first<T extends Record<string, unknown>>(
  tx: Tx,
  query: ReturnType<typeof sql>,
): Promise<T | undefined> {
  const res = await tx.execute(query);
  return res.rows[0] as T | undefined;
}

// ---------------------------------------------------------------------------
// Access to a school's enrollment pages
// ---------------------------------------------------------------------------

export type SchoolAccess = {
  school: { id: string; name: string; slug: string };
  membershipId: string;
  role: Role;
  canInvite: boolean;
  canModerate: boolean;
  isAdmin: boolean;
};

/** The current user's standing in a school, or null unless they are an active member. */
export async function getSchoolAccess(userId: string, slug: string): Promise<SchoolAccess | null> {
  return withUser(userId, async (tx) => {
    const [row] = await tx
      .select({ school: schools, membership: memberships })
      .from(schools)
      .innerJoin(
        memberships,
        and(eq(memberships.schoolId, schools.id), eq(memberships.userId, userId)),
      )
      .where(and(eq(schools.slug, slug), eq(memberships.status, "active")));
    if (!row) return null;
    const can = await first<{ ok: boolean }>(
      tx,
      sql`select app.can_invite(${row.school.id}) as ok`,
    );
    const role = row.membership.role;
    return {
      school: { id: row.school.id, name: row.school.name, slug: row.school.slug },
      membershipId: row.membership.id,
      role,
      canInvite: !!can?.ok,
      canModerate: role === "moderator" || role === "admin",
      isAdmin: role === "admin",
    };
  });
}

export async function listEras(userId: string, schoolId: string) {
  return withUser(userId, (tx) =>
    tx
      .select({ id: eras.id, name: eras.name, startYear: eras.startYear, endYear: eras.endYear })
      .from(eras)
      .where(eq(eras.schoolId, schoolId))
      .orderBy(asc(eras.startYear), asc(eras.name)),
  );
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

export type CreateInvitationInput = {
  email: string | null;
  inviteeName: string | null;
  eraId: string | null;
};

export type CreateInvitationResult =
  { ok: true; invitationId: string; link: string; emailQueued: boolean } | Fail;

export async function createInvitation(
  userId: string,
  schoolId: string,
  input: CreateInvitationInput,
): Promise<CreateInvitationResult> {
  const email = input.email?.trim().toLowerCase() || null;
  const boss = email ? await sender() : null;

  return withUser(userId, async (tx): Promise<CreateInvitationResult> => {
    const [me] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(
        and(
          eq(memberships.schoolId, schoolId),
          eq(memberships.userId, userId),
          eq(memberships.status, "active"),
        ),
      );
    const can = await first<{ ok: boolean }>(tx, sql`select app.can_invite(${schoolId}) as ok`);
    if (!me || !can?.ok)
      return { ok: false, error: "You cannot send invitations for this school." };

    // Rate limit: count what this person created in the last 24 hours.
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(invitations)
      .where(
        and(
          eq(invitations.invitedBy, userId),
          eq(invitations.schoolId, schoolId),
          gt(invitations.createdAt, sql`now() - interval '24 hours'`),
        ),
      );
    if (n >= DAILY_INVITE_LIMIT[me.role]) {
      return {
        ok: false,
        error: `You have reached today's limit of ${DAILY_INVITE_LIMIT[me.role]} invitations. Try again tomorrow.`,
      };
    }

    if (input.eraId) {
      const [era] = await tx
        .select({ id: eras.id })
        .from(eras)
        .where(and(eq(eras.id, input.eraId), eq(eras.schoolId, schoolId)));
      if (!era) return { ok: false, error: "That era does not exist." };
    }

    if (email) {
      // Already a member? (Members can see the school's active members.)
      const [existing] = await tx
        .select({ status: memberships.status })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.schoolId, schoolId), sql`lower(${users.email}) = ${email}`));
      if (existing?.status === "active") {
        return { ok: false, error: `${email} is already a member.` };
      }

      // One open invitation per address. An expired one is retired automatically;
      // a live one must be revoked first, so nobody gets two different links.
      const [open] = await tx
        .select({ id: invitations.id, expiresAt: invitations.expiresAt })
        .from(invitations)
        .where(
          and(
            eq(invitations.schoolId, schoolId),
            eq(invitations.status, "pending"),
            sql`lower(${invitations.email}) = ${email}`,
          ),
        );
      if (open && open.expiresAt > new Date()) {
        return {
          ok: false,
          error: `${email} already has an open invitation. Revoke it first to send a new one.`,
        };
      }
      if (open) {
        const retired = await tx
          .update(invitations)
          .set({ status: "revoked", revokedAt: new Date(), revokedBy: userId })
          .where(eq(invitations.id, open.id))
          .returning({ id: invitations.id });
        if (retired.length === 0) {
          // Someone else's expired invitation that this member cannot retire.
          return {
            ok: false,
            error: `${email} has an expired invitation from someone else. Ask a moderator to revoke it.`,
          };
        }
      }
    }

    const id = randomUUID();
    const token = inviteToken(id);
    const expiresAt = new Date(Date.now() + INVITATION_LIFETIME_DAYS * 24 * 60 * 60 * 1000);
    await tx.insert(invitations).values({
      id,
      schoolId,
      channel: email ? "email" : "share_link",
      email,
      inviteeName: input.inviteeName?.trim() || null,
      eraId: input.eraId,
      invitedBy: userId,
      tokenHash: hashToken(token),
      expiresAt,
    });
    await tx.insert(auditLog).values({
      schoolId,
      actorId: userId,
      action: "invitation.created",
      targetType: "invitation",
      targetId: id,
      details: { channel: email ? "email" : "share_link" },
    });

    const baseUrl = appBaseUrl();
    if (boss) {
      await enqueueInTx(
        boss,
        tx,
        "invitations.send-email",
        { invitationId: id, baseUrl },
        { singletonKey: id },
      );
    }
    return { ok: true, invitationId: id, link: inviteUrl(baseUrl, token), emailQueued: !!boss };
  });
}

/**
 * Invitations for the invitations list. Moderators and admins see the whole
 * school's; everyone else sees their own (RLS decides, `mine` narrows further).
 */
export async function listInvitations(userId: string, schoolId: string, mine: boolean) {
  return withUser(userId, async (tx) => {
    const rows = await tx
      .select({
        id: invitations.id,
        channel: invitations.channel,
        email: invitations.email,
        inviteeName: invitations.inviteeName,
        eraId: invitations.eraId,
        status: invitations.status,
        expiresAt: invitations.expiresAt,
        sentAt: invitations.sentAt,
        acceptedAt: invitations.acceptedAt,
        acceptedBy: invitations.acceptedBy,
        createdAt: invitations.createdAt,
        invitedBy: invitations.invitedBy,
        inviterName: users.displayName,
      })
      .from(invitations)
      .innerJoin(users, eq(users.id, invitations.invitedBy))
      .where(
        and(
          eq(invitations.schoolId, schoolId),
          mine ? eq(invitations.invitedBy, userId) : undefined,
        ),
      )
      .orderBy(desc(invitations.createdAt))
      .limit(200);
    // Names of the people who accepted (visible to members of the school).
    const acceptedIds = rows.map((r) => r.acceptedBy).filter((x): x is string => !!x);
    const accepted = acceptedIds.length
      ? await tx
          .select({ id: users.id, name: users.displayName, email: users.email })
          .from(users)
          .where(inArray(users.id, acceptedIds))
      : [];
    const byId = new Map(accepted.map((u) => [u.id, u]));
    const now = new Date();
    return rows.map((r) => {
      const acceptedUser = r.acceptedBy ? byId.get(r.acceptedBy) : undefined;
      return {
        ...r,
        state: r.status === "pending" && r.expiresAt <= now ? ("expired" as const) : r.status,
        acceptedName: acceptedUser?.name ?? null,
        acceptedEmail: acceptedUser?.email ?? null,
      };
    });
  });
}

export async function revokeInvitation(userId: string, invitationId: string) {
  return withUser(userId, async (tx) => {
    // RLS allows only: a pending invitation, revoked as yourself, by its sender
    // or a moderator/admin of its school. Anything else updates no rows.
    const rows = await tx
      .update(invitations)
      .set({ status: "revoked", revokedAt: new Date(), revokedBy: userId })
      .where(and(eq(invitations.id, invitationId), eq(invitations.status, "pending")))
      .returning({ id: invitations.id, schoolId: invitations.schoolId });
    const row = rows[0];
    if (!row) return false;
    await tx.insert(auditLog).values({
      schoolId: row.schoolId,
      actorId: userId,
      action: "invitation.revoked",
      targetType: "invitation",
      targetId: row.id,
    });
    return true;
  });
}

export type InvitationPreview = {
  schoolName: string;
  inviterName: string;
  inviteeName: string | null;
  eraName: string | null;
  state: "pending" | "accepted" | "revoked" | "expired";
};

/** What an invite link shows. Works signed out; null for an unknown token. */
export async function previewInvitation(token: string): Promise<InvitationPreview | null> {
  if (!isWellFormedToken(token)) return null;
  return anonymous(async (db) => {
    const res = await db.execute<{
      school_name: string;
      inviter_name: string;
      invitee_name: string | null;
      era_name: string | null;
      state: InvitationPreview["state"];
    }>(sql`select * from app.invitation_preview(${hashToken(token)})`);
    const r = res.rows[0];
    if (!r) return null;
    return {
      schoolName: r.school_name,
      inviterName: r.inviter_name,
      inviteeName: r.invitee_name,
      eraName: r.era_name,
      state: r.state,
    };
  });
}

export type AcceptOutcome =
  "joined" | "already_member" | "not_found" | "expired" | "revoked" | "used" | "suspended";

export async function acceptInvitation(
  userId: string,
  token: string,
): Promise<{ outcome: AcceptOutcome; schoolSlug: string | null }> {
  if (!isWellFormedToken(token)) return { outcome: "not_found", schoolSlug: null };
  return withUser(userId, async (tx) => {
    const r = await first<{ outcome: AcceptOutcome; school_slug: string | null }>(
      tx,
      sql`select * from app.accept_invitation(${hashToken(token)})`,
    );
    return { outcome: r?.outcome ?? "not_found", schoolSlug: r?.school_slug ?? null };
  });
}

// ---------------------------------------------------------------------------
// Requests to join
// ---------------------------------------------------------------------------

/** Active schools the user is not an active member of, and their open requests. */
export async function listJoinableSchools(userId: string) {
  return withUser(userId, async (tx) => {
    const all = await tx
      .select({ id: schools.id, name: schools.name, slug: schools.slug })
      .from(schools)
      .where(eq(schools.status, "active"))
      .orderBy(asc(schools.name));
    const mine = await tx
      .select({ schoolId: memberships.schoolId, status: memberships.status })
      .from(memberships)
      .where(eq(memberships.userId, userId));
    const status = new Map(mine.map((m) => [m.schoolId, m.status]));
    return all
      .filter((s) => status.get(s.id) !== "active")
      .map((s) => ({ ...s, membershipStatus: status.get(s.id) ?? null }));
  });
}

export type JoinOptions = {
  school: { id: string; name: string };
  eras: { id: string; name: string; startYear: number; endYear: number }[];
  myStatus: "pending" | "active" | "suspended" | null;
};

export async function getJoinOptions(userId: string, slug: string): Promise<JoinOptions | null> {
  return withUser(userId, async (tx) => {
    const res = await tx.execute<{
      school_id: string;
      school_name: string;
      era_id: string | null;
      era_name: string | null;
      start_year: number | null;
      end_year: number | null;
    }>(sql`select * from app.join_options(${slug})`);
    const rows = res.rows;
    if (rows.length === 0) return null;
    const [m] = await tx
      .select({ status: memberships.status })
      .from(memberships)
      .where(and(eq(memberships.schoolId, rows[0].school_id), eq(memberships.userId, userId)));
    return {
      school: { id: rows[0].school_id, name: rows[0].school_name },
      eras: rows
        .filter((r) => r.era_id)
        .map((r) => ({
          id: r.era_id!,
          name: r.era_name!,
          startYear: r.start_year!,
          endYear: r.end_year!,
        })),
      myStatus: m?.status ?? null,
    };
  });
}

export type RequestToJoinOutcome =
  "requested" | "already_pending" | "already_member" | "suspended" | "not_found";

export async function requestToJoin(
  userId: string,
  input: {
    schoolId: string;
    eraId: string | null;
    yearsText: string | null;
    position: string | null;
    message: string | null;
  },
): Promise<RequestToJoinOutcome> {
  const boss = await sender();
  return withUser(userId, async (tx) => {
    const r = await first<{ outcome: RequestToJoinOutcome; request_id: string | null }>(
      tx,
      sql`select * from app.request_to_join(${input.schoolId}, ${input.eraId}, ${input.yearsText}, ${input.position}, ${input.message})`,
    );
    if (r?.outcome === "requested" && r.request_id) {
      await enqueueInTx(
        boss,
        tx,
        "join-requests.notify-moderators",
        { requestId: r.request_id, baseUrl: appBaseUrl() },
        { singletonKey: r.request_id },
      );
    }
    return r?.outcome ?? "not_found";
  });
}

/** Pending requests, plus the last 30 days of decisions, for moderators. */
export async function listJoinRequests(userId: string, schoolId: string) {
  return withUser(userId, async (tx) => {
    const decider = sql<
      string | null
    >`(select u.display_name from users u where u.id = ${joinRequests.decidedBy})`;
    return tx
      .select({
        id: joinRequests.id,
        userId: joinRequests.userId,
        name: users.displayName,
        email: users.email,
        eraId: joinRequests.eraId,
        yearsText: joinRequests.yearsText,
        position: joinRequests.position,
        message: joinRequests.message,
        status: joinRequests.status,
        createdAt: joinRequests.createdAt,
        decidedAt: joinRequests.decidedAt,
        decisionNote: joinRequests.decisionNote,
        decidedByName: decider,
      })
      .from(joinRequests)
      .innerJoin(users, eq(users.id, joinRequests.userId))
      .where(
        and(
          eq(joinRequests.schoolId, schoolId),
          or(
            eq(joinRequests.status, "pending"),
            gt(joinRequests.decidedAt, sql`now() - interval '30 days'`),
          ),
        ),
      )
      .orderBy(desc(eq(joinRequests.status, "pending")), desc(joinRequests.createdAt));
  });
}

export type DecideOutcome = "approved" | "declined" | "not_found" | "already_decided";

export async function decideJoinRequest(
  userId: string,
  input: { requestId: string; approve: boolean; eraId: string | null; note: string | null },
): Promise<DecideOutcome> {
  const boss = await sender();
  return withUser(userId, async (tx) => {
    const r = await first<{ outcome: DecideOutcome }>(
      tx,
      sql`select app.decide_join_request(${input.requestId}, ${input.approve}, ${input.eraId}, ${input.note}) as outcome`,
    );
    const outcome = r?.outcome ?? "not_found";
    if (outcome === "approved" || outcome === "declined") {
      await enqueueInTx(
        boss,
        tx,
        "join-requests.notify-decision",
        { requestId: input.requestId, baseUrl: appBaseUrl() },
        { singletonKey: input.requestId },
      );
    }
    return outcome;
  });
}

// ---------------------------------------------------------------------------
// Members: eras, roles, suspension
// ---------------------------------------------------------------------------

export async function listMembersForManagement(userId: string, schoolId: string) {
  return withUser(userId, async (tx) => {
    const rows = await tx
      .select({
        membershipId: memberships.id,
        userId: users.id,
        name: users.displayName,
        email: users.email,
        role: memberships.role,
        status: memberships.status,
        joinedAt: memberships.joinedAt,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.schoolId, schoolId), ne(memberships.status, "pending")))
      .orderBy(asc(users.displayName));
    const links = await tx
      .select({
        membershipId: membershipEras.membershipId,
        eraId: membershipEras.eraId,
        yearsText: membershipEras.yearsText,
        position: membershipEras.position,
      })
      .from(membershipEras)
      .where(eq(membershipEras.schoolId, schoolId));
    return rows.map((r) => ({
      ...r,
      eras: links.filter((l) => l.membershipId === r.membershipId),
    }));
  });
}

/** One member's era details: for "my profile" and for admins. */
export async function getMembershipEras(userId: string, schoolId: string, membershipId: string) {
  return withUser(userId, (tx) =>
    tx
      .select({
        eraId: membershipEras.eraId,
        yearsText: membershipEras.yearsText,
        position: membershipEras.position,
      })
      .from(membershipEras)
      .where(
        and(eq(membershipEras.schoolId, schoolId), eq(membershipEras.membershipId, membershipId)),
      ),
  );
}

/**
 * Replace a membership's eras. Members may change their own; admins anyone's
 * in their school (RLS enforces both; the explicit check gives a clear answer).
 */
export async function setMembershipEras(
  userId: string,
  input: {
    schoolId: string;
    membershipId: string;
    eraIds: string[];
    yearsText: string | null;
    position: string | null;
  },
): Promise<{ ok: true } | Fail> {
  return withUser(userId, async (tx) => {
    const [target] = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.id, input.membershipId), eq(memberships.schoolId, input.schoolId)));
    if (!target) return { ok: false, error: "Member not found." };
    const isSelf = target.userId === userId;
    if (!isSelf) {
      const r = await first<{ ok: boolean }>(
        tx,
        sql`select (app.has_school_role(${input.schoolId}, '{admin}') or app.is_platform_admin()) as ok`,
      );
      if (!r?.ok) return { ok: false, error: "Only admins can change someone else's eras." };
    }
    const valid = input.eraIds.length
      ? await tx
          .select({ id: eras.id })
          .from(eras)
          .where(and(eq(eras.schoolId, input.schoolId), inArray(eras.id, input.eraIds)))
      : [];
    if (valid.length !== new Set(input.eraIds).size) return { ok: false, error: "Unknown era." };

    await tx.delete(membershipEras).where(eq(membershipEras.membershipId, input.membershipId));
    if (valid.length) {
      await tx.insert(membershipEras).values(
        valid.map((e) => ({
          schoolId: input.schoolId,
          membershipId: input.membershipId,
          eraId: e.id,
          yearsText: input.yearsText?.trim().slice(0, 100) || null,
          position: input.position?.trim().slice(0, 100) || null,
        })),
      );
    }
    if (!isSelf) {
      await tx.insert(auditLog).values({
        schoolId: input.schoolId,
        actorId: userId,
        action: "membership.eras_changed",
        targetType: "membership",
        targetId: input.membershipId,
        details: { eraIds: valid.map((e) => e.id) },
      });
    }
    return { ok: true };
  });
}

/**
 * Change a member's role or status. Admins: anything in their school.
 * Moderators: suspend or reinstate plain members only (enforced by RLS too).
 * A school always keeps at least one active admin, and nobody changes their
 * own role or status here (no accidental self-lockout).
 * Failures are short codes the page turns into messages.
 */
export async function updateMembership(
  userId: string,
  input: {
    schoolId: string;
    membershipId: string;
    role?: Role;
    status?: "active" | "suspended";
  },
): Promise<{ ok: true } | Fail> {
  return withUser(userId, async (tx) => {
    const [target] = await tx
      .select({ userId: memberships.userId, role: memberships.role, status: memberships.status })
      .from(memberships)
      .where(and(eq(memberships.id, input.membershipId), eq(memberships.schoolId, input.schoolId)))
      .for("update");
    if (!target) return { ok: false, error: "not-found" };
    if (target.userId === userId) return { ok: false, error: "self" };
    if (target.status === "pending") return { ok: false, error: "pending" };
    // Check rights up front: a change RLS refuses would otherwise surface as a
    // database error rather than a clear message.
    const rights = await first<{ admin: boolean; moderator: boolean }>(
      tx,
      sql`select (app.has_school_role(${input.schoolId}, '{admin}') or app.is_platform_admin()) as admin,
                 app.has_school_role(${input.schoolId}, '{moderator}') as moderator`,
    );
    if (!rights?.admin) {
      const roleChange = input.role !== undefined && input.role !== target.role;
      if (!rights?.moderator || roleChange || target.role !== "member") {
        return { ok: false, error: "not-allowed" };
      }
    }

    const losesAdmin =
      target.role === "admin" &&
      target.status === "active" &&
      ((input.role && input.role !== "admin") || input.status === "suspended");
    if (losesAdmin) {
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(memberships)
        .where(
          and(
            eq(memberships.schoolId, input.schoolId),
            eq(memberships.role, "admin"),
            eq(memberships.status, "active"),
          ),
        );
      if (n <= 1) return { ok: false, error: "last-admin" };
    }

    const patch: Partial<typeof memberships.$inferInsert> = {};
    if (input.role && input.role !== target.role) patch.role = input.role;
    if (input.status && input.status !== target.status) patch.status = input.status;
    if (Object.keys(patch).length === 0) return { ok: true };

    const updated = await tx
      .update(memberships)
      .set(patch)
      .where(eq(memberships.id, input.membershipId))
      .returning({ id: memberships.id });
    if (updated.length === 0) return { ok: false, error: "not-allowed" };

    await tx.insert(auditLog).values({
      schoolId: input.schoolId,
      actorId: userId,
      action: "membership.updated",
      targetType: "membership",
      targetId: input.membershipId,
      details: { from: { role: target.role, status: target.status }, to: patch },
    });
    return { ok: true };
  });
}
