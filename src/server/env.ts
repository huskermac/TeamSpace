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
  /** Restricted connection used by the web app (role teamspace_app, RLS applies). */
  app: z.object({
    APP_DATABASE_URL: postgresUrl,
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
