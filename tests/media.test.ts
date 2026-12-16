/**
 * Photos and videos, end to end except the network: the real data layer (as
 * the restricted app role, through RLS), the real worker handlers, real image
 * processing, with R2 and Mux replaced by in-memory fakes (tests/support/fakes.ts).
 */
import { appDatabaseUrl } from "./config";
process.env.APP_DATABASE_URL ??= appDatabaseUrl;

import exifr from "exifr";
import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cancelUpload,
  completeUpload,
  downloadLink,
  galleryYears,
  getMediaView,
  listGallery,
  listMyUnfinished,
  presignParts,
  removeMedia,
  startUpload,
  updateMedia,
  uploadStatus,
  type StartUploadInput,
} from "../src/server/data/media";
import { getAppPool } from "../src/server/db/pools";
import { auditLog, eras, mediaEras, mediaItems } from "../src/server/db/schema";
import { memoryTransport } from "../src/server/email";
import { scrubLocation } from "../src/server/media/location";
import { hasGps } from "../src/server/media/photo";
import {
  MAX_VIDEO_BYTES,
  MIN_PART_BYTES,
  partCountFor,
  partSizeFor,
} from "../src/server/media/rules";
import { setStorage, thumbKey } from "../src/server/media/storage";
import { setVideoService } from "../src/server/media/video";
import { handlers, type HandlerContext } from "../src/worker/handlers";
import { closePools, join, makeSchool, makeUser, ownerDb, ownerPool } from "./helpers";
import { FakeVideoService, MemoryStorage } from "./support/fakes";

let store: MemoryStorage;
let video: FakeVideoService;
let A: Awaited<ReturnType<typeof makeSchool>>;
let B: Awaited<ReturnType<typeof makeSchool>>;
let alice: { id: string }; // member of A
let al: { id: string }; // another member of A
let mo: { id: string }; // moderator of A
let bob: { id: string }; // member of B
let otherEraA: { id: string };

beforeAll(async () => {
  A = await makeSchool("Hastings");
  B = await makeSchool("Doane");
  alice = await makeUser("Alice");
  al = await makeUser("Al");
  mo = await makeUser("Mo");
  bob = await makeUser("Bob");
  await join(alice.id, A.school.id);
  await join(al.id, A.school.id);
  await join(mo.id, A.school.id, "moderator");
  await join(bob.id, B.school.id);
  [otherEraA] = await ownerDb
    .insert(eras)
    .values({ schoolId: A.school.id, name: "Football 1982–1987", startYear: 1982, endYear: 1987 })
    .returning();
});

beforeEach(() => {
  store = new MemoryStorage();
  video = new FakeVideoService();
  setStorage(store);
  setVideoService(video);
});

afterAll(async () => {
  setStorage(undefined);
  setVideoService(undefined);
  await getAppPool().end();
  await closePools();
});

function ctx(extra: Partial<HandlerContext> = {}) {
  const sent: { name: string; payload: unknown; options?: unknown }[] = [];
  const c: HandlerContext = {
    db: ownerDb,
    log: pino({ level: "silent" }),
    jobId: "test",
    email: memoryTransport(),
    finalAttempt: false,
    enqueue: async (name, payload, options) => {
      sent.push({ name, payload, options });
      return "job";
    },
    ...extra,
  };
  return { c, sent };
}

async function jpegWithGps(opts: { date?: string } = {}) {
  return sharp({ create: { width: 640, height: 480, channels: 3, background: "#204080" } })
    .jpeg()
    .withExif({
      IFD0: { Make: "TeamSpaceTest", Orientation: "1" },
      IFD2: opts.date ? { DateTimeOriginal: opts.date } : {},
      IFD3: {
        GPSLatitudeRef: "N",
        GPSLatitude: "40/1 35/1 0/1",
        GPSLongitudeRef: "W",
        GPSLongitude: "98/1 23/1 0/1",
      },
    })
    .toBuffer();
}

function input(over: Partial<StartUploadInput> = {}): StartUploadInput {
  return {
    filename: "homecoming.jpg",
    contentType: "image/jpeg",
    size: 1000,
    caption: null,
    takenYear: null,
    eraIds: [],
    keepLocation: false,
    ...over,
  };
}

