/**
 * Fallback for making someone an admin by hand (normally PLATFORM_ADMIN_EMAILS
 * does it automatically on first sign-in). They must have signed in once.
 *
 * Usage: npm run admin:grant -- someone@example.com [school-slug]
 */
import { asSystem } from "../src/server/db";
import { getOwnerPool } from "../src/server/db/pools";
import { findUserByEmail, FIRST_SCHOOL, grantAdmin } from "../src/server/admin/bootstrap";

async function main() {
  const [email, slug = FIRST_SCHOOL.slug] = process.argv.slice(2);
  if (!email) throw new Error("usage: admin:grant <email> [school-slug]");
  const db = asSystem();
  const user = await findUserByEmail(db, email);
  if (!user) throw new Error(`no user with email ${email}. Sign in to TeamSpace once, then retry.`);
  const school = await grantAdmin(db, user.id, slug, "admin:grant script");
  console.log(`[admin] ${email} is now a platform admin and an admin of ${school.name}`);
}

main()
  .catch((err) => {
    console.error("[admin]", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => getOwnerPool().end());
