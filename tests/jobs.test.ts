/**
 * Background jobs: the web app's restricted role can enqueue a job inside its
 * own transaction (atomically), and the worker picks it up and runs it.
 */
import { randomUUID } from "node:crypto";
import pino from "pino";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { seedFirstSchool } from "../src/server/admin/bootstrap";
import { auditLog, memberships, users } from "../src/server/db/schema";
import { enqueueInTx, startSender } from "../src/server/jobs/client";
import { startWorker, type RunningWorker } from "../src/worker/runtime";
import { appDatabaseUrl, ownerDatabaseUrl } from "./config";
import { appDb, closePools, makeUser, ownerDb } from "./helpers";

let sender: PgBoss;
let worker: RunningWorker | undefined;

beforeAll(async () => {
  sender = await startSender(appDatabaseUrl);
});

afterAll(async () => {
  await worker?.stop();
  await sender.stop({ graceful: false });
  await closePools();
});

async function jobExists(id: string) {
  const res = await ownerDb.execute<{ n: number }>(
    sql`select count(*)::int as n from pgboss.job where id = ${id}`,
  );
  return res.rows[0].n === 1;
}

describe("job queue", () => {
  it("a job sent in a transaction that rolls back is never created", async () => {
    let jobId: string | null = null;
    await expect(
      appDb.transaction(async (tx) => {
        jobId = await enqueueInTx(sender, tx, "users.first-sign-in", { userId: randomUUID() });
        throw new Error("request failed");
      }),
    ).rejects.toThrow("request failed");
    expect(jobId).toBeTruthy();
    expect(await jobExists(jobId!)).toBe(false);
  });

  it("rejects a payload that does not match the queue's schema", async () => {
    await expect(
      appDb.transaction((tx) =>
        enqueueInTx(sender, tx, "users.first-sign-in", { userId: "not-a-uuid" }),
      ),
    ).rejects.toThrow();
  });

  it("the worker processes a committed job", async () => {
    const user = await makeUser("Worker Test");
    const jobId = await appDb.transaction((tx) =>
      enqueueInTx(sender, tx, "users.first-sign-in", { userId: user.id }),
    );
    expect(await jobExists(jobId!)).toBe(true);

    worker = await startWorker({
      databaseUrl: ownerDatabaseUrl,
      log: pino({ level: "silent" }),
      pollingIntervalSeconds: 0.5,
      schedules: false,
    });

    const deadline = Date.now() + 20_000;
    let entries: unknown[] = [];
    while (Date.now() < deadline) {
      entries = await ownerDb.select().from(auditLog).where(eq(auditLog.targetId, user.id));
      if (entries.length > 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(entries).toHaveLength(1);
  });

  it("someone listed in PLATFORM_ADMIN_EMAILS becomes an admin on first sign-in", async () => {
    const school = await seedFirstSchool(ownerDb);
    const steve = await makeUser("Steve");
    process.env.PLATFORM_ADMIN_EMAILS = `other@example.test, ${steve.email!.toUpperCase()}`;
    const plain = await makeUser("Plain");
    try {
      await appDb.transaction(async (tx) => {
        await enqueueInTx(sender, tx, "users.first-sign-in", { userId: steve.id });
        await enqueueInTx(sender, tx, "users.first-sign-in", { userId: plain.id });
      });
      const deadline = Date.now() + 20_000;
      let row: typeof users.$inferSelect | undefined;
      while (Date.now() < deadline) {
        [row] = await ownerDb.select().from(users).where(eq(users.id, steve.id));
        if (row?.isPlatformAdmin) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(row?.isPlatformAdmin).toBe(true);
      const [m] = await ownerDb
        .select()
        .from(memberships)
        .where(and(eq(memberships.userId, steve.id), eq(memberships.schoolId, school.id)));
      expect(m).toMatchObject({ role: "admin", status: "active" });

      // Give the second job time to finish, then confirm it granted nothing.
      await new Promise((r) => setTimeout(r, 1500));
      const [p] = await ownerDb.select().from(users).where(eq(users.id, plain.id));
      expect(p.isPlatformAdmin).toBe(false);
    } finally {
      delete process.env.PLATFORM_ADMIN_EMAILS;
    }
  });
});