/** Upload a file the way the browser does: start, send each part, complete. */
async function upload(
  userId: string,
  schoolId: string,
  body: Buffer,
  over: Partial<StartUploadInput> = {},
) {
  const started = await startUpload(userId, schoolId, input({ size: body.length, ...over }));
  if (!started.ok) throw new Error(started.error);
  const nums = Array.from({ length: started.partCount }, (_, i) => i + 1);
  const links = await presignParts(userId, started.mediaId, nums);
  if (!links.ok) throw new Error(links.error);
  for (const { partNumber, url } of links.urls) {
    const uploadId = url.split("/")[3];
    const from = (partNumber - 1) * started.partSize;
    store.putPart(uploadId, partNumber, body.subarray(from, from + started.partSize));
  }
  const done = await completeUpload(userId, started.mediaId);
  if (!done.ok) throw new Error(done.error);
  return started.mediaId;
}

async function row(id: string) {
  const [r] = await ownerDb.select().from(mediaItems).where(eq(mediaItems.id, id));
  return r;
}

async function jobsFor(mediaId: string) {
  const { rows } = await ownerPool.query(
    `select name, start_after from pgboss.job where data->>'mediaId' = $1 order by created_on`,
    [mediaId],
  );
  return rows as { name: string; start_after: Date }[];
}

describe("upload rules", () => {
  it("part sizes stay within storage limits for the largest video", () => {
    expect(partSizeFor(1000)).toBe(MIN_PART_BYTES);
    expect(partCountFor(1000)).toBe(1);
    expect(partCountFor(MAX_VIDEO_BYTES)).toBeLessThanOrEqual(10_000);
    expect(partCountFor(MAX_VIDEO_BYTES)).toBe(512);
  });

  it("refuses unsupported types and oversized files before touching storage", async () => {
    const exe = await startUpload(
      alice.id,
      A.school.id,
      input({ filename: "x.exe", contentType: "application/octet-stream" }),
    );
    expect(exe).toMatchObject({ ok: false });
    const huge = await startUpload(
      alice.id,
      A.school.id,
      input({ filename: "a.jpg", size: 101 * 1024 * 1024 }),
    );
    expect(huge).toMatchObject({ ok: false });
    if (!huge.ok) expect(huge.error).toMatch(/limit for a photo/);
    expect(store.uploads.size).toBe(0);
  });

  it("recognizes HEIC and video files by extension when the browser gives no type", async () => {
    const heic = await startUpload(
      alice.id,
      A.school.id,
      input({ filename: "IMG_1.HEIC", contentType: "" }),
    );
    expect(heic).toMatchObject({ ok: true, kind: "photo" });
    const mov = await startUpload(
      alice.id,
      A.school.id,
      input({ filename: "clip.mov", contentType: "" }),
    );
    expect(mov).toMatchObject({ ok: true, kind: "video" });
  });

  it("a member of B cannot start an upload in A (RLS refuses, storage is cleaned up)", async () => {
    await expect(startUpload(bob.id, A.school.id, input())).rejects.toThrow();
    expect(store.uploads.size).toBe(0);
  });

  it("strips folders and control characters from file names", async () => {
    const r = await startUpload(
      alice.id,
      A.school.id,
      input({ filename: "C:\\photos\\team\u0007.jpg" }),
    );
    if (!r.ok) throw new Error(r.error);
    expect((await row(r.mediaId)).originalFilename).toBe("team.jpg");
  });
});

