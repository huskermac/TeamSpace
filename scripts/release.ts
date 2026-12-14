/**
 * The deploy step Railway runs before starting a new version (preDeployCommand):
 * migrate the database, then make sure the first school exists. If this fails,
 * Railway does not start the new version and the old one keeps serving.
 */
import path from "node:path";
import { Pool } from "pg";
import { dbFromPool } from "../src/server/db";
import { migrateDatabase } from "../src/server/db/migrate";
import { seedFirstSchool } from "../src/server/admin/bootstrap";

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  await migrateDatabase({
    databaseUrl,
    appDbPassword: process.env.APP_DB_PASSWORD,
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
