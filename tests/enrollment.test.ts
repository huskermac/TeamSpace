/**
 * Enrollment rules: accepting invitations, requesting to join, approving and
 * declining, and the emails the worker sends for each. Runs as the restricted
 * app role, the same way the web app does.
 */
process.env.INVITE_LINK_SECRET ??= "test-invite-link-secret-0123456789abcdef";

import pino from "pino";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditLog,
  invitations,
  joinRequests,
  membershipEras,
  memberships,
  schools,
} from "../src/server/db/schema";
import { memoryTransport } from "../src/server/email";
import { hashToken, inviteToken, isWellFormedToken } from "../src/server/enrollment/tokens";
import { handlers, type HandlerContext } from "../src/worker/handlers";
import {
  appDb,
  as,
  closePools,
  invite,
  join,
  makeSchool,
  makeUser,
  ownerDb,
  TEST_INVITE_SECRET,
} from "./helpers";

afterAll(closePools);

let A: Awaited<ReturnType<typeof makeSchool>>;
let B: Awaited<ReturnType<typeof makeSchool>>;
let admin: { id: string };
let mod: { id: string };
let member: { id: string };
let bAdmin: { id: string };

beforeAll(async () => {
  expect(process.env.INVITE_LINK_SECRET).toBe(TEST_INVITE_SECRET);
  A = await makeSchool("Hastings");
  B = await makeSchool("Doane");
  admin = await makeUser("Admin");
  mod = await makeUser("Mod");
  member = await makeUser("Member");
  bAdmin = await makeUser("BAdmin");
  await join(admin.id, A.school.id, "admin");
  await join(mod.id, A.school.id, "moderator");
  await join(member.id, A.school.id);
  await join(bAdmin.id, B.school.id, "admin");
});

async function accept(userId: string, tokenHash: string) {
  const res = await as(userId, (tx) =>
    tx.execute<{ outcome: string; school_slug: string | null }>(
      sql`select * from app.accept_invitation(${tokenHash})`,
    ),
  );
  return res.rows[0];
}

async function preview(tokenHash: string) {
  // No user set: the preview works for someone who has not signed in yet.
  const res = await appDb.execute<{ school_name: string; state: string; era_name: string | null }>(
    sql`select * from app.invitation_preview(${tokenHash})`,
  );
  return res.rows[0];
}

async function membershipOf(userId: string, schoolId: string) {
  const [m] = await ownerDb
    .select()
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.schoolId, schoolId)));
  return m;
}

async function requestJoin(userId: string, schoolId: string, eraId: string | null = null) {
  const res = await as(userId, (tx) =>
    tx.execute<{ outcome: string; request_id: string | null }>(
      sql`select * from app.request_to_join(${schoolId}, ${eraId}, ${"1977–1980"}, ${"Linebacker"}, ${"Played for Coach X"})`,
    ),
  );
  return res.rows[0];
}

async function decide(
  userId: string,
  requestId: string,
  approve: boolean,
  eraId: string | null = null,
) {
  const res = await as(userId, (tx) =>
    tx.execute<{ outcome: string }>(
      sql`select app.decide_join_request(${requestId}, ${approve}, ${eraId}, ${"note"}) as outcome`,
    ),
  );
  return res.rows[0].outcome;
}

describe("invitation tokens", () => {
  it("are derived from the invitation ID and secret, 43 URL-safe characters", () => {
    const id = "0b9f6c1e-8a43-4a52-9a3e-1f2d3c4b5a69";
    const t = inviteToken(id);
    expect(isWellFormedToken(t)).toBe(true);
    expect(inviteToken(id)).toBe(t);
    expect(inviteToken(id, "another-secret-another-secret-another")).not.toBe(t);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedToken("../../etc/passwd")).toBe(false);
  });
});