describe("uploading", () => {
  it("only completes when every part has arrived, then queues processing in the same step", async () => {
    const body = await jpegWithGps();
    const started = await startUpload(alice.id, A.school.id, input({ size: body.length }));
    if (!started.ok) throw new Error(started.error);

    const early = await completeUpload(alice.id, started.mediaId);
    expect(early).toMatchObject({ ok: false, status: 409 });
    expect((await row(started.mediaId)).status).toBe("uploading");

    const links = await presignParts(alice.id, started.mediaId, [1]);
    if (!links.ok) throw new Error(links.error);
    store.putPart(links.urls[0].url.split("/")[3], 1, body);

    const status = await uploadStatus(alice.id, started.mediaId);
    expect(status).toMatchObject({
      ok: true,
      uploadedParts: [{ partNumber: 1, size: body.length }],
    });

    expect(await completeUpload(alice.id, started.mediaId)).toEqual({
      ok: true,
      status: "processing",
    });
    expect((await row(started.mediaId)).status).toBe("processing");
    expect((await jobsFor(started.mediaId)).map((j) => j.name)).toEqual(["media.process-photo"]);
    // Completing again is harmless.
    expect(await completeUpload(alice.id, started.mediaId)).toEqual({
      ok: true,
      status: "processing",
    });
    expect(await jobsFor(started.mediaId)).toHaveLength(1);
  });

  it("refuses a file whose stored size differs from what was declared", async () => {
    const started = await startUpload(alice.id, A.school.id, input({ size: 500 }));
    if (!started.ok) throw new Error(started.error);
    const links = await presignParts(alice.id, started.mediaId, [1]);
    if (!links.ok) throw new Error(links.error);
    store.putPart(links.urls[0].url.split("/")[3], 1, Buffer.alloc(400));
    expect(await completeUpload(alice.id, started.mediaId)).toMatchObject({ ok: false });
  });

  it("nobody else can sign parts for, complete, inspect or cancel your upload", async () => {
    const started = await startUpload(alice.id, A.school.id, input());
    if (!started.ok) throw new Error(started.error);
    for (const who of [al.id, mo.id, bob.id]) {
      expect(await presignParts(who, started.mediaId, [1])).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(await completeUpload(who, started.mediaId)).toMatchObject({ ok: false, status: 404 });
      expect(await uploadStatus(who, started.mediaId)).toMatchObject({ ok: false, status: 404 });
      expect(await cancelUpload(who, started.mediaId)).toBe(false);
    }
    expect(await presignParts(alice.id, started.mediaId, [2])).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("cancelling removes the row and the storage upload", async () => {
    const started = await startUpload(alice.id, A.school.id, input());
    if (!started.ok) throw new Error(started.error);
    expect(store.uploads.size).toBe(1);
    expect(await cancelUpload(alice.id, started.mediaId)).toBe(true);
    expect(store.uploads.size).toBe(0);
    expect(await row(started.mediaId)).toBeUndefined();
  });
});

describe("photo processing (worker)", () => {
  it("makes a tile and a display copy, reads the year, and removes location from the original", async () => {
    const body = await jpegWithGps({ date: "1979:10:13 14:00:00" });
    expect(await exifr.gps(body)).toBeTruthy();
    const id = await upload(alice.id, A.school.id, body, { eraIds: [A.era.id] });
    await handlers["media.process-photo"]({ mediaId: id }, ctx().c);

    const r = await row(id);
    expect(r).toMatchObject({
      status: "ready",
      width: 640,
      height: 480,
      takenYear: 1979,
      hadLocation: true,
    });
    expect(r.failureReason).toBeNull();
    const thumb = await sharp(store.objects.get(r.thumbKey!)!.body).metadata();
    expect(thumb).toMatchObject({ format: "webp", width: 480, height: 360 });
    const display = store.objects.get(r.displayKey!)!.body;
    expect(await exifr.gps(display).catch(() => undefined)).toBeFalsy();

    const original = store.objects.get(r.originalKey)!.body;
    expect(original.length).toBe(body.length); // same file, location blanked in place
    expect(await exifr.gps(original).catch(() => undefined)).toBeFalsy();
    // The picture itself is untouched.
    const [a, b] = await Promise.all([
      sharp(body).raw().toBuffer(),
      sharp(original).raw().toBuffer(),
    ]);
    expect(a.equals(b)).toBe(true);
    // Other EXIF survives.
    expect((await exifr.parse(original))?.Make).toBe("TeamSpaceTest");
  });

  it("keeps location when the uploader asks, and keeps the year they typed", async () => {
    const body = await jpegWithGps({ date: "1979:10:13 14:00:00" });
    const id = await upload(alice.id, A.school.id, body, { keepLocation: true, takenYear: 1980 });
    await handlers["media.process-photo"]({ mediaId: id }, ctx().c);
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", takenYear: 1980, hadLocation: true });
    expect(await exifr.gps(store.objects.get(r.originalKey)!.body)).toBeTruthy();
  });

  it("marks a file that is not an image as failed, visible only to its uploader", async () => {
    const id = await upload(alice.id, A.school.id, Buffer.from("not really a picture"));
    await handlers["media.process-photo"]({ mediaId: id }, ctx().c);
    expect((await row(id)).status).toBe("failed");
    expect((await listMyUnfinished(alice.id, A.school.id)).map((m) => m.id)).toContain(id);
    expect(await getMediaView(al.id, A.school.id, id, { canModerate: false })).toBeNull();
  });

  it("a duplicate or late job does nothing", async () => {
    const id = await upload(alice.id, A.school.id, await jpegWithGps());
    await handlers["media.process-photo"]({ mediaId: id }, ctx().c);
    const before = await row(id);
    await handlers["media.process-photo"]({ mediaId: id }, ctx().c);
    expect((await row(id)).updatedAt).toEqual(before.updatedAt);
  });
});

describe("location removal", () => {
  it("blanks GPS in place and leaves the file the same length", async () => {
    const body = await jpegWithGps();
    const copy = Buffer.from(body);
    expect(scrubLocation(copy)).toBe(true);
    expect(copy.length).toBe(body.length);
    expect(await exifr.gps(copy).catch(() => undefined)).toBeFalsy();
  });

  it("also removes GPS from PNG and WebP metadata", async () => {
    for (const fmt of ["png", "webp"] as const) {
      const img = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } })
        [fmt]()
        .withExif({
          IFD3: {
            GPSLatitudeRef: "N",
            GPSLatitude: "1/1 2/1 3/1",
            GPSLongitudeRef: "E",
            GPSLongitude: "4/1 5/1 6/1",
          },
        })
        .toBuffer();
      expect(await hasGps(img)).toBe(true);
      const copy = Buffer.from(img);
      expect(scrubLocation(copy)).toBe(true);
      expect(await hasGps(copy)).toBe(false);
      expect((await sharp(copy).metadata()).width).toBe(8);
    }
  });

  it("blanks GPS fields in XMP", () => {
    const xmp = Buffer.from(
      '<x:xmpmeta><rdf:Description exif:GPSLatitude="40,35N" exif:Make="X"><exif:GPSLongitude>98,23W</exif:GPSLongitude></rdf:Description></x:xmpmeta>',
      "latin1",
    );
    const len = xmp.length;
    expect(scrubLocation(xmp)).toBe(true);
    const text = xmp.toString("latin1");
    expect(xmp.length).toBe(len);
    expect(text).not.toMatch(/40,35N|98,23W/);
    expect(text).toContain('exif:Make="X"');
  });

  it("leaves a file without location alone", async () => {
    const plain = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000" } })
      .jpeg()
      .toBuffer();
    const copy = Buffer.from(plain);
    expect(scrubLocation(copy)).toBe(false);
    expect(copy.equals(plain)).toBe(true);
  });
});

