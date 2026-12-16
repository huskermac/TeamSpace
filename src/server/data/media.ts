/**
 * Photos and videos: uploads, the gallery, viewing, downloads, edits.
 *
 * Every query runs inside withUser(), so Row-Level Security decides what each
 * person can see or change (drizzle/0005_media_security.sql). Storage links are
 * only signed AFTER a query through RLS has returned the item, so a link can
 * never be minted for something the person cannot see.
 *
 * The browser sends files straight to storage (R2) in parts, using links signed
 * here; the web app never handles file bytes. See docs/media.md for the flow.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { withUser, type Tx } from "../db";
import { eras, mediaEras, mediaItems, users, type MediaItem } from "../db/schema";
import { appDatabaseUrl } from "../env";
import { enqueueInTx, getSender } from "../jobs/client";
import {
  classify,
  DAILY_UPLOAD_LIMIT,
  formatBytes,
  maxBytes,
  partCountFor,
  partSizeFor,
  type MediaKind,
} from "../media/rules";
import { mediaPrefix, originalKey, storage } from "../media/storage";
import { playbackTokens, type PlaybackTokens } from "../media/video";

type Fail = { ok: false; error: string; status?: number };

/** Removed items keep their files this long before the worker deletes them. */
export const REMOVAL_GRACE_DAYS = 14;
/** Upload links: long enough for one 8 MiB part on a slow connection. */
const PART_LINK_SECONDS = 30 * 60;
/** Viewing links (thumbnails, photos). */
const VIEW_LINK_SECONDS = 30 * 60;
/** Download links are signed when the button is clicked, so they can be short. */
const DOWNLOAD_LINK_SECONDS = 5 * 60;

async function sender() {
  return getSender(appDatabaseUrl());
}

/** Keep the name readable but harmless: no folders, no control characters. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return "upload";
  if (cleaned.length <= 255) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 10 ? cleaned.slice(dot) : "";
  return cleaned.slice(0, 255 - ext.length) + ext;
}

/** Only eras that really belong to this school (the foreign key checks it too). */
async function validEraIds(tx: Tx, schoolId: string, eraIds: string[]): Promise<string[]> {
  if (eraIds.length === 0) return [];
  const rows = await tx
    .select({ id: eras.id })
    .from(eras)
    .where(and(eq(eras.schoolId, schoolId), inArray(eras.id, eraIds)));
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

export type StartUploadInput = {
  filename: string;
  contentType: string;
  size: number;
  caption: string | null;
  takenYear: number | null;
  eraIds: string[];
  keepLocation: boolean;
};

export type StartUploadResult =
  { ok: true; mediaId: string; kind: MediaKind; partSize: number; partCount: number } | Fail;

export async function startUpload(
  userId: string,
  schoolId: string,
  input: StartUploadInput,
): Promise<StartUploadResult> {
  const filename = cleanFilename(input.filename);
  const type = classify(filename, input.contentType);
  if (!type) {
    return { ok: false, error: `${filename}: this kind of file is not supported.` };
  }
  if (!Number.isSafeInteger(input.size) || input.size <= 0) {
    return { ok: false, error: `${filename} is empty.` };
  }
  if (input.size > maxBytes(type.kind)) {
    return {
      ok: false,
      error: `${filename} is ${formatBytes(input.size)}; the limit for a ${type.kind} is ${formatBytes(maxBytes(type.kind))}.`,
    };
  }

  // Rate limit, checked before anything is created in storage.
  const recent = await withUser(userId, async (tx) => {
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.uploaderId, userId),
          gt(mediaItems.createdAt, sql`now() - interval '24 hours'`),
        ),
      );
    return n;
  });
  if (recent >= DAILY_UPLOAD_LIMIT) {
    return {
      ok: false,
      status: 429,
      error: `You have reached today's limit of ${DAILY_UPLOAD_LIMIT} uploads. Try again tomorrow.`,
    };
  }

  const mediaId = randomUUID();
  const key = originalKey(schoolId, mediaId);
  const uploadId = await storage().createMultipartUpload(key, type.contentType);
  try {
    await withUser(userId, async (tx) => {
      await tx.insert(mediaItems).values({
        id: mediaId,
        schoolId,
        uploaderId: userId,
        kind: type.kind,
        originalKey: key,
        originalFilename: filename,
        contentType: type.contentType,
        sizeBytes: input.size,
        uploadId,
        caption: input.caption,
        takenYear: input.takenYear,
        keepLocation: input.keepLocation,
      });
      const eraIds = await validEraIds(tx, schoolId, input.eraIds);
      if (eraIds.length) {
        await tx.insert(mediaEras).values(eraIds.map((eraId) => ({ schoolId, mediaId, eraId })));
      }
    });
  } catch (err) {
    // RLS refused (no longer a member, for example) or the database failed:
    // do not leave a dangling upload in storage.
    await storage()
      .abortMultipartUpload(key, uploadId)
      .catch(() => {});
    throw err;
  }
  const partSize = partSizeFor(input.size);
  return {
    ok: true,
    mediaId,
    kind: type.kind,
    partSize,
    partCount: partCountFor(input.size, partSize),
  };
}

