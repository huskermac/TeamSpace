import { defineConfig } from "drizzle-kit";

// Used by drizzle-kit to turn src/server/db/schema.ts into SQL migrations.
// Migrations are applied by scripts/migrate.ts (not drizzle-kit push), so every
// schema change is a reviewed file in /drizzle.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/teamspace",
  },
  strict: true,
  verbose: true,
});