describe("video processing (worker)", () => {
  it("hands Mux a link to the original, then becomes ready when Mux is done", async () => {
    const id = await upload(alice.id, A.school.id, Buffer.alloc(2048, 1), {
      filename: "game.mp4",
      contentType: "video/mp4",
    });
    expect((await jobsFor(id)).map((j) => j.name)).toEqual(["media.ingest-video"]);

    const { c, sent } = ctx();
    await handlers["media.ingest-video"]({ mediaId: id }, c);
    const r = await row(id);
    expect(r.muxAssetId).toBeTruthy();
    const asset = video.assets.get(r.muxAssetId!)!;
    expect(asset.passthrough).toBe(id);
    expect(asset.inputUrl).toContain(r.originalKey);
    expect(sent).toEqual([
      { name: "media.sync-video", payload: { assetId: r.muxAssetId }, options: { startAfter: 60 } },
    ]);

    // Still encoding: the job throws so pg-boss retries it later.
    await expect(handlers["media.sync-video"]({ assetId: r.muxAssetId! }, ctx().c)).rejects.toThrow(
      /preparing/,
    );
    expect((await row(id)).status).toBe("processing");

    video.finish(r.muxAssetId!, {
      status: "ready",
      playbackId: "play123",
      durationS: 93.5,
      width: 1280,
      height: 720,
    });
    await handlers["media.sync-video"]({ assetId: r.muxAssetId! }, ctx().c);
    expect(await row(id)).toMatchObject({
      status: "ready",
      muxPlaybackId: "play123",
      durationS: 93.5,
    });

    // A retried ingest does not create a second asset.
    await handlers["media.ingest-video"]({ mediaId: id }, ctx().c);
    expect(video.assets.size).toBe(1);
  });

  it("records an encoding error as a failure", async () => {
    const id = await upload(alice.id, A.school.id, Buffer.alloc(100, 1), {
      filename: "x.mp4",
      contentType: "video/mp4",
    });
    await handlers["media.ingest-video"]({ mediaId: id }, ctx().c);
    const { muxAssetId } = await row(id);
    video.finish(muxAssetId!, { status: "errored", errors: ["invalid file"] });
    await handlers["media.sync-video"]({ assetId: muxAssetId! }, ctx().c);
    expect(await row(id)).toMatchObject({ status: "failed" });
    expect((await row(id)).failureReason).toMatch(/invalid file/);
  });

  it("gives up after the last retry while still encoding", async () => {
    const id = await upload(alice.id, A.school.id, Buffer.alloc(100, 1), {
      filename: "y.mp4",
      contentType: "video/mp4",
    });
    await handlers["media.ingest-video"]({ mediaId: id }, ctx().c);
    const { muxAssetId } = await row(id);
    await handlers["media.sync-video"]({ assetId: muxAssetId! }, ctx({ finalAttempt: true }).c);
    expect((await row(id)).status).toBe("failed");
  });
});

