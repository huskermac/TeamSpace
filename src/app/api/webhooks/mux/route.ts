/**
 * Mux calls this when a video changes state (ready, errored). The request is
 * verified with the webhook signing secret; anything unsigned, tampered with
 * or stale is rejected.
 *
 * The route does no work itself: it queues media.sync-video, and the worker
 * asks Mux for the asset's current state. So the event's contents are never
 * trusted beyond "this asset changed", a replayed or out-of-order event is
 * harmless, and a missed one is covered by the worker's own follow-up check.
 */
import { getSender } from "@/server/jobs/client";
import { appDatabaseUrl } from "@/server/env";
import { verifyMuxWebhook } from "@/server/media/video";

const HANDLED = new Set(["video.asset.ready", "video.asset.errored", "video.asset.deleted"]);

export async function POST(req: Request) {
  const body = await req.text();
  let event: Awaited<ReturnType<typeof verifyMuxWebhook>>;
  try {
    event = await verifyMuxWebhook(body, req.headers);
  } catch (err) {
    console.error("[mux-webhook] verification failed", err);
    return new Response("Invalid signature", { status: 400 });
  }
  if (!HANDLED.has(event.type)) return new Response("Ignored", { status: 200 });

  const assetId = (event.data as { id?: unknown }).id;
  if (typeof assetId !== "string" || assetId.length === 0 || assetId.length > 100) {
    return new Response("Ignored", { status: 200 });
  }
  try {
    const boss = await getSender(appDatabaseUrl());
    await boss.send("media.sync-video", { assetId }, { singletonKey: `${event.type}:${assetId}` });
  } catch (err) {
    console.error("[mux-webhook] could not queue", { assetId, err });
    return new Response("Error", { status: 500 }); // Mux retries
  }
  return new Response("OK", { status: 200 });
}
