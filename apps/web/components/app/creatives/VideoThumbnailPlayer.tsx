"use client";

import { createContext, useContext, useState } from "react";
import clsx from "clsx";
import { Loader2, Play, ExternalLink } from "lucide-react";
import { useApiClient, type PlayableVideo } from "@/lib/api";

/** Hands a video lookup to every player inside (e.g. the Meta preview mock-ups of one ad). */
export const VideoLoadContext = createContext<(() => Promise<PlayableVideo>) | undefined>(undefined);

/**
 * A video creative's thumbnail with a play button. On click it asks the API
 * for a fresh playable form of the video and plays it in place:
 *  - `load` (preferred): any lookup returning a PlayableVideo, e.g. a
 *    library creative (Meta or TikTok file) or a campaign's ad (Meta file,
 *    Meta's own ad preview, or the TikTok file);
 *  - else `videoId`: Meta's video id, through /meta/video-source;
 *  - `directSrc` skips the lookup (a pasted public video link).
 *
 * Links are fetched per play, not at mount: Meta's and TikTok's file links
 * are signed and expire, and each lookup is a real platform call. If the
 * file stops loading (an expired link), it looks it up once more; after
 * that it offers the Facebook link when there is one.
 */
export function VideoThumbnailPlayer({
  thumbnailUrl,
  videoId,
  directSrc,
  load: loadProp,
  alt,
  className,
  buttonSize = "md",
  showBadge = true,
}: {
  thumbnailUrl: string | null;
  /** Meta's video_id — used to fetch the signed source URL on demand. */
  videoId: string | null;
  /** Bypasses the lookup when we already have a streamable URL. */
  directSrc?: string | null;
  /** Finds the video to play (wins over videoId). */
  load?: () => Promise<PlayableVideo>;
  alt?: string;
  className?: string;
  buttonSize?: "sm" | "md" | "lg";
  /** Hide the "VIDEO" corner badge — useful in MetaAdPreview where we
   *  don't want a chip cluttering the mock ad frame. */
  showBadge?: boolean;
}) {
  const api = useApiClient();
  const fromContext = useContext(VideoLoadContext);
  const load = loadProp ?? fromContext;
  const [src, setSrc] = useState<string | null>(directSrc ?? null);
  const [frame, setFrame] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [permalink, setPermalink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retried, setRetried] = useState(false);

  async function lookup(): Promise<PlayableVideo | null> {
    if (load) return load();
    if (videoId) return { ...(await api.getMetaVideoSource(videoId)), iframeUrl: null, reason: null };
    return null;
  }

  async function handlePlay() {
    if (src || frame || loading) return;
    if (directSrc) {
      setSrc(directSrc);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const r = await lookup();
      if (!r) setError("This video has no playable preview");
      else if (r.source) setSrc(r.source);
      else if (r.iframeUrl) setFrame(r.iframeUrl);
      else if (r.permalinkUrl) {
        // The file isn't shared: the Facebook link still shows it.
        setPermalink(r.permalinkUrl);
        setError("Open on Facebook to play");
      } else setError(r.reason ?? "Video is still processing — try again in a minute");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load video");
    } finally {
      setLoading(false);
    }
  }

  /** The file stopped loading (an expired link, usually): look it up once more. */
  async function handleBroken() {
    const canRetry = !retried && !directSrc && (load || videoId);
    setSrc(null);
    if (!canRetry) {
      setError("This video couldn't be played here");
      return;
    }
    setRetried(true);
    setLoading(true);
    try {
      const r = await lookup();
      if (r?.source && r.source !== src) setSrc(r.source);
      else if (r?.iframeUrl) setFrame(r.iframeUrl);
      else {
        setPermalink(r?.permalinkUrl ?? null);
        setError(r?.permalinkUrl ? "Open on Facebook to play" : r?.reason ?? "This video couldn't be played here");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load video");
    } finally {
      setLoading(false);
    }
  }

  // Sizing for the central play button — the same component renders in
  // a 64px library card, a wizard preview, and a full detail modal.
  const btnClass = {
    sm: "h-9 w-9",
    md: "h-12 w-12",
    lg: "h-16 w-16",
  }[buttonSize];
  const iconClass = {
    sm: "h-4 w-4",
    md: "h-5 w-5",
    lg: "h-7 w-7",
  }[buttonSize];

  if (src) {
    return (
      <video
        src={src}
        poster={thumbnailUrl ?? undefined}
        controls
        autoPlay
        playsInline
        onError={handleBroken}
        className={clsx("bg-slate-900 object-contain", className)}
      />
    );
  }

  // Meta's own preview of the ad (boosted posts, files Meta won't share).
  if (frame) {
    return (
      <div className="w-full overflow-auto bg-white">
        <iframe
          src={frame}
          title={alt ?? "Ad preview"}
          className="mx-auto block h-[560px] w-full max-w-[400px] border-0"
          allow="autoplay; encrypted-media; fullscreen"
          referrerPolicy="no-referrer-when-downgrade"
        />
      </div>
    );
  }

  return (
    <div className={clsx("relative w-full overflow-hidden bg-slate-900", className)}>
      <button
        type="button"
        onClick={handlePlay}
        disabled={loading}
        className="group absolute inset-0 block h-full w-full"
        aria-label={alt ?? "Play video"}
      >
        {thumbnailUrl ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img src={thumbnailUrl} alt={alt ?? "Video thumbnail"} className="h-full w-full object-contain" />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-slate-800 text-xs text-slate-500">
            No thumbnail
          </div>
        )}

        {/* Dim + play button overlay. Brighter on hover. */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/20 transition group-hover:bg-black/30">
          <div className={clsx("flex items-center justify-center rounded-full bg-white/95 shadow-xl transition group-hover:scale-105", btnClass)}>
            {loading ? (
              <Loader2 className={clsx("animate-spin text-slate-900", iconClass)} />
            ) : (
              <Play className={clsx("ml-0.5 text-slate-900", iconClass)} fill="currentColor" strokeWidth={0} />
            )}
          </div>
        </div>

        {showBadge && (
          <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full bg-slate-900/85 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-white shadow-sm backdrop-blur">
            Video
          </span>
        )}
      </button>

      {/* Why it can't play here, and the Facebook link when there is one. */}
      {error && (
        <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-slate-900/85 px-3 py-1.5 text-[10px] font-semibold text-white backdrop-blur">
          <span className="line-clamp-2">{error}</span>
          {permalink && (
            <a
              href={permalink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-white/15 px-1.5 py-0.5 hover:bg-white/25"
            >
              Open <ExternalLink className="h-2.5 w-2.5" />
            </a>
          )}
        </div>
      )}
    </div>
  );
}
