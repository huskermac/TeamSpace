/**
 * File storage (Cloudflare R2, through its S3-compatible API).
 *
 * The bucket is private. Browsers never get storage credentials: they get
 * pre-signed links, each valid for one operation on one object for a few
 * minutes, and only after the server has checked membership.
 *
 * Code depends on the ObjectStorage interface, not on R2, so tests use an
 * in-memory fake and a move to AWS S3 or Backblaze B2 is a configuration
 * change (all three speak the S3 API).
 *
 * Object layout (enforced by check constraints on media_items):
 *   schools/{school_id}/media/{media_id}/original     the file as uploaded
 *   schools/{school_id}/media/{media_id}/thumb.webp   gallery tile
 *   schools/{school_id}/media/{media_id}/display.webp screen-sized photo
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  NotFound,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../env";

export type UploadedPart = { partNumber: number; etag: string; size: number };

export interface ObjectStorage {
  createMultipartUpload(key: string, contentType: string): Promise<string>;
  presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSeconds: number,
  ): Promise<string>;
  /** Parts stored so far (all pages). Empty if the upload no longer exists. */
  listParts(key: string, uploadId: string): Promise<UploadedPart[]>;
  completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<void>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
  /** Size and type of a stored object, or null if it does not exist. */
  head(key: string): Promise<{ size: number; contentType: string | null } | null>;
  /**
   * A link to read one object. With downloadFilename the browser saves it
   * under that name instead of displaying it.
   */
  presignGet(
    key: string,
    opts: { expiresInSeconds: number; downloadFilename?: string; contentType?: string },
  ): Promise<string>;
  getBytes(key: string): Promise<Buffer>;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Delete every object whose key starts with prefix. Returns how many. */
  deletePrefix(prefix: string): Promise<number>;
}

export function mediaPrefix(schoolId: string, mediaId: string): string {
  return `schools/${schoolId}/media/${mediaId}/`;
}
export function originalKey(schoolId: string, mediaId: string): string {
  return `${mediaPrefix(schoolId, mediaId)}original`;
}
export function thumbKey(schoolId: string, mediaId: string): string {
  return `${mediaPrefix(schoolId, mediaId)}thumb.webp`;
}
export function displayKey(schoolId: string, mediaId: string): string {
  return `${mediaPrefix(schoolId, mediaId)}display.webp`;
}

/**
 * A Content-Disposition header that saves the file under its original name.
 * The ASCII fallback drops anything that could break the header; filename*
 * carries the exact name for modern browsers.
 */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%;]/g, "_") || "download";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * Signing links against a time rounded down to the quarter hour keeps a link
 * identical for that window, so browsers can cache thumbnails between page
 * views instead of downloading them again on every visit.
 */
const SIGNING_WINDOW_MS = 15 * 60 * 1000;
function signingDate(now = Date.now()): Date {
  return new Date(Math.floor(now / SIGNING_WINDOW_MS) * SIGNING_WINDOW_MS);
}

function isNotFound(err: unknown): boolean {
  return (
    err instanceof NotFound ||
    err instanceof NoSuchKey ||
    (err instanceof S3ServiceException &&
      (err.$metadata.httpStatusCode === 404 || err.name === "NoSuchUpload"))
  );
}

export class S3Storage implements ObjectStorage {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  static fromEnv(): S3Storage {
    const e = env("storage");
    const client = new S3Client({
      region: "auto", // R2 ignores the region, the SDK requires one
      endpoint: e.R2_ENDPOINT ?? `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      forcePathStyle: !!e.R2_ENDPOINT,
      credentials: { accessKeyId: e.R2_ACCESS_KEY_ID, secretAccessKey: e.R2_SECRET_ACCESS_KEY },
      // Newer AWS SDKs add checksum headers to every request by default. A
      // browser uploading through a pre-signed link cannot send them, and R2
      // does not need them, so only send checksums where the API requires one.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
    return new S3Storage(client, e.R2_BUCKET);
  }

  async createMultipartUpload(key: string, contentType: string) {
    const res = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
    );
    if (!res.UploadId) throw new Error("storage did not return an upload ID");
    return res.UploadId;
  }

  presignUploadPart(key: string, uploadId: string, partNumber: number, expiresInSeconds: number) {
    return getSignedUrl(
      this.client,
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async listParts(key: string, uploadId: string) {
    const parts: UploadedPart[] = [];
    let marker: string | undefined;
    try {
      for (;;) {
        const res = await this.client.send(
          new ListPartsCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumberMarker: marker,
          }),
        );
        for (const p of res.Parts ?? []) {
          if (p.PartNumber && p.ETag) {
            parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? 0 });
          }
        }
        if (!res.IsTruncated || !res.NextPartNumberMarker) break;
        marker = res.NextPartNumberMarker;
      }
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]) {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string) {
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
      );
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async head(key: string) {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: res.ContentLength ?? 0, contentType: res.ContentType ?? null };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  presignGet(
    key: string,
    opts: { expiresInSeconds: number; downloadFilename?: string; contentType?: string },
  ) {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: opts.downloadFilename
          ? attachmentDisposition(opts.downloadFilename)
          : undefined,
        ResponseContentType: opts.contentType,
      }),
      // Downloads are signed fresh at click time; view links use the rounded
      // signing time (see signingDate) so they can be cached.
      opts.downloadFilename
        ? { expiresIn: opts.expiresInSeconds }
        : {
            expiresIn: opts.expiresInSeconds + SIGNING_WINDOW_MS / 1000,
            signingDate: signingDate(),
          },
    );
  }

  async getBytes(key: string) {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!res.Body) throw new Error(`empty body for ${key}`);
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async put(key: string, body: Buffer, contentType: string) {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async deletePrefix(prefix: string) {
    if (!/^schools\/[0-9a-f-]{36}\/media\/[0-9a-f-]{36}\/$/.test(prefix)) {
      // Never delete anything wider than one media item's folder.
      throw new Error(`refusing to delete outside one media item: ${prefix}`);
    }
    let deleted = 0;
    let token: string | undefined;
    do {
      const list = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      const keys = (list.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k);
      if (keys.length) {
        await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        deleted += keys.length;
      }
      token = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (token);
    return deleted;
  }
}

let current: ObjectStorage | undefined;

/** The configured storage. Fails with a clear message if R2 is not configured. */
export function storage(): ObjectStorage {
  current ??= S3Storage.fromEnv();
  return current;
}

/** Tests swap in a fake. */
export function setStorage(s: ObjectStorage | undefined) {
  current = s;
}