describe("gallery, viewing and downloads", () => {
  let photo1979: string;
  let photo1984: string;
  const galleryStore = new MemoryStorage();

  beforeAll(async () => {
    store = galleryStore;
    setStorage(store);
    photo1979 = await upload(alice.id, A.school.id, await jpegWithGps(), {
      takenYear: 1979,
      eraIds: [A.era.id],
      caption: "Homecoming",
    });
    photo1984 = await upload(al.id, A.school.id, await jpegWithGps(), {
      takenYear: 1984,
      eraIds: [otherEraA.id],
    });
    for (const id of [photo1979, photo1984])
      await handlers["media.process-photo"]({ mediaId: id }, ctx().c);
  });
  beforeEach(() => {
    store = galleryStore;
    setStorage(store);
  });

  it("lists ready items newest first, with tile links, filtered by era and year", async () => {
    const all = await listGallery(alice.id, A.school.id, {});
    const ids = all.tiles.map((t) => t.id);
    expect(ids.indexOf(photo1984)).toBeLessThan(ids.indexOf(photo1979));
    const tile = all.tiles.find((t) => t.id === photo1979)!;
    expect(tile).toMatchObject({ caption: "Homecoming", uploaderName: "Alice", takenYear: 1979 });
    expect(tile.thumbUrl).toContain(thumbKey(A.school.id, photo1979));

    const era = await listGallery(alice.id, A.school.id, { eraId: otherEraA.id });
    expect(era.tiles.map((t) => t.id)).toContain(photo1984);
    expect(era.tiles.map((t) => t.id)).not.toContain(photo1979);
    const year = await listGallery(alice.id, A.school.id, { year: 1979 });
    expect(year.tiles.map((t) => t.id)).toContain(photo1979);
    expect(year.tiles.map((t) => t.id)).not.toContain(photo1984);
    expect(await galleryYears(alice.id, A.school.id)).toEqual(expect.arrayContaining([1979, 1984]));
  });

  it("pages with a cursor without repeating items", async () => {
    const first = await listGallery(alice.id, A.school.id, {});
    expect(first.nextCursor).toBeNull(); // fewer than a page so far
    const { tiles } = await listGallery(alice.id, A.school.id, {
      cursor: Buffer.from(
        `${new Date(Date.now() + 60_000).toISOString()}|ffffffff-ffff-ffff-ffff-ffffffffffff`,
      ).toString("base64url"),
    });
    expect(tiles.length).toBe(first.tiles.length);
    expect((await listGallery(alice.id, A.school.id, { cursor: "garbage" })).tiles.length).toBe(
      first.tiles.length,
    );
  });

  it("a member of another school sees nothing, even by ID", async () => {
    expect((await listGallery(bob.id, A.school.id, {})).tiles).toEqual([]);
    expect(await getMediaView(bob.id, A.school.id, photo1979, { canModerate: false })).toBeNull();
    expect(await getMediaView(bob.id, B.school.id, photo1979, { canModerate: false })).toBeNull();
    expect(await downloadLink(bob.id, photo1979)).toBeNull();
  });

  it("downloads the original under its own name, and records it", async () => {
    const link = await downloadLink(al.id, photo1979);
    expect(link).toContain(`download=homecoming.jpg`);
    expect(link).toContain("ttl=300");
    const [entry] = await ownerDb
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "media.downloaded"), eq(auditLog.targetId, photo1979)));
    expect(entry.actorId).toBe(al.id);
  });

  it("the uploader and moderators can edit; other members cannot", async () => {
    expect(
      await updateMedia(al.id, A.school.id, photo1979, {
        caption: "Hacked",
        takenYear: 1999,
        eraIds: [],
      }),
    ).toBe(false);
    expect(
      await updateMedia(alice.id, A.school.id, photo1979, {
        caption: "Homecoming '79",
        takenYear: 1979,
        eraIds: [A.era.id, otherEraA.id],
      }),
    ).toBe(true);
    expect(
      await updateMedia(mo.id, A.school.id, photo1979, {
        caption: "Homecoming 1979",
        takenYear: 1979,
        eraIds: [A.era.id, B.era.id],
      }),
    ).toBe(true);
    const view = await getMediaView(alice.id, A.school.id, photo1979, { canModerate: false });
    expect(view?.item.caption).toBe("Homecoming 1979");
    expect(view?.eraIds).toEqual([A.era.id]); // B's era silently dropped
    expect(view?.canEdit).toBe(true);
    expect(
      (await getMediaView(al.id, A.school.id, photo1979, { canModerate: false }))?.canEdit,
    ).toBe(false);
  });

  it("removing hides the item at once and schedules the purge; the purge deletes the files", async () => {
    expect(await removeMedia(al.id, photo1979, null)).toBe("not_found"); // not al's
    expect(await removeMedia(mo.id, photo1979, "duplicate")).toBe("removed");
    expect(await removeMedia(mo.id, photo1979, null)).toBe("already_removed");
    expect((await listGallery(alice.id, A.school.id, {})).tiles.map((t) => t.id)).not.toContain(
      photo1979,
    );
    expect(await downloadLink(alice.id, photo1979)).toBeNull();

    const purge = (await jobsFor(photo1979)).find((j) => j.name === "media.purge")!;
    expect(purge.start_after.getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000);

    const r = await row(photo1979);
    expect(store.objects.has(r.originalKey)).toBe(true);
    await handlers["media.purge"]({ mediaId: photo1979 }, ctx().c);
    expect(await row(photo1979)).toBeUndefined();
    expect([...store.objects.keys()].some((k) => k.includes(photo1979))).toBe(false);
    const eraLinks = await ownerDb.select().from(mediaEras).where(eq(mediaEras.mediaId, photo1979));
    expect(eraLinks).toEqual([]);
  });
});

