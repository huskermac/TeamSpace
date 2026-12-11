/** CLI entry: `npm run db:migrate`. Uses DATABASE_URL (owner) and APP_DB_PASSWORD. */
import path from "node:path";
import { migrateDatabase } from "../src/server/db/migrate";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

migrateDatabase({
  databaseUrl,
  appDbPassword: process.env.APP_DB_PASSWORD,
  migrationsFolder: process.env.MIGRATIONS_FOLDER ?? path.resolve(process.cwd(), "drizzle"),
}).catch((err) => {
  console.error("[migrate] failed", err);
  process.exit(1);
});
