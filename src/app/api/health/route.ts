/**
 * Health check used by Railway before it switches traffic to a new deploy.
 * Confirms the app can reach Postgres with its restricted role. Returns 503
 * (so Railway keeps the old version running) if not.
 */
import { sql } from "drizzle-orm";
import { anonymous } from "@/server/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const started = Date.now();
  try {
    await anonymous((db) => db.execute(sql`select 1`));
    return Response.json({ status: "ok", db: "ok", ms: Date.now() - started });
  } catch (err) {
    console.error("[health] database check failed", err);
    return Response.json({ status: "error", db: "unreachable" }, { status: 503 });
  }
}
