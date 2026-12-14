/**
 * Cross-tenant ("cross-school") isolation suite.
 *
 * Two schools, A and B, each with members in different roles. Every test runs
 * queries as the restricted web-app role with a specific user set, exactly as
 * the app does, and asserts that Postgres itself refuses to show or change
 * anything the user should not reach. These tests do not go through the app's
 * own checks at all: they prove the database safety net holds on its own.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditLog,
  eras,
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
