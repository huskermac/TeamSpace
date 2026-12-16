/**
 * Background work for photos and videos.
 *
 * Runs on the owner connection (no RLS), so every query is scoped by the IDs in
 * the job and checks the item's status before acting: a job that arrives late
 * (the item was removed meanwhile) or twice (a retry) does no harm.
 */
import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import { auditLog, mediaItems, type MediaItem } from "../server/db/schema";
import { displayKey, mediaPrefix, storage, thumbKey as thumbKeyFor } from "../server/media/storage";
import { posterTile, processPhoto, UnprocessableMediaError } from "../server/media/photo";
import { posterUrl, videoService } from "../server/media/video";
import type { HandlerContext, Handlers } from "./handlers";

/** Mux fetches the original through this link; it must outlast a slow fetch of 4 GB. */
const MUX_INPUT_LINK_SECONDS = 6 * 60 * 60;
/** Uploads not finished after this long are abandoned. */
const STALE_UPLOAD_HOURS = 48;
/** Items still processing after this long are marked failed. */
const STUCK_PROCESSING_HOURS = 12;
/** Safety net for lost purge jobs: removal grace (14 days) plus a margin. */
const PURGE_AFTER_DAYS = 15;

class StillEncodingError extends Error {}

async function load(ctx: HandlerContext, mediaId: string): Promise<MediaItem | null> {
  const [row] = await ctx.db.select().from(mediaItems).where(eq(mediaItems.id, mediaId));
  return row ?? null;
}

async function markFailed(ctx: HandlerContext, item: MediaItem, reason: string) {
  await ctx.db
    .update(mediaItems)
    .set({ status: "failed", failureReason: reason.slice(0, 500) })
    .where(and(eq(mediaItems.id, item.id), eq(mediaItems.status, "processing")));
  await ctx.db.insert(auditLog).values({
    schoolId: item.schoolId,
    action: "media.failed",
    targetType: "media",
    targetId: item.id,
    details: { reason: reason.slice(0, 500), jobId: ctx.jobId },
  });
  ctx.log.warn({ mediaId: item.id, reason }, "media failed");
}

type MediaQueues =
  | "media.process-photo"
  | "media.ingest-video"
  | "media.sync-video"
  | "media.purge"
  | "media.cleanup";

