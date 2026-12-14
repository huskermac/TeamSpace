/**
 * Database access for the web app.
 *
 * The ONLY way page and API code reaches member data is `withUser(userId, fn)`.
 * It opens a transaction on the restricted connection, tells Postgres who the
 * user is (transaction-local), and runs `fn` inside it. Row-Level Security then
 * limits every query in `fn` to what that user may see.
 *
 * `asSystem` is the owner connection (bypasses RLS) for the worker and scripts.
 * It must never be used to serve a member's request.
 */
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { getAppPool, getOwnerPool } from "./pools";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function dbFromPool(pool: Pool): Db {
  return drizzle(pool, { schema });
}

let appDb: Db | undefined;
function getAppDb(): Db {
  appDb ??= dbFromPool(getAppPool());
  return appDb;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Run `fn` as `userId`, with Row-Level Security enforcing what they can see. */
export async function withUserOn<T>(
  db: Db,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(userId)) throw new Error("withUser: userId must be a UUID");
  return db.transaction(async (tx) => {
    // is_local = true: the setting is discarded at the end of this transaction.
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return fn(tx);
  });
}

export function withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withUserOn(getAppDb(), userId, fn);
}

/**
 * Run `fn` on the restricted connection with NO user set. RLS hides all tenant
 * data; only the identity functions (app.user_id_for_auth etc.) are useful here.
 */
export function anonymous<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return fn(getAppDb());
}

/** Owner connection. Bypasses RLS. Worker and scripts only. */
export function asSystem(): Db {
  return dbFromPool(getOwnerPool());
}

export { schema };