describe("accepting an invitation", () => {
  it("shows a preview without sign-in, and nothing for an unknown token", async () => {
    const inv = await invite(member.id, A.school.id, { eraId: A.era.id });
    const p = await preview(inv.tokenHash);
    expect(p.school_name).toBe(A.school.name);
    expect(p.era_name).toBe(A.era.name);
    expect(p.state).toBe("pending");
    expect(await preview(hashToken("x".repeat(43)))).toBeUndefined();
  });

  it("makes a new person an active member in the invited era, once", async () => {
    const inv = await invite(member.id, A.school.id, {
      eraId: A.era.id,
      email: "gus@example.test",
    });
    const gus = await makeUser("Gus");
    expect(await accept(gus.id, inv.tokenHash)).toEqual({
      outcome: "joined",
      school_slug: A.school.slug,
    });
    const m = await membershipOf(gus.id, A.school.id);
    expect(m).toMatchObject({ status: "active", role: "member", approvedBy: member.id });
    const links = await ownerDb
      .select()
      .from(membershipEras)
      .where(eq(membershipEras.membershipId, m.id));
    expect(links.map((l) => l.eraId)).toEqual([A.era.id]);

    // The same person again: harmless.
    expect((await accept(gus.id, inv.tokenHash)).outcome).toBe("already_member");
    // Someone else with the forwarded link: refused.
    const hal = await makeUser("Hal");
    expect((await accept(hal.id, inv.tokenHash)).outcome).toBe("used");
    expect(await membershipOf(hal.id, A.school.id)).toBeUndefined();
    expect((await preview(inv.tokenHash)).state).toBe("accepted");

    // Recorded, including that Gus signed in with the invited address.
    const [entry] = await ownerDb
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "invitation.accepted"), eq(auditLog.targetId, inv.id)));
    expect(entry.details).toMatchObject({ outcome: "joined", emailMatches: true });
  });

  it("refuses expired and revoked invitations", async () => {
    const expired = await invite(member.id, A.school.id);
    await ownerDb
      .update(invitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitations.id, expired.id));
    const ivy = await makeUser("Ivy");
    expect((await accept(ivy.id, expired.tokenHash)).outcome).toBe("expired");
    expect((await preview(expired.tokenHash)).state).toBe("expired");

    const revoked = await invite(member.id, A.school.id);
    await as(member.id, (tx) =>
      tx
        .update(invitations)
        .set({ status: "revoked", revokedBy: member.id, revokedAt: new Date() })
        .where(eq(invitations.id, revoked.id)),
    );
    expect((await accept(ivy.id, revoked.tokenHash)).outcome).toBe("revoked");
    expect(await membershipOf(ivy.id, A.school.id)).toBeUndefined();
  });

  it("stops working when the sender is suspended", async () => {
    const sender = await makeUser("Sender");
    const senderMembership = await join(sender.id, A.school.id);
    const inv = await invite(sender.id, A.school.id);
    await ownerDb
      .update(memberships)
      .set({ status: "suspended" })
      .where(eq(memberships.id, senderMembership.id));
    const jay = await makeUser("Jay");
    expect((await accept(jay.id, inv.tokenHash)).outcome).toBe("revoked");
  });

  it("does not lift a suspension, and leaves the invitation unused", async () => {
    const kim = await makeUser("Kim");
    await join(kim.id, A.school.id, "member", "suspended");
    const inv = await invite(admin.id, A.school.id);
    expect((await accept(kim.id, inv.tokenHash)).outcome).toBe("suspended");
    expect((await membershipOf(kim.id, A.school.id)).status).toBe("suspended");
    expect((await preview(inv.tokenHash)).state).toBe("pending");
  });

  it("settles an open request to join", async () => {
    const lee = await makeUser("Lee");
    const r = await requestJoin(lee.id, A.school.id);
    const inv = await invite(member.id, A.school.id);
    expect((await accept(lee.id, inv.tokenHash)).outcome).toBe("joined");
    expect((await membershipOf(lee.id, A.school.id)).status).toBe("active");
    const [req] = await ownerDb
      .select()
      .from(joinRequests)
      .where(eq(joinRequests.id, r.request_id!));
    expect(req.status).toBe("approved");
  });

  it("respects a school that lets only moderators invite", async () => {
    const C = await makeSchool("Kearney");
    const plain = await makeUser("Plain");
    const cmod = await makeUser("CMod");
    await join(plain.id, C.school.id);
    await join(cmod.id, C.school.id, "moderator");
    await ownerDb
      .update(schools)
      .set({ settings: { whoCanInvite: "moderators" } })
      .where(eq(schools.id, C.school.id));
    await expect(invite(plain.id, C.school.id)).rejects.toThrow();
    await expect(invite(cmod.id, C.school.id)).resolves.toBeTruthy();
  });
});

