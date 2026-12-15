import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { dbFromPool, withUserOn, type Db, type Tx } from "../src/server/db";
import { eras, invitations, memberships, schools, users } from "../src/server/db/schema";
import { appDatabaseUrl, ownerDatabaseUrl } from "./config";

export const ownerPool = new Pool({ connectionString: ownerDatabaseUrl, max: 3 });
export const appPool = new Pool({ connectionString: appDatabaseUrl, max: 3 });
/** Bypasses RLS: used only to arrange test data. */
export const ownerDb: Db = dbFromPool(ownerPool);
/** The restricted role the web app uses: RLS applies. */
export const appDb: Db = dbFromPool(appPool);

export function as<T>(userId: string, fn: (tx: Tx) => Promise<T>) {
  return withUserOn(appDb, userId, fn);
}

export async function closePools() {
  await Promise.all([ownerPool.end(), appPool.end()]);
}

export async function makeUser(name: string, opts: { platformAdmin?: boolean } = {}) {
  const [u] = await ownerDb
    .insert(users)
    .values({
      authProviderId: `user_test_${randomUUID()}`,
      displayName: name,
      email: `${name.toLowerCase()}@example.test`,
      isPlatformAdmin: opts.platformAdmin ?? false,
    })
    .returning();
  return u;
}

export async function makeSchool(name: string) {
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomUUID().slice(0, 8)}`;
  const [s] = await ownerDb.insert(schools).values({ name, slug }).returning();
  const [e] = await ownerDb
    .insert(eras)
    .values({ schoolId: s.id, name: `${name} Football 1976–1981`, startYear: 1976, endYear: 1981 })
    .returning();
  return { school: s, era: e };
}

export async function join(
  userId: string,
  schoolId: string,
  role: "member" | "moderator" | "admin" = "member",
  status: "pending" | "active" | "suspended" = "active",
) {
  const [m] = await ownerDb
    .insert(memberships)
    .values({ userId, schoolId, role, status, joinedAt: status === "active" ? new Date() : null })
    .returning();
  return m;
}

/**
 * Drizzle wraps database errors ("Failed query: ..."); the Postgres message is
 * on `cause`. Asserts the promise rejects with a database error matching `re`.
 */
export async function expectDbError(promise: Promise<unknown>, re: RegExp) {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  if (!caught) throw new Error(`expected a database error matching ${re}, but it succeeded`);
  const messages: string[] = [];
  for (let e: unknown = caught; e instanceof Error; e = (e as Error & { cause?: unknown }).cause) {
    messages.push(e.message);
  }
  if (!messages.some((m) => re.test(m))) {
    throw new Error(`expected a database error matching ${re}, got: ${messages.join(" <- ")}`);
  }
}

/**
 * Creates an invitation the way the app does (as `inviterId`, through RLS) and
 * returns it with its link token. Pass `expiresAt` in the past via the owner
 * connection afterwards to test expiry.
 */
export async function invite(
  inviterId: string,
  schoolId: string,
  opts: { email?: string | null; eraId?: string | null } = {},
) {
  const { inviteToken, hashToken } = await import("../src/server/enrollment/tokens");
  const id = randomUUID();
  const token = inviteToken(id, TEST_INVITE_SECRET);
  await as(inviterId, (tx) =>
    tx.insert(invitations).values({
      id,
      schoolId,
      channel: opts.email ? "email" : "share_link",
      email: opts.email ?? null,
      eraId: opts.eraId ?? null,
      invitedBy: inviterId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 14 * 86_400_000),
    }),
  );
  return { id, token, tokenHash: hashToken(token) };
}

export const TEST_INVITE_SECRET = "test-invite-link-secret-0123456789abcdef";
