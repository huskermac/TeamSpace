/**
 * School and membership queries for pages.
 *
 * Every function here runs inside withUser(), so Row-Level Security limits
 * results to what the user may see. On top of that, the application layer
 * checks for an ACTIVE membership before showing a school at all (defense in
 * depth: two independent checks must both fail before data leaks).
 */
import "server-only";
import { and, asc, eq } from "drizzle-orm";
import { withUser } from "../db";
import { eras, membershipEras, memberships, schools, users } from "../db/schema";

export async function listMyMemberships(userId: string) {
  return withUser(userId, (tx) =>
    tx
      .select({
        schoolId: schools.id,
        schoolName: schools.name,
        schoolSlug: schools.slug,
        role: memberships.role,
        status: memberships.status,
      })
      .from(memberships)
      .innerJoin(schools, eq(schools.id, memberships.schoolId))
      .where(eq(memberships.userId, userId))
      .orderBy(asc(schools.name)),
  );
}

/** A school's overview, or null if the user is not an active member of it. */
export async function getSchoolOverview(userId: string, slug: string) {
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

    const schoolEras = await tx
      .select()
      .from(eras)
      .where(eq(eras.schoolId, row.school.id))
      .orderBy(asc(eras.startYear), asc(eras.name));

    const members = await tx
      .select({
        userId: users.id,
        membershipId: memberships.id,
        displayName: users.displayName,
        role: memberships.role,
        joinedAt: memberships.joinedAt,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.schoolId, row.school.id), eq(memberships.status, "active")))
      .orderBy(asc(users.displayName));

    const memberEras = await tx
      .select({ membershipId: membershipEras.membershipId, eraId: membershipEras.eraId })
      .from(membershipEras)
      .where(eq(membershipEras.schoolId, row.school.id));

    return {
      school: row.school,
      membership: row.membership,
      eras: schoolEras,
      members,
      memberEras,
    };
  });
}