/** The caller's own upload that is still in progress, or null. */
async function myOpenUpload(userId: string, mediaId: string) {
  return withUser(userId, async (tx) => {
    const [row] = await tx
      .select()
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.id, mediaId),
          eq(mediaItems.uploaderId, userId),
          eq(mediaItems.status, "uploading"),
        ),
      );
    return row ?? null;
  });
}

export type PartLinksResult = { ok: true; urls: { partNumber: number; url: string }[] } | Fail;

export async function presignParts(
  userId: string,
  mediaId: string,
  partNumbers: number[],
): Promise<PartLinksResult> {
  const row = await myOpenUpload(userId, mediaId);
  if (!row?.uploadId) return { ok: false, status: 404, error: "Upload not found." };
  const count = partCountFor(row.sizeBytes);
  const wanted = [...new Set(partNumbers)];
  if (wanted.some((n) => !Number.isInteger(n) || n < 1 || n > count)) {
    return { ok: false, status: 400, error: "Invalid part number." };
  }
  const urls = await Promise.all(
    wanted.map(async (partNumber) => ({
      partNumber,
      url: await storage().presignUploadPart(
        row.originalKey,
        row.uploadId!,
        partNumber,
        PART_LINK_SECONDS,
      ),
    })),
  );
  return { ok: true, urls };
}

export type UploadStatusResult =
  | {
      ok: true;
      status: MediaItem["status"];
      size: number;
      partSize: number;
      partCount: number;
      uploadedParts: { partNumber: number; size: number }[];
    }
  | Fail;

/** What has arrived so far, so an interrupted upload can resume where it stopped. */
export async function uploadStatus(userId: string, mediaId: string): Promise<UploadStatusResult> {
  const row = await withUser(userId, async (tx) => {
    const [r] = await tx
      .select()
      .from(mediaItems)
      .where(and(eq(mediaItems.id, mediaId), eq(mediaItems.uploaderId, userId)));
    return r ?? null;
  });
  if (!row) return { ok: false, status: 404, error: "Upload not found." };
  const partSize = partSizeFor(row.sizeBytes);
  const parts =
    row.status === "uploading" && row.uploadId
      ? await storage().listParts(row.originalKey, row.uploadId)
      : [];
  return {
    ok: true,
    status: row.status,
    size: row.sizeBytes,
    partSize,
    partCount: partCountFor(row.sizeBytes, partSize),
    uploadedParts: parts.map((p) => ({ partNumber: p.partNumber, size: p.size })),
  };
}

export type CompleteUploadResult = { ok: true; status: MediaItem["status"] } | Fail;

/**
 * The browser says every part is sent. The server does not take its word for
 * it: it lists the parts in storage, checks they add up to the declared size,
 * assembles the file, checks the stored size again, and only then hands the
 * item to the worker (in the same transaction as the status change).
 */
