/**
 * Postgres connection pools. Two roles, two pools:
 *
 * - appPool   (role teamspace_app, see appDatabaseUrl()): used by the web app for all
 *             member-facing data. Row-Level Security applies to every query.
 * - ownerPool (DATABASE_URL, database owner): used only by the worker, migrations
 *             and admin scripts. It bypasses RLS, so it is never handed to page code.
 *
 * Pools are created lazily and reused across hot reloads in development.
 */
import { Pool, type PoolConfig } from "pg";
import { appDatabaseUrl, env } from "../env";

const globalForPools = globalThis as unknown as {
  __teamspaceAppPool?: Pool;
  __teamspaceOwnerPool?: Pool;
};

function makePool(connectionString: string, extra: PoolConfig = {}): Pool {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // Kill runaway queries rather than letting them pile up.
    statement_timeout: 30_000,
    application_name: "teamspace",
    ...extra,
  });
  // An idle client erroring (for example a network blip) must not crash the process.
  pool.on("error", (err) => console.error("[db] idle client error", err));
  return pool;
}

export function getAppPool(): Pool {
  globalForPools.__teamspaceAppPool ??= makePool(appDatabaseUrl(), {
    application_name: "teamspace-web",
  });
  return globalForPools.__teamspaceAppPool;
}

export function getOwnerPool(): Pool {
  globalForPools.__teamspaceOwnerPool ??= makePool(env("owner").DATABASE_URL, {
    application_name: "teamspace-owner",
  });
  return globalForPools.__teamspaceOwnerPool;
}
