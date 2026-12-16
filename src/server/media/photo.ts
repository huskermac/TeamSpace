/**
 * Photo processing (worker only): reads the original from storage, makes the
 * gallery tile and the screen-sized copy, reads when the photo was taken, and
 * removes GPS location from the original unless the uploader chose to keep it.
 *
 * The copies are WebP with all metadata stripped (sharp drops EXIF unless asked
 * to keep it), rotated upright according to the camera's orientation flag.
 */
import { createHash } from "node:crypto";
import exifr from "exifr";
import sharp from "sharp";
import { scrubLocation } from "./location";

export const THUMB_SIZE = 480;
export const DISPLAY_SIZE = 2048;

/** The file is not a usable image; retrying will not help. */
export class UnprocessableMediaError extends Error {}

export type PhotoResult = {
  thumb: Buffer;
  display: Buffer;
  width: number;
  height: number;
  takenAt: Date | null;
  hadLocation: boolean;
  /** Set when the original was changed (location removed) and must be stored again. */
  newOriginal: Buffer | null;
  /** True if location was found but could not be removed from the original. */
  locationRemains: boolean;
  checksumSha256: string;
};

const HEIF_TYPES = new Set(["image/heic", "image/heif"]);

/**
 * The EXIF blocks to read. exifr understands JPEG, HEIC, PNG and TIFF files
 * directly but not WebP, so the EXIF that sharp extracts is read as well.
 */
async function exifSources(buf: Buffer): Promise<Buffer[]> {
  const sources = [buf];
  try {
    const exif = (await sharp(buf).metadata()).exif;
    if (exif)
      sources.push(exif.subarray(0, 6).toString("latin1") === "Exif\0\0" ? exif.subarray(6) : exif);
  } catch {
    // sharp cannot open it (HEIC): exifr reads those directly.
  }
  return sources;
}

/** Does the file carry GPS coordinates? Exported for tests. */
export async function hasGps(buf: Buffer): Promise<boolean> {
  for (const src of await exifSources(buf)) {
    try {
      const gps = await exifr.gps(src);
      if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude)) return true;
    } catch {
      // unreadable by exifr: try the next source
    }
  }
  return false;
}

async function readTakenAt(buf: Buffer): Promise<Date | null> {
  for (const src of await exifSources(buf)) {
    try {
      const tags = await exifr.parse(src, { pick: ["DateTimeOriginal", "CreateDate"] });
      const d: unknown = tags?.DateTimeOriginal ?? tags?.CreateDate;
      if (d instanceof Date && !Number.isNaN(d.getTime()) && d.getFullYear() >= 1850) return d;
    } catch {
      // No EXIF, or unreadable: not an error, old scans have none.
    }
  }
  return null;
}

/**
 * Something sharp can decode. Prebuilt sharp reads JPEG, PNG, WebP, GIF, AVIF
 * and TIFF, but not the HEVC-based HEIC that iPhones produce, so those are
 * first converted with a WebAssembly decoder.
 */
async function decodable(original: Buffer, contentType: string): Promise<Buffer> {
  const tryHeic = async () => {
    const { default: convert } = await import("heic-convert");
    const out = await convert({ buffer: original, format: "JPEG", quality: 0.92 });
    return Buffer.from(out);
  };
  if (HEIF_TYPES.has(contentType)) {
    try {
      return await tryHeic();
    } catch {
      return original; // maybe it is an AVIF-coded HEIF, which sharp can read
    }
  }
  return original;
}

export async function processPhoto(
  original: Buffer,
  opts: { contentType: string; keepLocation: boolean },
): Promise<PhotoResult> {
  const source = await decodable(original, opts.contentType);

  let width: number;
  let height: number;
  let thumb: Buffer;
  let display: Buffer;
  try {
    const meta = await sharp(source, { failOn: "error" }).metadata();
    if (!meta.width || !meta.height) throw new Error("no dimensions");
    // Orientations 5-8 are rotated by 90 degrees: width and height swap.
    const swap = (meta.orientation ?? 1) >= 5;
    width = swap ? meta.height : meta.width;
    height = swap ? meta.width : meta.height;
    const base = () => sharp(source, { failOn: "error" }).rotate();
    thumb = await base()
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();
    display = await base()
      .resize(DISPLAY_SIZE, DISPLAY_SIZE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
  } catch (err) {
    throw new UnprocessableMediaError(
      `This file could not be read as an image (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  const takenAt = await readTakenAt(original);
  const hadLocation = await hasGps(original);
  let newOriginal: Buffer | null = null;
  let locationRemains = false;
  if (hadLocation && !opts.keepLocation) {
    const copy = Buffer.from(original);
    scrubLocation(copy);
    if (await hasGps(copy)) {
      locationRemains = true; // unusual layout: keep the original, report it
    } else {
      newOriginal = copy;
    }
  }
  const finalOriginal = newOriginal ?? original;
  return {
    thumb,
    display,
    width,
    height,
    takenAt,
    hadLocation,
    newOriginal,
    locationRemains,
    checksumSha256: createHash("sha256").update(finalOriginal).digest("hex"),
  };
}

/** A gallery tile from a video poster frame. */
export async function posterTile(poster: Buffer): Promise<Buffer> {
  return sharp(poster)
    .resize(THUMB_SIZE, THUMB_SIZE, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();
}