export async function completeUpload(
  userId: string,
  mediaId: string,
): Promise<CompleteUploadResult> {
  const row = await withUser(userId, async (tx) => {
    const [r] = await tx
      .select()
      .from(mediaItems)
      .where(and(eq(mediaItems.id, mediaId), eq(mediaItems.uploaderId, userId)));
    return r ?? null;
  });
  if (!row) return { ok: false, status: 404, error: "Upload not found." };
  if (row.status !== "uploading") return { ok: true, status: row.status }; // already done

  const store = storage();
  const partSize = partSizeFor(row.sizeBytes);
  const expected = partCountFor(row.sizeBytes, partSize);
  const parts = row.uploadId ? await store.listParts(row.originalKey, row.uploadId) : [];

  if (parts.length > 0) {
    const contiguous = parts.every((p, i) => p.partNumber === i + 1);
    const total = parts.reduce((s, p) => s + p.size, 0);
    if (parts.length !== expected || !contiguous || total !== row.sizeBytes) {
      return {
        ok: false,
        status: 409,
        error: `Upload incomplete: ${parts.length} of ${expected} parts received.`,
      };
    }
    await store.completeMultipartUpload(row.originalKey, row.uploadId!, parts);
  }
  // No parts listed: either nothing was sent, or a previous attempt already
  // assembled the file and then failed before recording it. Storage decides.
  const stored = await store.head(row.originalKey);
  if (!stored) {
    return { ok: false, status: 409, error: "Upload incomplete: no data received yet." };
  }
  if (stored.size !== row.sizeBytes || stored.size > maxBytes(row.kind)) {
    await store.deletePrefix(mediaPrefix(row.schoolId, row.id));
    await withUser(userId, (tx) => tx.execute(sql`select app.cancel_upload(${mediaId})`));
    return { ok: false, status: 400, error: "The file changed while uploading. Try again." };
  }

  const boss = await sender();
  const outcome = await withUser(userId, async (tx) => {
    const res = await tx.execute<{ outcome: string }>(
      sql`select app.finish_upload(${mediaId}, ${stored.size}) as outcome`,
    );
    const out = res.rows[0]?.outcome;
    if (out === "processing") {
      await enqueueInTx(
        boss,
        tx,
        row.kind === "photo" ? "media.process-photo" : "media.ingest-video",
        { mediaId },
        { singletonKey: mediaId },
      );
    }
    return out;
  });
  if (outcome === "processing") return { ok: true, status: "processing" };
  if (outcome === "not_uploading") return { ok: true, status: "processing" };
  return { ok: false, status: 404, error: "Upload not found." };
}

export async function cancelUpload(userId: string, mediaId: string): Promise<boolean> {
  const row = await myOpenUpload(userId, mediaId);
  if (!row) return false;
  if (row.uploadId) await storage().abortMultipartUpload(row.originalKey, row.uploadId);
  return withUser(userId, async (tx) => {
    const res = await tx.execute<{ ok: boolean }>(sql`select app.cancel_upload(${mediaId}) as ok`);
    return !!res.rows[0]?.ok;
  });
}

// ---------------------------------------------------------------------------
// Gallery
// ---------------------------------------------------------------------------

export const GALLERY_PAGE_SIZE = 48;

export type GalleryFilter = {
  eraId?: string | null;
  year?: number | null;
  kind?: MediaKind | null;
  /** Opaque cursor from the previous page. */
  cursor?: string | null;
  /** Page size (default GALLERY_PAGE_SIZE). */
  limit?: number;
};

export type GalleryTile = {
  id: string;
  kind: MediaKind;
  caption: string | null;
  takenYear: number | null;
  durationS: number | null;
  uploaderName: string;
  thumbUrl: string | null;
};

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");
}
function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  const [iso, id] = Buffer.from(cursor, "base64url").toString().split("|");
  const createdAt = new Date(iso ?? "");
  if (Number.isNaN(createdAt.getTime()) || !/^[0-9a-f-]{36}$/.test(id ?? "")) return null;
  return { createdAt, id };
}

