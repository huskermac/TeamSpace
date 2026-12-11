/**
 * Clerk calls this when a user's profile changes or the account is deleted,
 * so our copy stays current. Requests are verified with the webhook signing
 * secret; anything unsigned or tampered with is rejected.
 *
 * Users are also created on first sign-in (src/server/auth/session.ts), so a
 * missed webhook never locks anyone out; it only delays a profile refresh.
 */
import { verifyWebhook } from "@clerk/nextjs/webhooks";
import { sql } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { anonymous } from "@/server/db";
import { env } from "@/server/env";

export async function POST(req: NextRequest) {
  let evt;
  try {
    evt = await verifyWebhook(req, {
      signingSecret: env("clerkWebhook").CLERK_WEBHOOK_SIGNING_SECRET,
    });
  } catch (err) {
    console.error("[clerk-webhook] verification failed", err);
    return new Response("Invalid signature", { status: 400 });
  }

  try {
    // user.created is deliberately ignored: the row is created on first sign-in,
    // which also queues the first-sign-in job.
    if (evt.type === "user.updated") {
      const u = evt.data;
      const email =
        u.email_addresses.find((e) => e.id === u.primary_email_address_id)?.email_address ??
        u.email_addresses[0]?.email_address ??
        null;
      const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || "";
      await anonymous((db) =>
        db.execute(
          sql`select app.upsert_user_from_auth(${u.id}, ${email}, ${name}, ${u.image_url})`,
        ),
      );
    } else if (evt.type === "user.deleted" && evt.data.id) {
      await anonymous((db) => db.execute(sql`select app.mark_user_deleted(${evt.data.id!})`));
    }
  } catch (err) {
    console.error("[clerk-webhook] handling failed", { type: evt.type, err });
    // 500 makes Clerk retry later.
    return new Response("Error", { status: 500 });
  }
  return new Response("OK", { status: 200 });
}
