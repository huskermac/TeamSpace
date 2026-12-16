"use client";
/**
 * Mux Player: adaptive streaming (quality follows the viewer's connection).
 * Every request it makes carries a signed token minted for this page view.
 */
import MuxPlayer from "@mux/mux-player-react";

export function VideoPlayer({
  playbackId,
  tokens,
  title,
}: {
  playbackId: string;
  tokens: { playback: string; thumbnail: string; storyboard: string };
  title: string;
}) {
  return (
    <MuxPlayer
      playbackId={playbackId}
      tokens={tokens}
      metadata={{ video_title: title }}
      streamType="on-demand"
      accentColor="#7a1f2b"
      style={{ width: "100%", aspectRatio: "16 / 9" }}
    />
  );
}
