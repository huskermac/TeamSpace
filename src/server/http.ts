/**
 * Small helpers for JSON API routes called by our own pages (the uploader).
 *
 * Every route re-checks the signed-in user; Row-Level Security applies again
 * in the data layer. Writes also require the request to come from our own
 * pages (same Origin), so another website cannot make a member's browser
 * start or finish uploads on their behalf.
 */
import "server-only";
import type { z } from "zod";
import { getCurrentUser, type CurrentUser } from "./auth/session";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

export function fail(status: number, error: string): Response {
  return json({ error }, status);
}

function assertSameOrigin(req: Request) {
  if (req.method === "GET" || req.method === "HEAD") return;
  const origin = req.headers.get("origin");
  // Behind Railway's proxy the public host may arrive in either header.
  const hosts = [req.headers.get("x-forwarded-host"), req.headers.get("host")].filter(Boolean);
  let originHost: string | null = null;
  try {
    originHost = origin ? new URL(origin).host : null;
  } catch {
    originHost = null;
  }
  if (!originHost || !hosts.includes(originHost)) {
    throw new HttpError(403, "Cross-site request refused.");
  }
}

export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  if (!req.headers.get("content-type")?.startsWith("application/json")) {
    throw new HttpError(415, "Expected JSON.");
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new HttpError(400, "Malformed JSON.");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid request.");
  return parsed.data;
}

/** Run an API handler for a signed-in user, turning errors into JSON answers. */
export async function api(
  req: Request,
  fn: (user: CurrentUser) => Promise<Response>,
): Promise<Response> {
  try {
    assertSameOrigin(req);
    const user = await getCurrentUser();
    if (!user) return fail(401, "Please sign in again.");
    return await fn(user);
  } catch (err) {
    if (err instanceof HttpError) return fail(err.status, err.message);
    console.error("[api] unexpected error", { path: new URL(req.url).pathname, err });
    return fail(500, "Something went wrong. Please try again.");
  }
}