/** Ready items, newest first, with short-lived thumbnail links. */
export async function listGallery(
  userId: string,
  schoolId: string,
  filter: GalleryFilter,
): Promise<{ tiles: GalleryTile[]; nextCursor: string | null }> {
  const after = filter.cursor ? decodeCursor(filter.cursor) : null;
  const pageSize = Math.min(Math.max(filter.limit ?? GALLERY_PAGE_SIZE, 1), GALLERY_PAGE_SIZE);
  const rows = await withUser(userId, async (tx) => {
    const conds: SQL[] = [eq(mediaItems.schoolId, schoolId), eq(mediaItems.status, "ready")];
    if (filter.kind) conds.push(eq(mediaItems.kind, filter.kind));
    if (filter.year) conds.push(eq(mediaItems.takenYear, filter.year));
    if (filter.eraId) {
      conds.push(
        sql`exists (select 1 from ${mediaEras} me where me.media_id = ${mediaItems.id} and me.era_id = ${filter.eraId})`,
      );
    }
    if (after) {
      conds.push(
        or(
          lt(mediaItems.createdAt, after.createdAt),
          and(eq(mediaItems.createdAt, after.createdAt), lt(mediaItems.id, after.id)),
        )!,
      );
    }
    return tx
      .select({
        id: mediaItems.id,
        kind: mediaItems.kind,
        caption: mediaItems.caption,
        takenYear: mediaItems.takenYear,
        durationS: mediaItems.durationS,
        thumbKey: mediaItems.thumbKey,
        createdAt: mediaItems.createdAt,
        uploaderName: users.displayName,
      })
      .from(mediaItems)
      .leftJoin(users, eq(users.id, mediaItems.uploaderId))
      .where(and(...conds))
      .orderBy(desc(mediaItems.createdAt), desc(mediaItems.id))
      .limit(pageSize + 1);
  });
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  const tiles = await Promise.all(
    page.map(async (r) => ({
      id: r.id,
      kind: r.kind,
      caption: r.caption,
      takenYear: r.takenYear,
      durationS: r.durationS,
      uploaderName: r.uploaderName || "A member",
      thumbUrl: r.thumbKey
        ? await storage().presignGet(r.thumbKey, {
            expiresInSeconds: VIEW_LINK_SECONDS,
            contentType: "image/webp",
          })
        : null,
    })),
  );
  return {
    tiles,
    nextCursor: rows.length > pageSize && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}

/** Years that have at least one item, for the filter. */
export async function galleryYears(userId: string, schoolId: string): Promise<number[]> {
  return withUser(userId, async (tx) => {
    const rows = await tx
      .selectDistinct({ year: mediaItems.takenYear })
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.schoolId, schoolId),
          eq(mediaItems.status, "ready"),
          isNotNull(mediaItems.takenYear),
        ),
      )
      .orderBy(asc(mediaItems.takenYear));
    return rows.map((r) => r.year!).filter(Boolean);
  });
}

/** The caller's uploads that are not in the gallery yet (or failed). */
export async function listMyUnfinished(userId: string, schoolId: string) {
  return withUser(userId, (tx) =>
    tx
      .select({
        id: mediaItems.id,
        kind: mediaItems.kind,
        status: mediaItems.status,
        filename: mediaItems.originalFilename,
        failureReason: mediaItems.failureReason,
        createdAt: mediaItems.createdAt,
      })
      .from(mediaItems)
      .where(
        and(
          eq(mediaItems.schoolId, schoolId),
          eq(mediaItems.uploaderId, userId),
          inArray(mediaItems.status, ["uploading", "processing", "failed"]),
        ),
      )
      .orderBy(desc(mediaItems.createdAt))
      .limit(50),
  );
}

// ---------------------------------------------------------------------------
// One item
// ---------------------------------------------------------------------------

export type MediaView = {
  item: Pick<
    MediaItem,
    | "id"
    | "kind"
    | "status"
    | "caption"
    | "takenYear"
    | "takenAt"
    | "width"
    | "height"
    | "durationS"
    | "originalFilename"
    | "sizeBytes"
    | "createdAt"
    | "failureReason"
    | "hadLocation"
    | "keepLocation"
  >;
  uploader: { id: string; name: string };
  eraIds: string[];
  isMine: boolean;
  canEdit: boolean;
  photoUrl: string | null;
  video: { playbackId: string; tokens: PlaybackTokens } | null;
};