export const mediaHandlers: Pick<Handlers, MediaQueues> = {
  "media.process-photo": async ({ mediaId }, ctx) => {
    const item = await load(ctx, mediaId);
    if (!item || item.status !== "processing" || item.kind !== "photo") {
      return ctx.log.info({ mediaId, status: item?.status }, "photo not awaiting processing");
    }
    const store = storage();
    try {
      const original = await store.getBytes(item.originalKey);
      const result = await processPhoto(original, {
        contentType: item.contentType,
        keepLocation: item.keepLocation,
      });
      const thumb = thumbKeyFor(item.schoolId, item.id);
      const display = displayKey(item.schoolId, item.id);
      await store.put(thumb, result.thumb, "image/webp");
      await store.put(display, result.display, "image/webp");
      if (result.newOriginal)
        await store.put(item.originalKey, result.newOriginal, item.contentType);

      await ctx.db
        .update(mediaItems)
        .set({
          status: "ready",
          thumbKey: thumb,
          displayKey: display,
          width: result.width,
          height: result.height,
          takenAt: result.takenAt,
          // The year from the camera, unless the uploader already gave one.
          takenYear: item.takenYear ?? result.takenAt?.getUTCFullYear() ?? null,
          hadLocation: result.hadLocation,
          checksumSha256: result.checksumSha256,
          processedAt: new Date(),
          failureReason: result.locationRemains
            ? "Location data could not be removed from the original file."
            : null,
        })
        .where(and(eq(mediaItems.id, item.id), eq(mediaItems.status, "processing")));
      if (result.locationRemains) {
        ctx.log.warn({ mediaId }, "location could not be removed from original");
      }
      ctx.log.info(
        {
          mediaId,
          width: result.width,
          height: result.height,
          locationRemoved: !!result.newOriginal,
        },
        "photo ready",
      );
    } catch (err) {
      if (err instanceof UnprocessableMediaError) return markFailed(ctx, item, err.message);
      if (ctx.finalAttempt) {
        return markFailed(ctx, item, "Processing kept failing. Try uploading the file again.");
      }
      throw err;
    }
  },

  "media.ingest-video": async ({ mediaId }, ctx) => {
    const item = await load(ctx, mediaId);
    if (!item || item.status !== "processing" || item.kind !== "video") {
      return ctx.log.info({ mediaId, status: item?.status }, "video not awaiting ingest");
    }
    if (item.muxAssetId) {
      // A retry after the asset was created: just make sure it gets synced.
      await ctx.enqueue("media.sync-video", { assetId: item.muxAssetId });
      return;
    }
    try {
      const inputUrl = await storage().presignGet(item.originalKey, {
        expiresInSeconds: MUX_INPUT_LINK_SECONDS,
        downloadFilename: item.originalFilename,
      });
      const asset = await videoService().createAsset(inputUrl, item.id);
      await ctx.db
        .update(mediaItems)
        .set({ muxAssetId: asset.id })
        .where(and(eq(mediaItems.id, item.id), sql`${mediaItems.muxAssetId} is null`));
      // Safety net: check on it even if the "ready" webhook never arrives.
      await ctx.enqueue("media.sync-video", { assetId: asset.id }, { startAfter: 60 });
      ctx.log.info({ mediaId, assetId: asset.id }, "video sent to Mux");
    } catch (err) {
      if (ctx.finalAttempt) {
        return markFailed(ctx, item, "The video could not be sent for encoding. Try again later.");
      }
      throw err;
    }
  },

  "media.sync-video": async ({ assetId }, ctx) => {
    const [item] = await ctx.db.select().from(mediaItems).where(eq(mediaItems.muxAssetId, assetId));
    if (!item) return ctx.log.warn({ assetId }, "no media item for this Mux asset");
    if (item.status !== "processing") {
      return ctx.log.info({ assetId, status: item.status }, "video already settled");
    }
    const asset = await videoService().getAsset(assetId);
    if (!asset) return markFailed(ctx, item, "The video service lost this video.");
    if (asset.status === "errored") {
      return markFailed(
        ctx,
        item,
        `The video could not be encoded${asset.errors.length ? `: ${asset.errors.join("; ")}` : "."}`,
      );
    }
    if (asset.status !== "ready" || !asset.playbackId) {
      if (ctx.finalAttempt) return markFailed(ctx, item, "Encoding took too long.");
      // pg-boss retries this job with backoff until the asset is ready.
      throw new StillEncodingError(`asset ${assetId} is ${asset.status}`);
    }

    // The gallery tile is a poster frame stored with the photos' tiles. Best
    // effort: a missing tile shows a placeholder, it does not block the video.
    let thumb: string | null = null;
    try {
      const res = await fetch(await posterUrl(asset.playbackId));
      if (!res.ok) throw new Error(`poster HTTP ${res.status}`);
      const tile = await posterTile(Buffer.from(await res.arrayBuffer()));
      thumb = thumbKeyFor(item.schoolId, item.id);
      await storage().put(thumb, tile, "image/webp");
    } catch (err) {
      ctx.log.warn({ err, assetId }, "could not store video poster");
    }

    await ctx.db
      .update(mediaItems)
      .set({
        status: "ready",
        muxPlaybackId: asset.playbackId,
        durationS: asset.durationS,
        width: asset.width,
        height: asset.height,
        thumbKey: thumb,
        processedAt: new Date(),
      })
      .where(and(eq(mediaItems.id, item.id), eq(mediaItems.status, "processing")));
    ctx.log.info({ mediaId: item.id, assetId }, "video ready");
  },

  "media.purge": async ({ mediaId }, ctx) => {
    const item = await load(ctx, mediaId);
    if (!item) return ctx.log.info({ mediaId }, "already purged");
    if (item.status !== "removed") {
      return ctx.log.info({ mediaId, status: item.status }, "not removed (restored?); keeping");
    }
    if (item.muxAssetId) await videoService().deleteAsset(item.muxAssetId);
    const files = await storage().deletePrefix(mediaPrefix(item.schoolId, item.id));
    await ctx.db.transaction(async (tx) => {
      await tx
        .delete(mediaItems)
        .where(and(eq(mediaItems.id, item.id), eq(mediaItems.status, "removed")));
      await tx.insert(auditLog).values({
        schoolId: item.schoolId,
        action: "media.purged",
        targetType: "media",
        targetId: item.id,
        details: { files, kind: item.kind, removedBy: item.removedBy, jobId: ctx.jobId },
      });
    });
    ctx.log.info({ mediaId, files }, "media purged");
  },

  "media.cleanup": async (_payload, ctx) => {
    const { db, log } = ctx;
    // 1. Uploads nobody finished: abort in storage, forget the row.
    const stale = await db
      .select()
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.status, "uploading"),
          lt(mediaItems.createdAt, sql`now() - make_interval(hours => ${STALE_UPLOAD_HOURS})`),
        ),
      )
      .limit(200);
    for (const item of stale) {
      if (item.uploadId) await storage().abortMultipartUpload(item.originalKey, item.uploadId);
      await storage().deletePrefix(mediaPrefix(item.schoolId, item.id));
      await db
        .delete(mediaItems)
        .where(and(eq(mediaItems.id, item.id), eq(mediaItems.status, "uploading")));
    }

    // 2. Stuck in processing (jobs lost or exhausted): tell the uploader.
    const stuck = await db
      .select()
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.status, "processing"),
          lt(mediaItems.updatedAt, sql`now() - make_interval(hours => ${STUCK_PROCESSING_HOURS})`),
        ),
      )
      .limit(200);
    for (const item of stuck) {
      await markFailed(ctx, item, "Processing did not finish. Try uploading the file again.");
    }

    // 3. Removed long ago but never purged (a lost purge job): purge now.
    const overdue = await db
      .select({ id: mediaItems.id })
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.status, "removed"),
          isNotNull(mediaItems.removedAt),
          lt(mediaItems.removedAt, sql`now() - make_interval(days => ${PURGE_AFTER_DAYS})`),
        ),
      )
      .limit(200);
    for (const { id } of overdue) {
      await ctx.enqueue("media.purge", { mediaId: id }, { singletonKey: `overdue-${id}` });
    }

    if (stale.length || stuck.length || overdue.length) {
      log.info(
        { abandoned: stale.length, failed: stuck.length, purgeQueued: overdue.length },
        "media cleanup",
      );
    }
  },
};
