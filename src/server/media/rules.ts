/**
 * Upload rules shared by the browser (to fail fast with a clear message) and
 * the server (which enforces them; the database enforces the size limits too).
 * No server-only imports here: the upload page bundles this file.
 */

/** 100 MiB: plenty for high-resolution scans of old prints. */
export const MAX_PHOTO_BYTES = 100 * 1024 * 1024;
/** 4 GiB (about 4.3 GB): the agreed cap for a video. */
export const MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Accepted file types. Anything else is refused before upload. These are only
 * the browser's claim: the worker decodes every photo and Mux every video, and
 * a file that is not what it says ends up "failed", never shown.
 */
export const PHOTO_TYPES: Record<string, string[]> = {
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
  "image/heic": [".heic"],
  "image/heif": [".heif"],
  "image/avif": [".avif"],
  "image/tiff": [".tif", ".tiff"],
};
export const VIDEO_TYPES: Record<string, string[]> = {
  "video/mp4": [".mp4", ".m4v"],
  "video/quicktime": [".mov"],
  "video/webm": [".webm"],
  "video/x-msvideo": [".avi"],
  "video/x-matroska": [".mkv"],
  "video/mpeg": [".mpg", ".mpeg"],
  "video/3gpp": [".3gp"],
  "video/x-ms-wmv": [".wmv"],
};

export type MediaKind = "photo" | "video";

/** What the file picker accepts. */
export const ACCEPT_ATTRIBUTE = [
  ...Object.keys(PHOTO_TYPES),
  ...Object.keys(VIDEO_TYPES),
  ...Object.values(PHOTO_TYPES).flat(),
  ...Object.values(VIDEO_TYPES).flat(),
].join(",");

function extensionOf(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i < 0 ? "" : filename.slice(i).toLowerCase();
}

/**
 * Work out the kind and a normalized content type. Browsers sometimes report
 * no type (HEIC on Windows, MKV), so the extension is the fallback.
 */
export function classify(
  filename: string,
  declaredType: string,
): { kind: MediaKind; contentType: string } | null {
  const type = declaredType.toLowerCase().split(";")[0].trim();
  if (PHOTO_TYPES[type]) return { kind: "photo", contentType: type };
  if (VIDEO_TYPES[type]) return { kind: "video", contentType: type };
  const ext = extensionOf(filename);
  for (const [t, exts] of Object.entries(PHOTO_TYPES)) {
    if (exts.includes(ext)) return { kind: "photo", contentType: t };
  }
  for (const [t, exts] of Object.entries(VIDEO_TYPES)) {
    if (exts.includes(ext)) return { kind: "video", contentType: t };
  }
  return null;
}

export function maxBytes(kind: MediaKind): number {
  return kind === "photo" ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES;
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

/**
 * Multipart part size. Small enough that a dropped phone connection loses
 * little (each part is retried on its own), large enough to stay well under
 * the storage limit of 10,000 parts. 8 MiB gives 512 parts for a 4 GiB video.
 */
export const MIN_PART_BYTES = 8 * 1024 * 1024;
export const MAX_PARTS = 10_000;
export function partSizeFor(size: number): number {
  const needed = Math.ceil(size / MAX_PARTS);
  return Math.max(MIN_PART_BYTES, Math.ceil(needed / (1024 * 1024)) * 1024 * 1024);
}
export function partCountFor(size: number, partSize = partSizeFor(size)): number {
  return Math.max(1, Math.ceil(size / partSize));
}

/** Uploads one person may start per 24 hours (a stolen account cannot fill the bucket). */
export const DAILY_UPLOAD_LIMIT = 500;
