/**
 * System-level setup actions. These run on the owner connection (no RLS) and
 * are only called from the worker or from admin scripts, never from a page.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db";
import { auditLog, eras, memberships, schools, users } from "../db/schema";

export const FIRST_SCHOOL = { name: "Hastings College", slug: "hastings" };
export const FIRST_ERA = { name: "Football 1976–1981", startYear: 1976, endYear: 1981 };

/** Creates the first school and era if missing. Safe to run on every deploy. */
export async function seedFirstSchool(db: Db) {
  await db.insert(schools).values(FIRST_SCHOOL).onConflictDoNothing({ target: schools.slug });
  const [school] = await db.select().from(schools).where(eq(schools.slug, FIRST_SCHOOL.slug));
  const [era] = await db
    .select()
    .from(eras)
    .where(and(eq(eras.schoolId, school.id), eq(eras.name, FIRST_ERA.name)));
  if (!era) await db.insert(eras).values({ schoolId: school.id, ...FIRST_ERA });
  return school;
}

/** Makes a user a platform admin and an active admin of the given school. */
export async function grantAdmin(db: Db, userId: string, schoolSlug: string, reason: string) {
  const [school] = await db.select().from(schools).where(eq(schools.slug, schoolSlug));
  if (!school) throw new Error(`no school with slug "${schoolSlug}"`);
  await db.transaction(async (tx) => {
    await tx.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, userId));
    await tx
      .insert(memberships)
      .values({
        userId,
        schoolId: school.id,
        role: "admin",
        status: "active",
        joinedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [memberships.schoolId, memberships.userId],
        set: { role: "admin", status: "active" },
      });
    await tx.insert(auditLog).values({
      schoolId: school.id,
      action: "admin.granted",
      targetType: "user",
      targetId: userId,
      details: { reason },
    });
  });
  return school;
}

/**
 * PLATFORM_ADMIN_EMAILS (comma separated) lists people who become admins
 * automatically the first time they sign in. Clerk verifies email ownership
 * during sign-up, so only the real owner of that address can trigger this.
 */
export function bootstrapAdminEmails(): string[] {
  return (process.env.PLATFORM_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export async function findUserByEmail(db: Db, email: string) {
  const [user] = await db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = lower(${email})`);
  return user;
}
