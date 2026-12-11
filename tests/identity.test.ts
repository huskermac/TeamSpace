/** Provisioning users from the sign-in provider (Clerk) through the app role. */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { users } from "../src/server/db/schema";
import { appDb, closePools, expectDbError, ownerDb } from "./helpers";

afterAll(closePools);

async function upsert(authId: string, email: string | null, name: string) {
  const res = await appDb.execute<{ id: string | null }>(
    sql`select app.upsert_user_from_auth(${authId}, ${email}, ${name}, ${null}) as id`,
  );
  return res.rows[0].id;
}
async function lookup(authId: string) {
  const res = await appDb.execute<{ id: string | null }>(
    sql`select app.user_id_for_auth(${authId}) as id`,
  );
  return res.rows[0].id;
}

describe("identity provisioning", () => {
  it("creates a user on first sign-in and returns the same ID afterwards", async () => {
    const authId = `user_${randomUUID()}`;
    expect(await lookup(authId)).toBeNull();
    const id = await upsert(authId, "dave@example.test", "Dave Miller");
    expect(id).toBeTruthy();
    expect(await lookup(authId)).toBe(id);
    expect(await upsert(authId, "dave2@example.test", "Dave Miller")).toBe(id);
    const [row] = await ownerDb.select().from(users).where(eq(users.id, id!));
    expect(row.email).toBe("dave2@example.test");
    expect(row.isPlatformAdmin).toBe(false);
  });

  it("does not wipe a name when the provider sends an empty one", async () => {
    const authId = `user_${randomUUID()}`;
    const id = await upsert(authId, null, "Jim Smith");
    await upsert(authId, null, "");
    const [row] = await ownerDb.select().from(users).where(eq(users.id, id!));
    expect(row.displayName).toBe("Jim Smith");
  });

  it("never revives a deleted account", async () => {
    const authId = `user_${randomUUID()}`;
    await upsert(authId, null, "Gone");
    await appDb.execute(sql`select app.mark_user_deleted(${authId})`);
    expect(await lookup(authId)).toBeNull();
    expect(await upsert(authId, null, "Gone")).toBeNull();
  });

  it("the app role cannot insert users directly", async () => {
    await expectDbError(
      appDb.insert(users).values({ authProviderId: `user_${randomUUID()}`, displayName: "x" }),
      /permission denied/,
    );
  });
});
