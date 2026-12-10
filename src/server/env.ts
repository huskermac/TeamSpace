/**
 * Validated environment variables.
 *
 * Values are checked the first time they are needed (not at import time), so
 * `next build` works without production secrets, but a misconfigured server
 * fails loudly on its first request with a clear list of what is missing.
 */
import { z } from "zod";

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, "must be a postgres:// connection string");

const schemas = {
  /** Owner connection: migrations, seed scripts, background worker. */
  owner: z.object({
    DATABASE_URL: postgresUrl,
  }),
  /**
   * Restricted connection used by the web app (role teamspace_app, RLS applies).
   * Normally derived from DATABASE_URL + APP_DB_PASSWORD (see appDatabaseUrl()),
   * so there is one less connection string to keep in sync.
   */
  app: z.object({
    APP_DATABASE_URL: postgresUrl.optional(),
    DATABASE_URL: postgresUrl.optional(),
    APP_DB_PASSWORD: z.string().min(16, "must be at least 16 characters").optional(),
  }),
  clerk: z.object({
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: z.string().startsWith("pk_"),
    CLERK_SECRET_KEY: z.string().startsWith("sk_"),
  }),
  clerkWebhook: z.object({
    CLERK_WEBHOOK_SIGNING_SECRET: z.string().startsWith("whsec_"),
  }),
} as const;

type Schemas = typeof schemas;
const cache = new Map<keyof Schemas, unknown>();

export function env<K extends keyof Schemas>(group: K): z.infer<Schemas[K]> {
  if (!cache.has(group)) {
    const parsed = schemas[group].safeParse(process.env);
    if (!parsed.success) {
      const problems = parsed.error.issues
        .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
        .join("\n");
      throw new Error(`Missing or invalid environment variables (${group}):\n${problems}`);
    }
    cache.set(group, parsed.data);
  }
  return cache.get(group) as z.infer<Schemas[K]>;
}

/** Role name the web app logs in as. Created by drizzle/0001_security.sql. */
export const APP_DB_ROLE = "teamspace_app";

/**
 * The web app's restricted connection string. Uses APP_DATABASE_URL if set,
 * otherwise takes DATABASE_URL (same host and database) and swaps in the
 * teamspace_app login and APP_DB_PASSWORD.
 */
export function appDatabaseUrl(): string {
  const e = env("app");
  if (e.APP_DATABASE_URL) return e.APP_DATABASE_URL;
  if (!e.DATABASE_URL || !e.APP_DB_PASSWORD) {
    throw new Error(
      "Missing or invalid environment variables (app):\n" +
        "  - set DATABASE_URL and APP_DB_PASSWORD (or APP_DATABASE_URL)",
    );
  }
  return deriveAppDatabaseUrl(e.DATABASE_URL, e.APP_DB_PASSWORD);
}

export function deriveAppDatabaseUrl(ownerUrl: string, appPassword: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_DB_ROLE;
  url.password = appPassword; // URL encodes any special characters
  return url.toString();
}
