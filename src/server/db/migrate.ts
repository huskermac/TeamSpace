/**
 * Brings a database fully up to date. Safe to run on every deploy and from
 * more than one service at once (it takes a Postgres advisory lock).
 *
 * 1. Applies pending SQL migrations from /drizzle (tables, RLS policies).
 * 2. Gives the restricted role `teamspace_app` its login password.
 * 3. Installs or upgrades the pg-boss job queue schema and creates every queue
 *    declared in src/server/jobs/queues.ts.
 * 4. Grants the restricted role exactly what it needs to SEND jobs.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { PgBoss } from "pg-boss";
import { PGBOSS_SCHEMA } from "../jobs/client";
import { queueNames, queues } from "../jobs/queues";

const LOCK_ID = 7_412_093; // arbitrary constant shared by all migrators

export type MigrateOptions = {
  databaseUrl: string;
  appDbPassword?: string;
  migrationsFolder: string;
  log?: (msg: string) => void;
};

/** Same rule the web app applies when it reads APP_DB_PASSWORD (src/server/env.ts). */
export const MIN_APP_DB_PASSWORD_LENGTH = 16;

export async function migrateDatabase(opts: MigrateOptions): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(`[migrate] ${m}`));
  // Refuse a password the web app would reject, before touching the database, so the deploy
  // fails loudly and Railway keeps the old version running.
  if (opts.appDbPassword !== undefined && opts.appDbPassword.length < MIN_APP_DB_PASSWORD_LENGTH) {
    throw new Error(
      `APP_DB_PASSWORD must be at least ${MIN_APP_DB_PASSWORD_LENGTH} characters; refusing to set it`,
    );
  }
  const client = new Client({
    connectionString: opts.databaseUrl,
    application_name: "teamspace-migrate",
  });
  await client.connect();
  try {
    log("waiting for migration lock");
    await client.query("select pg_advisory_lock($1)", [LOCK_ID]);

    log("applying SQL migrations");
    await migrate(drizzle(client), { migrationsFolder: opts.migrationsFolder });

    if (opts.appDbPassword) {
      log("setting login password for role teamspace_app");
      const literal = client.escapeLiteral(opts.appDbPassword);
      await client.query(`alter role teamspace_app with login password ${literal}`);
    } else {
      log("APP_DB_PASSWORD not set: leaving teamspace_app login unchanged");
    }

    log("installing job queue schema");
    const boss = new PgBoss({
      connectionString: opts.databaseUrl,
      schema: PGBOSS_SCHEMA,
      migrate: true,
      supervise: false,
      schedule: false,
      max: 2,
    });
    boss.on("error", (err) => log(`pg-boss error: ${String(err)}`));
    await boss.start();
    try {
      const existing = new Set((await boss.getQueues()).map((q) => q.name));
      for (const name of queueNames) {
        if (existing.has(name)) {
          await boss.updateQueue(name, queues[name].options);
        } else {
          log(`creating queue ${name}`);
          await boss.createQueue(name, queues[name].options);
        }
      }
    } finally {
      await boss.stop({ graceful: false });
    }

    log("granting job-send privileges to teamspace_app");
    await client.query(`
      grant usage on schema ${PGBOSS_SCHEMA} to teamspace_app;
      grant select on all tables in schema ${PGBOSS_SCHEMA} to teamspace_app;
      grant insert on all tables in schema ${PGBOSS_SCHEMA} to teamspace_app;
      grant usage on all sequences in schema ${PGBOSS_SCHEMA} to teamspace_app;
      grant execute on all functions in schema ${PGBOSS_SCHEMA} to teamspace_app;
    `);

    log("done");
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    await client.end();
  }
}
