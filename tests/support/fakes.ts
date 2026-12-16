/**
 * In-memory stand-ins for R2 and Mux, so tests exercise the real upload and
 * processing code without network access or accounts.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ObjectStorage, UploadedPart } from "../../src/server/media/storage";
import type { VideoAsset, VideoService } from "../../src/server/media/video";

type Upload = { key: string; contentType: string; parts: Map<number, Buffer> };

export class MemoryStorage implements ObjectStorage {
  objects = new Map<string, { body: Buffer; contentType: string }>();
  uploads = new Map<string, Upload>();

  async createMultipartUpload(key: string, contentType: string) {
    const id = randomUUID();
    this.uploads.set(id, { key, contentType, parts: new Map() });
    return id;
  }
  async presignUploadPart(key: string, uploadId: string, partNumber: number, expires: number) {
    return `memory://upload/${uploadId}/${partNumber}?key=${encodeURIComponent(key)}&ttl=${expires}`;
  }
  /** What a browser does with a part link. */
  putPart(uploadId: string, partNumber: number, body: Buffer) {
    const u = this.uploads.get(uploadId);
    if (!u) throw new Error("no such upload");
    u.parts.set(partNumber, body);
  }
  async listParts(_key: string, uploadId: string): Promise<UploadedPart[]> {
    const u = this.uploads.get(uploadId);
    if (!u) return [];
    return [...u.parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([partNumber, body]) => ({
        partNumber,
        size: body.length,
        etag: createHash("md5").update(body).digest("hex"),
      }));
  }
  async completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]) {
    const u = this.uploads.get(uploadId);
    if (!u || u.key !== key) throw new Error("NoSuchUpload");
    const body = Buffer.concat(parts.map((p) => u.parts.get(p.partNumber)!));
    this.objects.set(key, { body, contentType: u.contentType });
    this.uploads.delete(uploadId);
  }
  async abortMultipartUpload(_key: string, uploadId: string) {
    this.uploads.delete(uploadId);
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.body.length, contentType: o.contentType } : null;
  }
  async presignGet(
    key: string,
    opts: { expiresInSeconds: number; downloadFilename?: string; contentType?: string },
  ) {
    const q = new URLSearchParams({ ttl: String(opts.expiresInSeconds) });
    if (opts.downloadFilename) q.set("download", opts.downloadFilename);
    return `memory://get/${key}?${q}`;
  }
  async getBytes(key: string) {
    const o = this.objects.get(key);
    if (!o) throw new Error(`NoSuchKey ${key}`);
    return Buffer.from(o.body);
  }
  async put(key: string, body: Buffer, contentType: string) {
    this.objects.set(key, { body: Buffer.from(body), contentType });
  }
  async deletePrefix(prefix: string) {
    let n = 0;
    for (const k of [...this.objects.keys()]) {
      if (k.startsWith(prefix)) {
        this.objects.delete(k);
        n++;
      }
    }
    return n;
  }
}

export class FakeVideoService implements VideoService {
  assets = new Map<string, VideoAsset & { inputUrl: string; passthrough: string }>();
  deleted: string[] = [];

  async createAsset(inputUrl: string, passthrough: string) {
    const a = {
      id: `asset_${randomUUID().replace(/-/g, "")}`,
      status: "preparing" as const,
      playbackId: null,
      durationS: null,
      width: null,
      height: null,
      errors: [],
      inputUrl,
      passthrough,
    };
    this.assets.set(a.id, a);
    return a;
  }
  async getAsset(id: string) {
    return this.assets.get(id) ?? null;
  }
  async deleteAsset(id: string) {
    this.assets.delete(id);
    this.deleted.push(id);
  }
  finish(id: string, patch: Partial<VideoAsset>) {
    const a = this.assets.get(id)!;
    Object.assign(a, patch);
  }
}
