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
  /** Signs invitation links (web creates them, the worker rebuilds them for email). */
  invites: z.object({
    INVITE_LINK_SECRET: z.string().min(32, "must be at least 32 characters"),
  }),
  /**
   * Email via Resend. Both are optional: without RESEND_API_KEY the worker logs
   * emails instead of sending them (local development). With it, EMAIL_FROM is
   * required.
   */
  email: z
    .object({
      RESEND_API_KEY: z.string().startsWith("re_").optional(),
      EMAIL_FROM: z.string().min(3).optional(),
    })
    .refine((e) => !e.RESEND_API_KEY || e.EMAIL_FROM, {
      message: "EMAIL_FROM is required when RESEND_API_KEY is set",
      path: ["EMAIL_FROM"],
    }),
  /**
   * File storage: one private Cloudflare R2 bucket per environment. The token
   * needs "Object Read & Write" on that bucket only. R2_ENDPOINT is optional
   * (tests and local S3-compatible servers); normally it is derived from the
   * account ID.
   */
  storage: z.object({
    R2_ACCOUNT_ID: z.string().regex(/^[0-9a-f]{32}$/, "must be the 32-character account ID"),
    R2_ACCESS_KEY_ID: z.string().min(16),
    R2_SECRET_ACCESS_KEY: z.string().min(32),
    R2_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, "must be a bucket name"),
    R2_ENDPOINT: z.url().optional(),
  }),
  /** Mux API access (worker: create, inspect and delete video assets). */
  mux: z.object({
    MUX_TOKEN_ID: z.string().min(8),
    MUX_TOKEN_SECRET: z.string().min(16),
  }),
  /** Signed playback: the web app signs short-lived playback tokens. */
  muxPlayback: z.object({
    MUX_SIGNING_KEY_ID: z.string().min(8),
    /** Base64-encoded private key, exactly as Mux shows it when the key is created. */
    MUX_SIGNING_KEY_PRIVATE: z.string().min(100),
  }),
  /** Verifies that "video ready" notifications really come from Mux. */
  muxWebhook: z.object({
    MUX_WEBHOOK_SECRET: z.string().min(16),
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

/**
 * The public address of the web app, used to build links that leave the app
 * (invitation emails, links shown for copying). Never taken from the request's
 * Host header, which the client controls.
 *
 * APP_BASE_URL if set (production: https://theoldcrew.com), otherwise the
 * domain Railway gives this service (staging, PR previews), otherwise
 * localhost for development.
 */
export function appBaseUrl(): string {
  const explicit = process.env.APP_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const railway = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  if (railway) return `https://${railway}`;
  return "http://localhost:3000";
}
