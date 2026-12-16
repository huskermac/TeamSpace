# How photos and videos work

This explains the gallery built in Phase 1 for a reader who knows application architecture but not
this codebase. The plan it implements is section 7 of [architecture.md](architecture.md); the
tenancy model it builds on is [foundations.md](foundations.md).

## The pieces

```
 Browser ──(1) "I want to upload game.mp4, 2.1 GB"──▶ Web app ── checks membership, records the item
    │                                                    │
    │◀────────(2) signed links, one per 8 MB part ───────┘
    │
    └──(3) parts go straight to ──▶ Cloudflare R2 (private bucket)
                                        │
 Browser ──(4) "done" ──▶ Web app ── lists the parts in R2, assembles the file, checks its size,
                                      marks it "processing" and queues a job (same transaction)
                                        │
                                   Worker ──▶ photo: tile + screen copy, date, remove GPS location
                                        └───▶ video: hands Mux a 6-hour link to the original
                                                       Mux encodes ──▶ webhook ──▶ worker marks "ready"
```

Three rules from the architecture hold throughout:

1. **Files never pass through our servers.** The browser sends them straight to storage, using links
   that each allow one operation on one object for a few minutes. The web app only signs links and
   checks results, so a 4 GB video costs the app no memory or bandwidth.
2. **Every link is signed only after the membership check.** Each request goes through
   `withUser()` (Row-Level Security) first; a link is minted only for an item that query returned.
3. **The original is always kept**, at full quality, in our own bucket. Downloads give back the
   original. Mux holds streaming copies only, so Mux could be replaced by Cloudflare Stream without
   losing anything.

## Uploading, step by step

**Large files go up in parts** (S3 "multipart upload"): 8 MB each, so a 4 GB video is 512 parts.
The browser sends four parts at a time. Each part is retried on its own (up to six times, with
increasing pauses), so a dropped phone connection costs at most a few parts, not the whole file.

**Resuming.** The browser remembers, on that device, which upload a file belongs to (by name, size
and date). Choosing the same file again asks the server which parts already arrived
(`GET /api/uploads/{id}`) and sends only the rest. An upload left unfinished for two days is
cleaned up by the worker.

**The server does not take the browser's word for anything.** On "done" it lists the parts that
are really in storage, checks they are complete and add up to the declared size, assembles them,
and checks the stored size again before the item moves on. A file that does not match is deleted.

**Limits.** Photos up to 100 MB (high-resolution scans), videos up to 4 GB (about 4.3 GB). The
database enforces these too. Accepted types: JPEG, HEIC/HEIF, PNG, WebP, GIF, AVIF, TIFF; MP4, MOV,
WebM, AVI, MKV, MPEG, 3GP, WMV. Each member may start 500 uploads a day, so a stolen account cannot
fill the bucket.

## Processing (the worker)

**Photos** (`media.process-photo`): the worker reads the original and makes two WebP copies, a
480-pixel tile for the gallery and a 2048-pixel version for viewing, turned upright using the
camera's orientation flag and with all metadata removed. It reads the date the photo was taken from
its EXIF data and uses the year unless the uploader typed one. iPhone HEIC photos are decoded with a
WebAssembly HEIC decoder first, because the image library's standard build cannot read them.

**Location data.** Phones record where a photo was taken. Members share old team photos, not their
home address, so by default the worker also removes GPS location from the **original**. It does
this without re-encoding: it blanks the location fields inside the file, leaving every other byte
(and the picture) exactly as uploaded, then re-reads the file to confirm the location is gone. The
uploader can tick "Keep GPS location in my original photos" to opt out. The rare file whose layout
defeats this keeps its original and records that, visible to the uploader. Video originals keep
their metadata in this version (see "Not in this version").

**Videos** (`media.ingest-video`, then `media.sync-video`): the worker creates a Mux asset from a
six-hour link to the original, with **signed playback** (a copied video address is useless without
a token we sign) and Mux's free "basic" encoding, up to 1080p. When Mux finishes it calls our
webhook (`/api/webhooks/mux`), which only queues a check; the worker then asks Mux for the asset's
real state, stores a poster frame as the gallery tile, and marks the video ready. The worker also
schedules that check itself a minute after ingest and keeps retrying with growing pauses, so a
missed webhook, or local development where Mux cannot reach us, still finishes.

