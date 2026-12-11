/**
 * Who is signed in, in TeamSpace terms.
 *
 * Clerk tells us the sign-in ID ("user_..."). We map it to our own users.id,
 * creating the row on first sign-in. Everything about schools, eras and roles
 * comes from our database, never from Clerk.
 */
import "server-only";
import { auth, currentUser } from "@clerk/nextjs/server";
import { sql } from "drizzle-orm";
import { redirect } from "next/navigation";
import { cache } from "react";
import { anonymous } from "../db";
import { appDatabaseUrl } from "../env";
import { enqueueInTx, getSender } from "../jobs/client";

export type CurrentUser = { id: string; authProviderId: string };

function primaryEmail(u: NonNullable<Awaited<ReturnType<typeof currentUser>>>): string | null {
  return (
    u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId)?.emailAddress ??
    u.emailAddresses[0]?.emailAddress ??
    null
  );
}

function displayName(u: NonNullable<Awaited<ReturnType<typeof currentUser>>>): string {
  return [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || "";
}

/** The signed-in user, or null. Cached for the duration of one request. */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const { userId: authProviderId } = await auth();
  if (!authProviderId) return null;

  return anonymous(async (db) => {
    const found = await db.execute<{ id: string | null }>(
      sql`select app.user_id_for_auth(${authProviderId}) as id`,
    );
    const existingId = found.rows[0]?.id;
    if (existingId) return { id: existingId, authProviderId };

    // First visit: copy the basic profile from Clerk and create our user row.
    const profile = await currentUser();
    if (!profile) return null;
    const boss = await getSender(appDatabaseUrl());

    const id = await db.transaction(async (tx) => {
      const created = await tx.execute<{ id: string | null }>(sql`
        select app.upsert_user_from_auth(
          ${authProviderId}, ${primaryEmail(profile)}, ${displayName(profile)}, ${profile.imageUrl}
        ) as id`);
      const newId = created.rows[0]?.id ?? null;
      // Same transaction: the follow-up job exists if and only if the user row does.
      if (newId) {
        await enqueueInTx(
          boss,
          tx,
          "users.first-sign-in",
          { userId: newId },
          { singletonKey: newId },
        );
      }
      return newId;
    });
    return id ? { id, authProviderId } : null;
  });
});

/** For pages that require sign-in. */
export async function requireUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/sign-in");
  return user;
}

export { primaryEmail, displayName };