describe("requesting to join", () => {
  it("creates a pending membership and a request; a second request is refused", async () => {
    const max = await makeUser("Max");
    const r = await requestJoin(max.id, A.school.id, A.era.id);
    expect(r.outcome).toBe("requested");
    expect((await membershipOf(max.id, A.school.id)).status).toBe("pending");
    expect((await requestJoin(max.id, A.school.id)).outcome).toBe("already_pending");
    // Pending: still sees none of the school's content.
    const visibleEras = await as(max.id, (tx) =>
      tx.execute(sql`select id from eras where school_id = ${A.school.id}`),
    );
    expect(visibleEras.rows).toEqual([]);
  });

  it("active members cannot request again", async () => {
    expect((await requestJoin(member.id, A.school.id)).outcome).toBe("already_member");
  });

  it("lists a school's eras for someone who is not a member yet", async () => {
    const ned = await makeUser("Ned");
    const res = await as(ned.id, (tx) =>
      tx.execute<{ era_id: string }>(sql`select * from app.join_options(${A.school.slug})`),
    );
    expect(res.rows.map((r) => r.era_id)).toEqual([A.era.id]);
    // Signed out: nothing.
    const anon = await appDb.execute(sql`select * from app.join_options(${A.school.slug})`);
    expect(anon.rows).toEqual([]);
  });

  it("a moderator approves: active member, era recorded, decision logged", async () => {
    const oli = await makeUser("Oli");
    const r = await requestJoin(oli.id, A.school.id, A.era.id);
    expect(await decide(mod.id, r.request_id!, true)).toBe("approved");
    const m = await membershipOf(oli.id, A.school.id);
    expect(m).toMatchObject({ status: "active", role: "member", approvedBy: mod.id });
    const [link] = await ownerDb
      .select()
      .from(membershipEras)
      .where(eq(membershipEras.membershipId, m.id));
    expect(link).toMatchObject({ eraId: A.era.id, yearsText: "1977–1980", position: "Linebacker" });
    expect(await decide(mod.id, r.request_id!, false)).toBe("already_decided");
  });

  it("a moderator can correct the era when approving", async () => {
    const [era2] = await ownerDb
      .insert((await import("../src/server/db/schema")).eras)
      .values({ schoolId: A.school.id, name: "Football 1982–1987", startYear: 1982, endYear: 1987 })
      .returning();
    const pam = await makeUser("Pam");
    const r = await requestJoin(pam.id, A.school.id, A.era.id);
    expect(await decide(admin.id, r.request_id!, true, era2.id)).toBe("approved");
    const m = await membershipOf(pam.id, A.school.id);
    const links = await ownerDb
      .select()
      .from(membershipEras)
      .where(eq(membershipEras.membershipId, m.id));
    expect(links.map((l) => l.eraId)).toEqual([era2.id]);
  });

  it("declining removes the pending membership and allows a later request", async () => {
    const quinn = await makeUser("Quinn");
    const r = await requestJoin(quinn.id, A.school.id);
    expect(await decide(mod.id, r.request_id!, false)).toBe("declined");
    expect(await membershipOf(quinn.id, A.school.id)).toBeUndefined();
    // The moderator still sees who asked.
    const names = await as(mod.id, (tx) =>
      tx.execute<{ display_name: string }>(
        sql`select display_name from users where id = ${quinn.id}`,
      ),
    );
    expect(names.rows).toEqual([{ display_name: "Quinn" }]);
    expect((await requestJoin(quinn.id, A.school.id)).outcome).toBe("requested");
  });

  it("plain members cannot decide requests", async () => {
    const rex = await makeUser("Rex");
    const r = await requestJoin(rex.id, A.school.id);
    expect(await decide(member.id, r.request_id!, true)).toBe("not_found");
    expect((await membershipOf(rex.id, A.school.id)).status).toBe("pending");
  });
});

describe("enrollment emails (worker)", () => {
  function ctx() {
    const email = memoryTransport();
    const c: HandlerContext = {
      db: ownerDb,
      log: pino({ level: "silent" }),
      jobId: "test",
      email,
      finalAttempt: false,
      enqueue: async () => null,
    };
    return { c, email };
  }

  it("emails an invitation link that works, once", async () => {
    const inv = await invite(member.id, A.school.id, {
      email: "sam@example.test",
      eraId: A.era.id,
    });
    const { c, email } = ctx();
    await handlers["invitations.send-email"](
      { invitationId: inv.id, baseUrl: "https://teamspace.example" },
      c,
    );
    expect(email.sent).toHaveLength(1);
    const msg = email.sent[0];
    expect(msg.to).toEqual(["sam@example.test"]);
    expect(msg.text).toContain(`https://teamspace.example/invite/${inv.token}`);
    expect(msg.html).toContain(A.school.name);
    expect(msg.idempotencyKey).toBe(`invitation/${inv.id}`);
    const [row] = await ownerDb.select().from(invitations).where(eq(invitations.id, inv.id));
    expect(row.sentAt).not.toBeNull();

    // A retry of the same job does not send it again.
    await handlers["invitations.send-email"](
      { invitationId: inv.id, baseUrl: "https://teamspace.example" },
      c,
    );
    expect(email.sent).toHaveLength(1);
  });

  it("does not email a revoked invitation", async () => {
    const inv = await invite(member.id, A.school.id, { email: "tom@example.test" });
    await ownerDb.update(invitations).set({ status: "revoked" }).where(eq(invitations.id, inv.id));
    const { c, email } = ctx();
    await handlers["invitations.send-email"]({ invitationId: inv.id, baseUrl: "http://x.test" }, c);
    expect(email.sent).toEqual([]);
  });

  it("tells that school's moderators and admins about a request, nobody else", async () => {
    const uma = await makeUser("Uma");
    const r = await requestJoin(uma.id, A.school.id, A.era.id);
    const { c, email } = ctx();
    await handlers["join-requests.notify-moderators"](
      { requestId: r.request_id!, baseUrl: "http://x.test" },
      c,
    );
    const recipients = email.sent.flatMap((m) => m.to).sort();
    expect(recipients).toEqual(["admin@example.test", "mod@example.test"]);
    expect(email.sent[0].text).toContain("Linebacker");
    expect(email.sent[0].text).toContain(`http://x.test/s/${A.school.slug}/manage`);
  });

  it("tells the requester the decision", async () => {
    const vic = await makeUser("Vic");
    const r = await requestJoin(vic.id, A.school.id);
    await decide(mod.id, r.request_id!, true);
    const { c, email } = ctx();
    await handlers["join-requests.notify-decision"](
      { requestId: r.request_id!, baseUrl: "http://x.test" },
      c,
    );
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0].to).toEqual(["vic@example.test"]);
    expect(email.sent[0].subject).toContain("Welcome");
  });
});