export async function getMediaView(
  userId: string,
  schoolId: string,
  mediaId: string,
  opts: { canModerate: boolean },
): Promise<MediaView | null> {
  const found = await withUser(userId, async (tx) => {
    const [row] = await tx
      .select({ item: mediaItems, uploaderName: users.displayName })
      .from(mediaItems)
      .leftJoin(users, eq(users.id, mediaItems.uploaderId))
      .where(
        and(
          eq(mediaItems.id, mediaId),
          eq(mediaItems.schoolId, schoolId),
          ne(mediaItems.status, "removed"),
        ),
      );
    if (!row) return null;
    const eraRows = await tx
      .select({ eraId: mediaEras.eraId })
      .from(mediaEras)
      .where(eq(mediaEras.mediaId, mediaId));
    return { ...row, eraIds: eraRows.map((e) => e.eraId) };
  });
  if (!found) return null;
  const { item } = found;
  const isMine = item.uploaderId === userId;

  let photoUrl: string | null = null;
  let video: MediaView["video"] = null;
  if (item.status === "ready" && item.kind === "photo" && item.displayKey) {
    photoUrl = await storage().presignGet(item.displayKey, {
      expiresInSeconds: VIEW_LINK_SECONDS,
      contentType: "image/webp",
    });
  }
  if (item.status === "ready" && item.kind === "video" && item.muxPlaybackId) {
    video = { playbackId: item.muxPlaybackId, tokens: await playbackTokens(item.muxPlaybackId) };
  }
  return {
    item,
    uploader: { id: item.uploaderId, name: found.uploaderName || "A member" },
    eraIds: found.eraIds,
    isMine,
    canEdit: isMine || opts.canModerate,
    photoUrl,
    video,
  };
}

/**
 * A link that downloads the original file under its original name. Signed at
 * click time and valid for minutes, so a forwarded link soon stops working.
 */
export async function downloadLink(userId: string, mediaId: string): Promise<string | null> {
  const item = await withUser(userId, async (tx) => {
    const [row] = await tx
      .select({
        originalKey: mediaItems.originalKey,
        filename: mediaItems.originalFilename,
        contentType: mediaItems.contentType,
        schoolId: mediaItems.schoolId,
      })
      .from(mediaItems)
      .where(and(eq(mediaItems.id, mediaId), eq(mediaItems.status, "ready")));
    if (row) {
      await tx.execute(sql`
        insert into audit_log (school_id, actor_id, action, target_type, target_id)
        values (${row.schoolId}, ${userId}, 'media.downloaded', 'media', ${mediaId})`);
    }
    return row ?? null;
  });
  if (!item) return null;
  return storage().presignGet(item.originalKey, {
    expiresInSeconds: DOWNLOAD_LINK_SECONDS,
    downloadFilename: item.filename,
    contentType: item.contentType,
  });
}

export type UpdateMediaInput = {
  caption: string | null;
  takenYear: number | null;
  eraIds: string[];
};

/** Edit caption, year and eras. RLS allows the uploader and the school's moderators. */
export async function updateMedia(
  userId: string,
  schoolId: string,
  mediaId: string,
  input: UpdateMediaInput,
): Promise<boolean> {
  return withUser(userId, async (tx) => {
    const updated = await tx
      .update(mediaItems)
      .set({ caption: input.caption, takenYear: input.takenYear })
      .where(and(eq(mediaItems.id, mediaId), eq(mediaItems.schoolId, schoolId)))
      .returning({ id: mediaItems.id });
    if (updated.length === 0) return false;
    const eraIds = await validEraIds(tx, schoolId, input.eraIds);
    await tx.delete(mediaEras).where(eq(mediaEras.mediaId, mediaId));
    if (eraIds.length) {
      await tx.insert(mediaEras).values(eraIds.map((eraId) => ({ schoolId, mediaId, eraId })));
    }
    return true;
  });
}

/**
 * Take an item down. It leaves the gallery immediately; the files are deleted
 * by the worker after REMOVAL_GRACE_DAYS (a mistaken removal can be undone by
 * the platform admin until then). The purge job is queued in the same
 * transaction, so it exists if and only if the removal was saved.
 */
export async function removeMedia(
  userId: string,
  mediaId: string,
  reason: string | null,
): Promise<"removed" | "not_found" | "already_removed"> {
  const boss = await sender();
  return withUser(userId, async (tx) => {
    const res = await tx.execute<{ outcome: "removed" | "not_found" | "already_removed" }>(
      sql`select app.remove_media(${mediaId}, ${reason}) as outcome`,
    );
    const outcome = res.rows[0]?.outcome ?? "not_found";
    if (outcome === "removed") {
      await enqueueInTx(
        boss,
        tx,
        "media.purge",
        { mediaId },
        {
          singletonKey: mediaId,
          startAfter: new Date(Date.now() + REMOVAL_GRACE_DAYS * 24 * 60 * 60 * 1000),
        },
      );
    }
    return outcome;
  });
}

/** A few recent items for the school's front page. */
export async function recentMedia(userId: string, schoolId: string, limit = 8) {
  const { tiles } = await listGallery(userId, schoolId, { limit });
  return tiles;
}