describe("housekeeping (worker)", () => {
  it("abandons uploads nobody finished after two days", async () => {
    const started = await startUpload(alice.id, A.school.id, input());
    if (!started.ok) throw new Error(started.error);
    await ownerDb
      .update(mediaItems)
      .set({ createdAt: sql`now() - interval '3 days'` })
      .where(eq(mediaItems.id, started.mediaId));
    await handlers["media.cleanup"]({}, ctx().c);
    expect(await row(started.mediaId)).toBeUndefined();
    expect(store.uploads.size).toBe(0);
  });

  it("fails items stuck in processing and queues overdue purges", async () => {
    const stuck = await upload(alice.id, A.school.id, await jpegWithGps());
    await ownerPool.query(
      `alter table media_items disable trigger media_items_touch_updated_at;
       update media_items set updated_at = now() - interval '1 day' where id = '${stuck}';
       alter table media_items enable trigger media_items_touch_updated_at;`,
    );
    const gone = await upload(alice.id, A.school.id, await jpegWithGps());
    await removeMedia(alice.id, gone, null);
    await ownerDb
      .update(mediaItems)
      .set({ removedAt: sql`now() - interval '20 days'` })
      .where(eq(mediaItems.id, gone));

    const { c, sent } = ctx();
    await handlers["media.cleanup"]({}, c);
    expect((await row(stuck)).status).toBe("failed");
    expect(sent).toContainEqual(
      expect.objectContaining({ name: "media.purge", payload: { mediaId: gone } }),
    );
  });
});
