/**
 * Cross-tenant ("cross-school") isolation suite.
 *
 * Two schools, A and B, each with members in different roles. Every test runs
 * queries as the restricted web-app role with a specific user set, exactly as
 * the app does, and asserts that Postgres itself refuses to show or change
 * anything the user should not reach. These tests do not go through the app's
 * own checks at all: they prove the database safety net holds on its own.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditLog,
  eras,
  invitations,
  joinRequests,
  mediaEras,
  mediaItems,
  membershipEras,
  memberships,
  schools,
  users,
} from "../src/server/db/schema";
import {
  appDb,
  as,
  closePools,
  expectDbError,
  invite,
  join,
  makeSchool,
  makeUser,
  ownerDb,
} from "./helpers";

let A: Awaited<ReturnType<typeof makeSchool>>;
let B: Awaited<ReturnType<typeof makeSchool>>;
let alice: { id: string }; // active member of A
let amy: { id: string }; // admin of A
let mo: { id: string }; // moderator of A
let carl: { id: string }; // PENDING in A
let sue: { id: string }; // SUSPENDED in A
let bob: { id: string }; // active member of B
let pat: { id: string }; // platform admin, no memberships
let nobody: { id: string }; // signed in, no memberships
let aliceMembership: { id: string };
let carlMembership: { id: string };
let bobMembership: { id: string };

beforeAll(async () => {
  A = await makeSchool("Hastings");
  B = await makeSchool("Doane");
  alice = await makeUser("Alice");
  amy = await makeUser("Amy");
  mo = await makeUser("Mo");
  carl = await makeUser("Carl");
  sue = await makeUser("Sue");
  bob = await makeUser("Bob");
  pat = await makeUser("Pat", { platformAdmin: true });
  nobody = await makeUser("Nobody");

  aliceMembership = await join(alice.id, A.school.id);
  await join(amy.id, A.school.id, "admin");
  await join(mo.id, A.school.id, "moderator");
  carlMembership = await join(carl.id, A.school.id, "member", "pending");
  await join(sue.id, A.school.id, "member", "suspended");
  bobMembership = await join(bob.id, B.school.id);

  await ownerDb.insert(membershipEras).values([
    { schoolId: A.school.id, membershipId: aliceMembership.id, eraId: A.era.id },
    { schoolId: B.school.id, membershipId: bobMembership.id, eraId: B.era.id },
  ]);
});

afterAll(closePools);

const eraIds = (rows: { id: string }[]) => rows.map((r) => r.id);

describe("no user context", () => {
  it("sees no tenant data at all (fails closed)", async () => {
    expect(await appDb.select().from(schools)).toEqual([]);
    expect(await appDb.select().from(eras)).toEqual([]);
    expect(await appDb.select().from(memberships)).toEqual([]);
    expect(await appDb.select().from(users)).toEqual([]);
    expect(await appDb.select().from(membershipEras)).toEqual([]);
  });

  it("forgets the user at the end of each transaction", async () => {
    await as(alice.id, async (tx) => {
      expect((await tx.select().from(eras)).length).toBeGreaterThan(0);
    });
    // Same pool, next transaction, no context: nothing visible.
    expect(await appDb.select().from(eras)).toEqual([]);
  });
});

describe("reading across schools", () => {
  it("a member of A sees A's eras and never B's", async () => {
    const rows = await as(alice.id, (tx) => tx.select().from(eras));
    expect(eraIds(rows)).toContain(A.era.id);
    expect(eraIds(rows)).not.toContain(B.era.id);
  });

  it("a member of B sees B's eras and never A's", async () => {
    const rows = await as(bob.id, (tx) => tx.select().from(eras));
    expect(eraIds(rows)).toEqual([B.era.id]);
  });

  it("asking for another school's era by ID returns nothing", async () => {
    const rows = await as(alice.id, (tx) => tx.select().from(eras).where(eq(eras.id, B.era.id)));
    expect(rows).toEqual([]);
  });

  it("memberships of another school are invisible", async () => {
    const rows = await as(alice.id, (tx) =>
      tx.select().from(memberships).where(eq(memberships.schoolId, B.school.id)),
    );
    expect(rows).toEqual([]);
  });

  it("users who only belong to another school are invisible", async () => {
    const rows = await as(alice.id, (tx) => tx.select().from(users).where(eq(users.id, bob.id)));
    expect(rows).toEqual([]);
  });

  it("membership eras of another school are invisible", async () => {
    const rows = await as(alice.id, (tx) => tx.select().from(membershipEras));
    expect(rows.every((r) => r.schoolId === A.school.id)).toBe(true);
    expect(rows.length).toBe(1);
  });

  it("raw SQL is filtered too (not just the ORM)", async () => {
    const res = await as(alice.id, (tx) =>
      tx.execute<{ n: number }>(
        sql`select count(*)::int as n from eras where school_id = ${B.school.id}`,
      ),
    );
    expect(res.rows[0].n).toBe(0);
  });
});

describe("membership status", () => {
  it("a pending member sees their own request but none of the school's content", async () => {
    const own = await as(carl.id, (tx) => tx.select().from(memberships));
    expect(own.map((m) => m.id)).toEqual([carlMembership.id]);
    expect(await as(carl.id, (tx) => tx.select().from(eras))).toEqual([]);
  });

  it("a suspended member sees none of the school's content", async () => {
    expect(await as(sue.id, (tx) => tx.select().from(eras))).toEqual([]);
  });

  it("a signed-in user with no membership sees no content", async () => {
    expect(await as(nobody.id, (tx) => tx.select().from(eras))).toEqual([]);
    expect(await as(nobody.id, (tx) => tx.select().from(memberships))).toEqual([]);
  });

  it("plain members do not see pending requests; moderators do", async () => {
    const forAlice = await as(alice.id, (tx) =>
      tx.select().from(memberships).where(eq(memberships.status, "pending")),
    );
    expect(forAlice).toEqual([]);
    const forMo = await as(mo.id, (tx) =>
      tx.select().from(memberships).where(eq(memberships.status, "pending")),
    );
    expect(forMo.map((m) => m.id)).toEqual([carlMembership.id]);
  });

  it("school names are visible to any signed-in user (for requesting to join)", async () => {
    const rows = await as(nobody.id, (tx) => tx.select({ id: schools.id }).from(schools));
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([A.school.id, B.school.id]));
  });
});

describe("writing across schools", () => {
  it("an admin of A cannot create an era in B", async () => {
    await expectDbError(
      as(amy.id, (tx) =>
        tx
          .insert(eras)
          .values({ schoolId: B.school.id, name: "Sneaky", startYear: 1990, endYear: 1991 }),
      ),
      /row-level security/,
    );
  });

  it("an admin of A can create an era in A", async () => {
    const [row] = await as(amy.id, (tx) =>
      tx
        .insert(eras)
        .values({
          schoolId: A.school.id,
          name: "Football 1982–1987",
          startYear: 1982,
          endYear: 1987,
        })
        .returning(),
    );
    expect(row.schoolId).toBe(A.school.id);
  });

  it("a plain member cannot create eras, even in their own school", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx
          .insert(eras)
          .values({ schoolId: A.school.id, name: "Mine", startYear: 1990, endYear: 1991 }),
      ),
      /row-level security/,
    );
  });

  it("an admin of A cannot move an A era into B", async () => {
    await expectDbError(
      as(amy.id, (tx) =>
        tx.update(eras).set({ schoolId: B.school.id }).where(eq(eras.id, A.era.id)),
      ),
      /row-level security/,
    );
  });

  it("updates and deletes of another school's rows silently affect nothing", async () => {
    const updated = await as(amy.id, (tx) =>
      tx.update(eras).set({ name: "Hacked" }).where(eq(eras.id, B.era.id)).returning(),
    );
    expect(updated).toEqual([]);
    const deleted = await as(amy.id, (tx) =>
      tx.delete(memberships).where(eq(memberships.id, bobMembership.id)).returning(),
    );
    expect(deleted).toEqual([]);
    const [still] = await ownerDb.select().from(eras).where(eq(eras.id, B.era.id));
    expect(still.name).not.toBe("Hacked");
  });

  it("the database refuses to link a membership in A to an era in B", async () => {
    // Even the owner (no RLS) cannot: composite foreign keys forbid it.
    await expectDbError(
      ownerDb.insert(membershipEras).values({
        schoolId: A.school.id,
        membershipId: aliceMembership.id,
        eraId: B.era.id,
      }),
      /foreign key/,
    );
    await expectDbError(
      ownerDb.insert(membershipEras).values({
        schoolId: B.school.id,
        membershipId: aliceMembership.id,
        eraId: B.era.id,
      }),
      /foreign key/,
    );
  });

  it("a user can request to join a school, but only as a pending plain member", async () => {
    const [req] = await as(nobody.id, (tx) =>
      tx.insert(memberships).values({ userId: nobody.id, schoolId: B.school.id }).returning(),
    );
    expect(req.status).toBe("pending");
    await expectDbError(
      as(nobody.id, (tx) =>
        tx
          .insert(memberships)
          .values({ userId: nobody.id, schoolId: A.school.id, status: "active" }),
      ),
      /row-level security/,
    );
    await expectDbError(
      as(nobody.id, (tx) =>
        tx.insert(memberships).values({ userId: nobody.id, schoolId: A.school.id, role: "admin" }),
      ),
      /row-level security/,
    );
  });

  it("a user cannot create a membership for someone else", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(memberships).values({ userId: nobody.id, schoolId: A.school.id }),
      ),
      /row-level security/,
    );
  });
});

describe("roles", () => {
  it("a member cannot promote themselves", async () => {
    const rows = await as(alice.id, (tx) =>
      tx
        .update(memberships)
        .set({ role: "admin" })
        .where(eq(memberships.id, aliceMembership.id))
        .returning(),
    );
    expect(rows).toEqual([]);
  });

  it("a moderator can approve a pending member", async () => {
    const [row] = await as(mo.id, (tx) =>
      tx
        .update(memberships)
        .set({ status: "active", approvedBy: mo.id, joinedAt: new Date() })
        .where(eq(memberships.id, carlMembership.id))
        .returning(),
    );
    expect(row.status).toBe("active");
  });

  it("a moderator cannot hand out roles", async () => {
    await expectDbError(
      as(mo.id, (tx) =>
        tx.update(memberships).set({ role: "admin" }).where(eq(memberships.id, aliceMembership.id)),
      ),
      /row-level security/,
    );
  });

  it("an admin can change roles within their own school only", async () => {
    const [row] = await as(amy.id, (tx) =>
      tx
        .update(memberships)
        .set({ role: "moderator" })
        .where(eq(memberships.id, aliceMembership.id))
        .returning(),
    );
    expect(row.role).toBe("moderator");
    const other = await as(amy.id, (tx) =>
      tx
        .update(memberships)
        .set({ role: "admin" })
        .where(eq(memberships.id, bobMembership.id))
        .returning(),
    );
    expect(other).toEqual([]);
  });

  it("nobody can make themselves a platform admin through the app role", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, alice.id)),
      ),
      /permission denied/,
    );
  });

  it("a user can edit their own display name, not someone else's", async () => {
    const mine = await as(alice.id, (tx) =>
      tx.update(users).set({ displayName: "Alice M." }).where(eq(users.id, alice.id)).returning(),
    );
    expect(mine[0].displayName).toBe("Alice M.");
    const theirs = await as(alice.id, (tx) =>
      tx.update(users).set({ displayName: "Gotcha" }).where(eq(users.id, amy.id)).returning(),
    );
    expect(theirs).toEqual([]);
  });

  it("the platform admin can see every school's content", async () => {
    const rows = await as(pat.id, (tx) => tx.select().from(eras));
    expect(eraIds(rows)).toEqual(expect.arrayContaining([A.era.id, B.era.id]));
  });
});

describe("audit log", () => {
  it("records actions as yourself only, in your own school only", async () => {
    await as(amy.id, (tx) =>
      tx.insert(auditLog).values({ schoolId: A.school.id, actorId: amy.id, action: "era.created" }),
    );
    await expectDbError(
      as(amy.id, (tx) =>
        tx.insert(auditLog).values({ schoolId: A.school.id, actorId: alice.id, action: "forged" }),
      ),
      /row-level security/,
    );
    await expectDbError(
      as(amy.id, (tx) =>
        tx.insert(auditLog).values({ schoolId: B.school.id, actorId: amy.id, action: "cross" }),
      ),
      /row-level security/,
    );
  });

  it("is append-only for the app", async () => {
    await expectDbError(
      as(amy.id, (tx) =>
        tx.update(auditLog).set({ action: "edited" }).where(eq(auditLog.schoolId, A.school.id)),
      ),
      /permission denied/,
    );
    await expectDbError(
      as(amy.id, (tx) => tx.delete(auditLog).where(eq(auditLog.schoolId, A.school.id))),
      /permission denied/,
    );
  });

  it("is readable by school admins and moderators, not plain members or other schools", async () => {
    const forAmy = await as(amy.id, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.schoolId, A.school.id)),
    );
    expect(forAmy.length).toBeGreaterThan(0);
    const forBob = await as(bob.id, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.schoolId, A.school.id)),
    );
    expect(forBob).toEqual([]);
    const forCarl = await as(carl.id, (tx) =>
      tx
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.schoolId, A.school.id))),
    );
    expect(forCarl).toEqual([]);
  });
});

describe("invitations across schools", () => {
  it("an admin of A cannot create an invitation in B, even naming themselves", async () => {
    await expectDbError(invite(amy.id, B.school.id), /row-level security/);
  });

  it("nobody can create an invitation in someone else's name", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(invitations).values({
          schoolId: A.school.id,
          channel: "share_link",
          invitedBy: amy.id,
          tokenHash: `forged-${Math.random()}`,
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ),
      /row-level security/,
    );
  });

  it("an invitation cannot be created already accepted, or with a long life", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(invitations).values({
          schoolId: A.school.id,
          channel: "share_link",
          invitedBy: alice.id,
          tokenHash: `pre-accepted-${Math.random()}`,
          status: "accepted",
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ),
      /row-level security/,
    );
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(invitations).values({
          schoolId: A.school.id,
          channel: "share_link",
          invitedBy: alice.id,
          tokenHash: `long-${Math.random()}`,
          expiresAt: new Date(Date.now() + 365 * 86_400_000),
        }),
      ),
      /row-level security/,
    );
  });

  it("pending and suspended members cannot invite", async () => {
    // Fresh users: earlier tests approve Carl.
    const pending = await makeUser("PendingInviter");
    const suspended = await makeUser("SuspendedInviter");
    await join(pending.id, A.school.id, "member", "pending");
    await join(suspended.id, A.school.id, "member", "suspended");
    await expectDbError(invite(pending.id, A.school.id), /row-level security/);
    await expectDbError(invite(suspended.id, A.school.id), /row-level security/);
  });

  it("an invitation cannot point at another school's era", async () => {
    await expectDbError(invite(alice.id, A.school.id, { eraId: B.era.id }), /foreign key/);
  });

  it("invitations are visible to their sender and A's moderators, never to B", async () => {
    const inv = await invite(alice.id, A.school.id);
    const seen = async (userId: string) =>
      (await as(userId, (tx) => tx.select().from(invitations).where(eq(invitations.id, inv.id))))
        .length;
    expect(await seen(alice.id)).toBe(1);
    expect(await seen(mo.id)).toBe(1);
    expect(await seen(amy.id)).toBe(1);
    expect(await seen(bob.id)).toBe(0);
    expect(await seen(nobody.id)).toBe(0);
    expect(await seen(carl.id)).toBe(0);
    // Another plain member of A does not see Alice's invitations.
    const other = await makeUser("Other");
    await join(other.id, A.school.id);
    expect(await seen(other.id)).toBe(0);
  });

  it("revoking is the only change the app can make, and not across schools", async () => {
    const inv = await invite(alice.id, A.school.id);
    // Bob (school B) cannot revoke it: zero rows.
    const byBob = await as(bob.id, (tx) =>
      tx
        .update(invitations)
        .set({ status: "revoked", revokedBy: bob.id, revokedAt: new Date() })
        .where(eq(invitations.id, inv.id))
        .returning(),
    );
    expect(byBob).toEqual([]);
    // Nobody can mark it accepted or extend it.
    await expectDbError(
      as(alice.id, (tx) =>
        tx.update(invitations).set({ status: "accepted" }).where(eq(invitations.id, inv.id)),
      ),
      /row-level security/,
    );
    await expectDbError(
      as(amy.id, (tx) =>
        tx
          .update(invitations)
          .set({ expiresAt: new Date(Date.now() + 365 * 86_400_000) })
          .where(eq(invitations.id, inv.id)),
      ),
      /permission denied/,
    );
    // The sender can revoke it, as themselves.
    const byAlice = await as(alice.id, (tx) =>
      tx
        .update(invitations)
        .set({ status: "revoked", revokedBy: alice.id, revokedAt: new Date() })
        .where(eq(invitations.id, inv.id))
        .returning(),
    );
    expect(byAlice).toHaveLength(1);
    // And once revoked it cannot be brought back.
    const revived = await as(alice.id, (tx) =>
      tx
        .update(invitations)
        .set({ status: "revoked", revokedBy: alice.id })
        .where(eq(invitations.id, inv.id))
        .returning(),
    );
    expect(revived).toEqual([]);
  });

  it("the app role cannot delete invitations", async () => {
    const inv = await invite(alice.id, A.school.id);
    await expectDbError(
      as(amy.id, (tx) => tx.delete(invitations).where(eq(invitations.id, inv.id))),
      /permission denied/,
    );
  });
});

describe("join requests across schools", () => {
  async function requestJoin(userId: string, schoolId: string, eraId: string | null = null) {
    const res = await as(userId, (tx) =>
      tx.execute<{ outcome: string; request_id: string | null }>(
        sql`select * from app.request_to_join(${schoolId}, ${eraId}, ${null}, ${null}, ${null})`,
      ),
    );
    return res.rows[0];
  }

  it("a join request cannot claim another school's era", async () => {
    const dana = await makeUser("Dana");
    await expectDbError(requestJoin(dana.id, A.school.id, B.era.id), /foreign key/);
  });

  it("requests are visible to the requester and that school's moderators only", async () => {
    const erin = await makeUser("Erin");
    const r = await requestJoin(erin.id, A.school.id);
    expect(r.outcome).toBe("requested");
    const seen = async (userId: string) =>
      (
        await as(userId, (tx) =>
          tx.select().from(joinRequests).where(eq(joinRequests.id, r.request_id!)),
        )
      ).length;
    expect(await seen(erin.id)).toBe(1);
    expect(await seen(mo.id)).toBe(1);
    expect(await seen(amy.id)).toBe(1);
    // A plain member of A (fresh: earlier tests change Alice's role).
    const plain = await makeUser("PlainA");
    await join(plain.id, A.school.id);
    expect(await seen(plain.id)).toBe(0);
    expect(await seen(bob.id)).toBe(0);
  });

  it("an admin of B cannot decide a request for A", async () => {
    const fay = await makeUser("Fay");
    const r = await requestJoin(fay.id, A.school.id);
    const bAdmin = await makeUser("BAdmin");
    await join(bAdmin.id, B.school.id, "admin");
    const res = await as(bAdmin.id, (tx) =>
      tx.execute<{ outcome: string }>(
        sql`select app.decide_join_request(${r.request_id}, true, ${null}, ${null}) as outcome`,
      ),
    );
    expect(res.rows[0].outcome).toBe("not_found");
    const [m] = await ownerDb
      .select()
      .from(memberships)
      .where(and(eq(memberships.userId, fay.id), eq(memberships.schoolId, A.school.id)));
    expect(m.status).toBe("pending");
  });

  it("the app role cannot write join requests directly", async () => {
    await expectDbError(
      as(nobody.id, (tx) =>
        tx.insert(joinRequests).values({ schoolId: A.school.id, userId: nobody.id }),
      ),
      /permission denied/,
    );
  });
});

describe("photos and videos across schools", () => {
  // Rows are arranged with the owner connection, the way the worker leaves them.
  async function media(
    schoolId: string,
    uploaderId: string,
    status: "uploading" | "processing" | "ready" | "failed" | "removed" = "ready",
  ) {
    const id = randomUUID();
    const [m] = await ownerDb
      .insert(mediaItems)
      .values({
        id,
        schoolId,
        uploaderId,
        kind: "photo",
        status,
        originalKey: `schools/${schoolId}/media/${id}/original`,
        originalFilename: "team.jpg",
        contentType: "image/jpeg",
        sizeBytes: 1234,
      })
      .returning();
    return m;
  }
  const newUpload = (schoolId: string, uploaderId: string, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    return {
      id,
      schoolId,
      uploaderId,
      kind: "photo" as const,
      originalKey: `schools/${schoolId}/media/${id}/original`,
      originalFilename: "x.jpg",
      contentType: "image/jpeg",
      sizeBytes: 10,
      ...over,
    };
  };
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  // Fresh users: earlier tests in this file change Alice's role and approve Carl.
  let alice: { id: string }; // plain member of A, uploads
  let carl: { id: string }; // pending in A
  let sue: { id: string }; // suspended in A
  let aReady: { id: string };
  let aAlicesUpload: { id: string };
  let aRemoved: { id: string };
  let bReady: { id: string };

  beforeAll(async () => {
    alice = await makeUser("Ada");
    carl = await makeUser("Cy");
    sue = await makeUser("Sy");
    await join(alice.id, A.school.id);
    await join(carl.id, A.school.id, "member", "pending");
    await join(sue.id, A.school.id, "member", "suspended");
    aReady = await media(A.school.id, alice.id);
    aAlicesUpload = await media(A.school.id, alice.id, "processing");
    aRemoved = await media(A.school.id, alice.id, "removed");
    bReady = await media(B.school.id, bob.id);
    await ownerDb.insert(mediaEras).values([
      { schoolId: A.school.id, mediaId: aReady.id, eraId: A.era.id },
      { schoolId: B.school.id, mediaId: bReady.id, eraId: B.era.id },
    ]);
  });

  it("no user context sees no media", async () => {
    expect(await appDb.select().from(mediaItems)).toEqual([]);
    expect(await appDb.select().from(mediaEras)).toEqual([]);
  });

  it("a member of B never sees A's media, even by ID; and the reverse", async () => {
    const bobSees = await as(bob.id, (tx) => tx.select().from(mediaItems));
    expect(ids(bobSees)).toEqual([bReady.id]);
    expect(
      await as(bob.id, (tx) => tx.select().from(mediaItems).where(eq(mediaItems.id, aReady.id))),
    ).toEqual([]);
    expect(ids(await as(alice.id, (tx) => tx.select().from(mediaItems)))).not.toContain(bReady.id);
    const bobEras = await as(bob.id, (tx) => tx.select().from(mediaEras));
    expect(bobEras.map((e) => e.mediaId)).toEqual([bReady.id]);
  });

  it("members see ready items; unfinished ones only their uploader and moderators; removed ones only moderators", async () => {
    const amySees = ids(await as(mo.id, (tx) => tx.select().from(mediaItems)));
    expect(amySees).toEqual(expect.arrayContaining([aReady.id, aAlicesUpload.id, aRemoved.id]));
    const aliceSees = ids(await as(alice.id, (tx) => tx.select().from(mediaItems)));
    expect(aliceSees).toEqual(expect.arrayContaining([aReady.id, aAlicesUpload.id]));
    expect(aliceSees).not.toContain(aRemoved.id);
    const otherMember = await makeUser("Otto");
    await join(otherMember.id, A.school.id);
    const ottoSees = ids(await as(otherMember.id, (tx) => tx.select().from(mediaItems)));
    expect(ottoSees).toContain(aReady.id);
    expect(ottoSees).not.toContain(aAlicesUpload.id);
  });

  it("pending, suspended and outside users see no media", async () => {
    for (const u of [carl, sue, nobody]) {
      expect(await as(u.id, (tx) => tx.select().from(mediaItems))).toEqual([]);
    }
  });

  it("nobody can upload into another school, as someone else, or as pending/suspended", async () => {
    await expectDbError(
      as(bob.id, (tx) => tx.insert(mediaItems).values(newUpload(A.school.id, bob.id))),
      /row-level security/,
    );
    await expectDbError(
      as(alice.id, (tx) => tx.insert(mediaItems).values(newUpload(A.school.id, amy.id))),
      /row-level security/,
    );
    for (const u of [carl, sue]) {
      await expectDbError(
        as(u.id, (tx) => tx.insert(mediaItems).values(newUpload(A.school.id, u.id))),
        /row-level security/,
      );
    }
  });

  it("an upload cannot arrive already processed or pointing at another school's files", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(mediaItems).values(newUpload(A.school.id, alice.id, { status: "ready" })),
      ),
      /row-level security/,
    );
    const id = randomUUID();
    await expectDbError(
      as(alice.id, (tx) =>
        tx
          .insert(mediaItems)
          .values(
            newUpload(A.school.id, alice.id, { thumbKey: `schools/${A.school.id}/media/${id}/t` }),
          ),
      ),
      /row-level security/,
    );
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(mediaItems).values(
          newUpload(A.school.id, alice.id, {
            id,
            originalKey: `schools/${B.school.id}/media/${bReady.id}/original`,
          }),
        ),
      ),
      /media_items_original_key/,
    );
    // Even the owner connection cannot point a key outside the item's folder.
    await expectDbError(
      ownerDb
        .update(mediaItems)
        .set({ thumbKey: `schools/${B.school.id}/media/${bReady.id}/thumb.webp` })
        .where(eq(mediaItems.id, aReady.id)),
      /media_items_derived_keys/,
    );
  });

  it("the app cannot change file pointers, status or uploader; nor delete rows", async () => {
    for (const set of [
      { thumbKey: `schools/${A.school.id}/media/${aReady.id}/x` },
      { muxPlaybackId: "stolen" },
      { status: "ready" as const },
      { uploaderId: amy.id },
      { schoolId: B.school.id },
    ]) {
      await expectDbError(
        as(alice.id, (tx) => tx.update(mediaItems).set(set).where(eq(mediaItems.id, aReady.id))),
        /permission denied/,
      );
    }
    await expectDbError(
      as(amy.id, (tx) => tx.delete(mediaItems).where(eq(mediaItems.id, aReady.id))),
      /permission denied/,
    );
  });

  it("an admin of A cannot edit, tag or remove B's media", async () => {
    const edited = await as(amy.id, (tx) =>
      tx.update(mediaItems).set({ caption: "x" }).where(eq(mediaItems.id, bReady.id)).returning(),
    );
    expect(edited).toEqual([]);
    await expectDbError(
      as(amy.id, (tx) =>
        tx.insert(mediaEras).values({ schoolId: B.school.id, mediaId: bReady.id, eraId: B.era.id }),
      ),
      /row-level security/,
    );
    const removed = await as(amy.id, (tx) =>
      tx.execute(sql`select app.remove_media(${bReady.id}, 'x') as outcome`),
    );
    expect(removed.rows[0]).toEqual({ outcome: "not_found" });
    const finished = await as(amy.id, (tx) =>
      tx.execute(sql`select app.finish_upload(${bReady.id}, 10) as outcome`),
    );
    expect(finished.rows[0]).toEqual({ outcome: "not_found" });
  });

  it("a photo cannot be tagged with another school's era", async () => {
    await expectDbError(
      as(alice.id, (tx) =>
        tx.insert(mediaEras).values({ schoolId: A.school.id, mediaId: aReady.id, eraId: B.era.id }),
      ),
      /media_eras_era_fk/,
    );
    await expectDbError(
      ownerDb
        .insert(mediaEras)
        .values({ schoolId: B.school.id, mediaId: aReady.id, eraId: B.era.id }),
      /media_eras_media_fk/,
    );
  });

  it("plain members cannot edit or remove other members' media; moderators can", async () => {
    const otherMember = await makeUser("Olga");
    await join(otherMember.id, A.school.id);
    const edited = await as(otherMember.id, (tx) =>
      tx
        .update(mediaItems)
        .set({ caption: "mine now" })
        .where(eq(mediaItems.id, aReady.id))
        .returning(),
    );
    expect(edited).toEqual([]);
    const res = await as(otherMember.id, (tx) =>
      tx.execute(sql`select app.remove_media(${aReady.id}, null) as outcome`),
    );
    expect(res.rows[0]).toEqual({ outcome: "not_found" });
    const byMod = await as(mo.id, (tx) =>
      tx
        .update(mediaItems)
        .set({ caption: "Fixed caption" })
        .where(eq(mediaItems.id, aReady.id))
        .returning(),
    );
    expect(byMod).toHaveLength(1);
  });

  it("finishing an upload works only for its own uploader", async () => {
    const up = await media(A.school.id, alice.id, "uploading");
    const asMo = await as(mo.id, (tx) =>
      tx.execute(sql`select app.finish_upload(${up.id}, 10) as outcome`),
    );
    expect(asMo.rows[0]).toEqual({ outcome: "not_found" });
    const asAlice = await as(alice.id, (tx) =>
      tx.execute(sql`select app.finish_upload(${up.id}, 10) as outcome`),
    );
    expect(asAlice.rows[0]).toEqual({ outcome: "processing" });
  });

  it("seeing who uploaded something never reveals users of another school", async () => {
    const visible = await as(bob.id, (tx) => tx.select({ id: users.id }).from(users));
    expect(ids(visible)).not.toContain(alice.id);
  });
});