**Failures.** A file that is not a real image or video is marked failed straight away. Temporary
problems (a network blip) retry automatically. Failed items are visible only to the uploader (with
the reason) and moderators. An hourly housekeeping job marks anything stuck in processing for 12
hours as failed.

## Viewing and downloading

- **Gallery** (`/s/{school}/gallery`): newest first, 48 per page, filterable by era, year and
  type. Tiles load through links signed for 30 minutes. Links are signed against a time rounded to
  the quarter hour, so they stay identical for that window and the browser can cache tiles
  between page views.
- **Photo or video page** (`/s/{school}/media/{id}`): the screen-sized photo, or Mux Player with
  adaptive streaming (quality follows the viewer's connection). Playback tokens last four hours, so
  a full-game film can be watched in one sitting.
- **Download** (`/api/media/{id}/download`): signs a five-minute link to the original only when the
  button is clicked, so it saves under its original name. Every download is recorded in the audit
  log.

## Editing and removing

The uploader can change the caption, year and eras of their own items; moderators and admins can
for any item in their school. Removing takes the item out of the gallery at once and is recorded
in the audit log (with a reason, when a moderator does it). The files and the Mux asset are deleted
**14 days later** by the worker (`media.purge`), so a mistaken removal can still be undone by the
platform admin in that window. The hourly housekeeping job catches any purge that was missed.

## How one school is kept away from another's media

The same three layers as the rest of TeamSpace ([foundations.md](foundations.md)), plus storage:

1. **Row-Level Security** (`drizzle/0005_media_security.sql`). Members see their school's ready
   items; unfinished and failed uploads only their uploader and moderators; removed items only
   moderators. Pending, suspended and outside users see nothing. The web app may create upload rows
   (as itself, in a school it is active in, with nothing pre-filled) and edit caption and year,
   nothing more. Finishing, cancelling and removing go through database functions that check the
   rules themselves.
2. **Structural guarantees.** Every storage key must be
   `schools/{school_id}/media/{item_id}/...`, enforced by check constraints, so no row can point at
   another school's files, even if written by the owner connection. Eras attach to items with
   composite foreign keys, so an item cannot be tagged with another school's era.
3. **Storage.** The bucket is private and has no public access. A link is signed only after a
   query through RLS has returned the item, and expires in minutes.

`tests/tenant-isolation.test.ts` and `tests/media.test.ts` check all of this against a real
database, with R2 and Mux replaced by in-memory stand-ins.

## Configuration

| Setting | What |
| ------- | ---- |
| R2 bucket per environment | `teamspace-dev`, `teamspace-staging`, `teamspace-prod`; private, with the CORS policy below |
| R2 API token per bucket | "Object Read & Write", limited to that one bucket |
| Mux environments | "Development" for dev and staging; "Production" for prod |
| Keys | `R2_*` and `MUX_*` in Infisical: see the catalogue in [secrets.md](secrets.md) |

The **CORS policy** lets browsers on our own site send parts to the bucket and read tiles. In the
Cloudflare dashboard: R2 → the bucket → Settings → CORS Policy → Add CORS policy → JSON:

```json
[
  {
    "AllowedOrigins": ["https://theoldcrew.com"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

with `AllowedOrigins` set per bucket: dev `["http://localhost:3000"]`; staging
`["https://*.up.railway.app"]` (staging and every PR preview); production the real domain plus
Railway's production address until the domain is live.

## Not in this version

- Albums, people tagging, comments and the "new uploads" email (Phase 2 in the roadmap).
- Bulk album download as a zip (Phase 2).
- Duplicate detection: a checksum of every photo is already stored to make it possible later.
- Removing location metadata from **video** originals. Streams from Mux carry none, but a
  downloaded original phone video still includes where it was filmed. Doing it needs the worker to
  rewrite the whole file (up to 4 GB); planned as a follow-up.
- A nightly copy of originals to a second provider (Phase 2 backups).
