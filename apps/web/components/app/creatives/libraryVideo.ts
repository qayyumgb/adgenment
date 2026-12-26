"use client";

import type { AdAccount, useApiClient } from "@/lib/api";
import { classifyOrientation, readVideoMetadata } from "./media";

type Api = ReturnType<typeof useApiClient>;

/** Where a library video is uploaded: Meta, or a TikTok ad account. */
export type VideoTarget = { platform: "META" } | { platform: "TIKTOK"; adAccount: AdAccount };

/**
 * The accounts a library video can go to, for the client in view. A video
 * goes to one of them; using it on the other platform later copies it there.
 */
export function videoTargets(accounts: AdAccount[] | null | undefined): { meta: boolean; tiktok: AdAccount | null } {
  const live = (accounts ?? []).filter((a) => a.isActive);
  return { meta: live.some((a) => a.platform === "META"), tiktok: live.find((a) => a.platform === "TIKTOK") ?? null };
}

/** A frame of the video as a JPEG (its poster), or null when the browser can't read it. */
export function captureFrame(file: File, maxWidth = 1080): Promise<Blob | null> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    const url = URL.createObjectURL(file);
    let settled = false;
    const done = (b: Blob | null) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(b);
    };
    const timer = setTimeout(() => done(null), 15000);
    video.onloadedmetadata = () => {
      // A second in skips black lead-in frames; short clips take their middle.
      video.currentTime = Math.min(1, (video.duration || 0) / 2);
    };
    video.onseeked = () => {
      try {
        const scale = Math.min(1, maxWidth / (video.videoWidth || maxWidth));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((b) => {
          clearTimeout(timer);
          done(b);
        }, "image/jpeg", 0.85);
      } catch {
        clearTimeout(timer);
        done(null);
      }
    };
    video.onerror = () => {
      clearTimeout(timer);
      done(null);
    };
    video.src = url;
  });
}

/**
 * Upload a video for the library and return the content to save with the
 * creative. Meta: Meta's video id and its poster. TikTok: the video id for
 * that ad account, and a poster frame kept in Advertix's file storage
 * (TikTok's cover links expire in hours).
 */
export async function uploadLibraryVideo(
  api: Api,
  file: File,
  target: VideoTarget,
  on: { phase: (p: "upload" | "processing") => void; progress: (pct: number) => void }
): Promise<Record<string, unknown>> {
  const meta = await readVideoMetadata(file);
  const dims = meta
    ? { videoWidth: meta.width, videoHeight: meta.height, videoDurationSec: Math.round(meta.duration), videoOrientation: classifyOrientation(meta.width, meta.height) }
    : {};
  on.phase("upload");
  on.progress(0);

  if (target.platform === "TIKTOK") {
    const frame = captureFrame(file);
    const { video } = await api.uploadTikTokVideo(target.adAccount.id, file, on.progress);
    on.phase("processing");
    let poster: { posterAssetId?: string; url: string | null } = { url: video.coverUrl };
    const blob = await frame;
    if (blob) {
      try {
        poster = await api.uploadCreativePoster(blob);
      } catch {
        // No file storage: TikTok's cover still shows for a while.
      }
    }
    return {
      ...(poster.url ? { url: poster.url, thumbnailUrl: poster.url } : {}),
      ...(poster.posterAssetId ? { posterAssetId: poster.posterAssetId } : {}),
      tiktok: { [target.adAccount.accountId]: { videoId: video.videoId } },
      ...dims,
    };
  }

  const uploaded = await api.uploadMetaVideo(file, { onProgress: on.progress });
  // Meta processes the video before it can be used: short clips take 10–30s, big ones minutes.
  on.phase("processing");
  let thumbnailUrl: string | null = null;
  const startedAt = Date.now();
  for (;;) {
    const probe = await api.getMetaVideoStatus(uploaded.id);
    if (probe.status === "ready") {
      thumbnailUrl = probe.thumbnailUrl;
      break;
    }
    if (probe.status === "error") throw new Error("Meta couldn't process this video. Try another file.");
    if (Date.now() - startedAt > 3 * 60 * 1000) throw new Error("Meta is still processing the video. Try again in a minute, or use a smaller file.");
    await new Promise((r) => setTimeout(r, 3000));
  }
  // `url` is the poster (the in-app preview); the video plays from Meta.
  return { url: thumbnailUrl ?? undefined, videoId: uploaded.id, thumbnailUrl: thumbnailUrl ?? undefined, ...dims };
}
