/**
 * Video streaming through Mux.
 *
 * The original stays in our R2 bucket (downloads come from there). Mux gets a
 * short-lived link to it, makes streaming copies at several qualities, and
 * plays them back only with a token we sign ("signed playback policy"), so a
 * copied video link is useless to anyone outside the school.
 *
 * Like storage, code depends on the VideoService interface so tests use a fake
 * and Cloudflare Stream could replace Mux later.
 */
import Mux from "@mux/ts";
import { env } from "../env";

export type VideoAsset = {
  id: string;
  status: "preparing" | "ready" | "errored";
  /** The signed playback ID, once ready. */
  playbackId: string | null;
  durationS: number | null;
  width: number | null;
  height: number | null;
  errors: string[];
};

export interface VideoService {
  /** Start encoding from a URL Mux can fetch. passthrough comes back on webhooks. */
  createAsset(inputUrl: string, passthrough: string): Promise<VideoAsset>;
  /** Null if Mux no longer has the asset. */
  getAsset(assetId: string): Promise<VideoAsset | null>;
  deleteAsset(assetId: string): Promise<void>;
}

function toAsset(a: Mux.Video.Asset): VideoAsset {
  const signed = a.playback_ids?.find((p) => p.policy === "signed");
  const video = a.tracks?.find((t) => t.type === "video");
  return {
    id: a.id,
    status: a.status,
    playbackId: signed?.id ?? null,
    durationS: a.duration ?? null,
    width: video?.max_width ?? null,
    height: video?.max_height ?? null,
    errors: a.errors?.messages ?? [],
  };
}

export class MuxVideoService implements VideoService {
  constructor(private readonly mux: Mux) {}

  static fromEnv(): MuxVideoService {
    const e = env("mux");
    return new MuxVideoService(
      new Mux({ tokenId: e.MUX_TOKEN_ID, tokenSecret: e.MUX_TOKEN_SECRET }),
    );
  }

  async createAsset(inputUrl: string, passthrough: string) {
    const asset = await this.mux.video.assets.create({
      inputs: [{ url: inputUrl }],
      playback_policies: ["signed"],
      // "basic" encoding is free and suits phone clips and digitized tape.
      video_quality: "basic",
      max_resolution_tier: "1080p",
      passthrough,
    });
    return toAsset(asset);
  }

  async getAsset(assetId: string) {
    try {
      return toAsset(await this.mux.video.assets.retrieve(assetId));
    } catch (err) {
      if (err instanceof Mux.NotFoundError) return null;
      throw err;
    }
  }

  async deleteAsset(assetId: string) {
    try {
      await this.mux.video.assets.delete(assetId);
    } catch (err) {
      if (!(err instanceof Mux.NotFoundError)) throw err;
    }
  }
}

let current: VideoService | undefined;
export function videoService(): VideoService {
  current ??= MuxVideoService.fromEnv();
  return current;
}
export function setVideoService(v: VideoService | undefined) {
  current = v;
}

// ---------------------------------------------------------------------------
// Playback tokens (web app)
// ---------------------------------------------------------------------------

export type PlaybackTokens = { playback: string; thumbnail: string; storyboard: string };

/** How long a signed playback token lasts: long enough to watch a full-game film. */
export const PLAYBACK_TOKEN_TTL = "4h";

let signer: Mux | undefined;

/**
 * Tokens for Mux Player: one each for the video stream, the poster image and
 * the scrubbing previews. Signed locally with our signing key (no API call).
 */
export async function playbackTokens(playbackId: string): Promise<PlaybackTokens> {
  const e = env("muxPlayback");
  signer ??= new Mux({
    tokenId: "unused",
    tokenSecret: "unused",
    jwtSigningKey: e.MUX_SIGNING_KEY_ID,
    jwtPrivateKey: e.MUX_SIGNING_KEY_PRIVATE,
  });
  const tokens = await signer.jwt.signPlaybackId(playbackId, {
    type: ["video", "thumbnail", "storyboard"],
    expiration: PLAYBACK_TOKEN_TTL,
  });
  if (!tokens["playback-token"] || !tokens["thumbnail-token"] || !tokens["storyboard-token"]) {
    throw new Error("Mux did not return every playback token");
  }
  return {
    playback: tokens["playback-token"],
    thumbnail: tokens["thumbnail-token"],
    storyboard: tokens["storyboard-token"],
  };
}

/**
 * A poster frame for the worker to store as the gallery tile. Signed for a few
 * minutes only; the worker fetches it straight away.
 */
export async function posterUrl(playbackId: string, width = 640): Promise<string> {
  const e = env("muxPlayback");
  signer ??= new Mux({
    tokenId: "unused",
    tokenSecret: "unused",
    jwtSigningKey: e.MUX_SIGNING_KEY_ID,
    jwtPrivateKey: e.MUX_SIGNING_KEY_PRIVATE,
  });
  const token = await signer.jwt.signPlaybackId(playbackId, {
    type: "thumbnail",
    expiration: "10m",
    params: { width: String(width) },
  });
  return `https://image.mux.com/${playbackId}/thumbnail.webp?token=${token}`;
}

/** Verify a webhook from Mux and return the event (throws if forged or stale). */
export async function verifyMuxWebhook(body: string, headers: Headers) {
  const mux = new Mux({ tokenId: "unused", tokenSecret: "unused" });
  return mux.webhooks.unwrap(body, headers, env("muxWebhook").MUX_WEBHOOK_SECRET);
}
