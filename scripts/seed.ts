/**
 * Creates the first school and era. Safe to run more than once.
 * Usage: npm run db:seed   (uses DATABASE_URL, the owner connection)
 * The deploy step (scripts/release.ts) already does this automatically.
 */
import { asSystem } from "../src/server/db";
import { getOwnerPool } from "../src/server/db/pools";
import { seedFirstSchool } from "../src/server/admin/bootstrap";

seedFirstSchool(asSystem())
  .then((s) => console.log(`[seed] school "${s.name}" (/s/${s.slug}) is ready`))
  .catch((err) => {
    console.error("[seed] failed", err);
    process.exitCode = 1;
  })
  .finally(() => getOwnerPool().end());
