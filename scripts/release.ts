/**
 * The deploy step Railway runs before starting a new version (preDeployCommand):
 * migrate the database, then make sure the first school exists. If this fails,
 * Railway does not start the new version and the old one keeps serving.
 *
 * Only the web service sets the teamspace_app password (it is the only service that logs in
 * with it). The worker passes --skip-app-password: otherwise two services deploying with
 * momentarily different values (their Infisical syncs land separately) could overwrite each
 * other, leaving the web app with a password the database no longer accepts.
 */
import path from "node:path";
import { Pool } from "pg";
import { dbFromPool } from "../src/server/db";
import { migrateDatabase } from "../src/server/db/migrate";
import { seedFirstSchool } from "../src/server/admin/bootstrap";

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const skipAppPassword = process.argv.includes("--skip-app-password");
  await migrateDatabase({
    databaseUrl,
    appDbPassword: skipAppPassword ? undefined : process.env.APP_DB_PASSWORD,
    migrationsFolder: process.env.MIGRATIONS_FOLDER ?? path.resolve(process.cwd(), "drizzle"),
  });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const school = await seedFirstSchool(dbFromPool(pool));
    console.log(`[release] first school ready: ${school.name}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[release] failed", err);
  process.exit(1);
});
