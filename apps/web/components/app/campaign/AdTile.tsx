"use client";

import { useCallback, useState } from "react";
import dynamic from "next/dynamic";
import { ChevronLeft, ChevronRight, Eye, TrendingUp } from "lucide-react";
import { useApiClient, type CampaignAd, type PlayableVideo } from "@/lib/api";
import { VideoLoadContext, VideoThumbnailPlayer } from "@/components/app/creatives/VideoThumbnailPlayer";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { Button, Card, Dialog, Pill, Toggle } from "@/components/app/ui";
import { DELIVERY_TONE, FORMAT_LABEL, FREQ_CEILING, adDisplayName, ctrOf, deliveryHelp, deliveryLabel, platformWord, roasOf } from "./structure";

// The wizard's live preview (Facebook / Instagram / Reels mock-ups), loaded only when opened.
const MetaAdPreview = dynamic(() => import("@/components/app/new-campaign/MetaAdPreview").then((m) => m.MetaAdPreview), {
  ssr: false,
  loading: () => <div className="h-[420px] animate-pulse rounded-2xl bg-surface-2" />,
});

/** "GET_QUOTE" → "Get Quote", the way Meta labels the button. */
const ctaLabel = (v: string | null) => (v && v !== "NO_BUTTON" ? v.toLowerCase().split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") : "");

/** A full-screen vertical ad as TikTok shows it: the cover, the account, the text and the button. */
function FeedPreview({ imageUrl, name, text, cta, play }: { imageUrl: string | null; name: string; text: string; cta: string; play: (() => Promise<PlayableVideo>) | null }) {
  const [broken, setBroken] = useState(false);
  const [playing, setPlaying] = useState(false);
  const onStart = useCallback(() => setPlaying(true), []);
  return (
    // 340 wide: TikTok's post player (Spark Ads) needs at least 325×578.
    <div className="relative mx-auto aspect-[9/16] w-full max-w-[340px] overflow-hidden rounded-2xl bg-[#111] text-white">
      {play ? (
        <VideoThumbnailPlayer thumbnailUrl={imageUrl} videoId={null} load={play} onStart={onStart} alt={name} showBadge={false} className="absolute inset-0 h-full w-full" />
      ) : imageUrl && !broken ? (
        /* eslint-disable-next-line @next/next/no-img-element -- TikTok CDN URLs, not optimisable */
        <img src={imageUrl} alt="" onError={() => setBroken(true)} className="absolute inset-0 h-full w-full object-cover" />
      ) : (
        <span className="absolute inset-0 flex items-center justify-center text-sm text-white/60">No preview image</span>
      )}
      {!playing && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-1.5 bg-gradient-to-t from-black/80 via-black/40 to-transparent p-3.5 pt-16">
          <span className="text-sm font-semibold">{name}</span>
          {text && <span className="line-clamp-3 text-[13px] leading-snug [text-wrap:pretty]">{text}</span>}
          <span className="text-[11px] text-white/70">Sponsored</span>
          {cta && <span className="mt-1 rounded-md bg-[#fe2c55] py-2 text-center text-[13px] font-semibold">{cta}</span>}
        </div>
      )}
    </div>
  );
}

/**
 * One ad (guide §5.3 ad tiles): creative, ROAS / CTR / spend and a
 * frequency bar against 5.0 with the fatigue read. `full` (Ads tab) adds the
 * headline, primary text and the pause switch. Carousels step through their
 * cards; the creative opens the same preview as the campaign wizard.
 */
export function AdTile({
  ad,
  currency,
  adSetName,
  full = false,
  busy = false,
  onToggle,
  platform = "META",
  campaignId,
}: {
  ad: CampaignAd;
  /** Lets a video ad play in its preview. */
  campaignId?: string;
  /** Where it runs: TikTok ads get a TikTok-style preview and "on TikTok" wording. */
  platform?: string;
  currency: string | null;
  adSetName?: string;
  full?: boolean;
  busy?: boolean;
  onToggle?: () => void;
}) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const [card, setCard] = useState(0);
  const [previewing, setPreviewing] = useState(false);
  const api = useApiClient();
  const play = ad.format === "VIDEO" && campaignId ? () => api.getAdPlay(campaignId, ad.id) : null;
  const cards = ad.format === "CAROUSEL" && ad.cards && ad.cards.length > 1 ? ad.cards : null;
  const current = cards ? cards[Math.min(card, cards.length - 1)] : null;
  const src = current ? current.imageUrl ?? ad.imageUrl : ad.imageUrl;
  const headline = current?.headline || ad.headline;
  const r = roasOf(ad.totals);
  const c = ctrOf(ad.totals);
  const status = deliveryLabel(ad);
  const help = deliveryHelp(status, platform);
  const name = adDisplayName(ad.name);
  const fatigued = ad.fatigue.level === "fatigued";
  const freq = ad.frequency30d;
  const freqColor = fatigued ? "bg-neg" : ad.fatigue.level === "watch" ? "bg-warn" : "bg-brand";
  const img = src && src !== brokenSrc ? src : null;
  const ended = ad.status === "ENDED";
  const where = platformWord(platform);
  const meta = platform === "META";
  // The frequency is already on the line above; keep only the rest of the read.
  const rest = ad.fatigue.reason?.replace(/^Frequency [\d.]+(: | and )/, "") ?? null;
  const reason = rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : null;

  return (
    <Card padded={false} className="flex min-w-0 flex-col overflow-hidden">
      <div className="group relative flex aspect-[4/5] items-end bg-[repeating-linear-gradient(135deg,var(--surface-2)_0_10px,var(--surface-3)_10px_12px)] p-3">
        <button type="button" onClick={() => setPreviewing(true)} className="absolute inset-0 cursor-zoom-in" aria-label={`Preview ${ad.name}`}>
          {img && (
            /* eslint-disable-next-line @next/next/no-img-element -- Meta CDN URLs, not optimisable */
            <img src={img} alt="" loading="lazy" onError={() => setBrokenSrc(img)} className="h-full w-full object-cover" />
          )}
        </button>
        <span className="pointer-events-none relative rounded-md bg-surface/95 px-2 py-0.5 text-xs font-medium text-ink-2 shadow-sm">
          {cards ? `Carousel · ${card + 1} of ${cards.length}` : FORMAT_LABEL[ad.format]}
        </span>
        <span className="pointer-events-none absolute right-3 top-3 flex items-center gap-1 rounded-full bg-surface/95 px-2 py-[3px] text-xs font-medium text-ink opacity-0 shadow-sm transition-opacity group-hover:opacity-100">
          <Eye size={12} aria-hidden="true" />
          Preview
        </span>
        {cards && (
          <>
            <button
              type="button"
              onClick={() => setCard((i) => (i - 1 + cards.length) % cards.length)}
              className="absolute left-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full bg-surface/95 text-ink shadow-sm hover:bg-surface"
              aria-label="Previous card"
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setCard((i) => (i + 1) % cards.length)}
              className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full bg-surface/95 text-ink shadow-sm hover:bg-surface"
              aria-label="Next card"
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
            <span className="pointer-events-none absolute bottom-3.5 right-3 flex gap-1" aria-hidden="true">
              {cards.map((_, i) => (
                <span key={i} className={cn("h-1.5 w-1.5 rounded-full shadow-sm", i === card ? "bg-white" : "bg-white/50")} />
              ))}
            </span>
          </>
        )}
        {fatigued && (
          <span className="absolute left-3 top-3 flex items-center gap-1.5 rounded-full bg-neg px-2.5 py-[3px] text-xs font-semibold text-white">
            <TrendingUp size={12} strokeWidth={2.5} aria-hidden="true" />
            Fatigued
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-3 px-4 pb-4 pt-3.5">
        <div className="flex items-start gap-2">
          <span className="flex min-w-0 flex-1 flex-col leading-snug">
            <span className="line-clamp-2 font-semibold [overflow-wrap:anywhere]" title={name}>
              {name}
            </span>
            <span className="truncate text-xs text-ink-2">{[FORMAT_LABEL[ad.format], adSetName].filter(Boolean).join(" · ")}</span>
          </span>
          {status !== "Active" && (
            <span title={help ?? undefined}>
              <Pill tone={DELIVERY_TONE[status] ?? "neutral"}>{status}</Pill>
            </span>
          )}
        </div>
        {help && !ended && <p className={cn("m-0 rounded-ctl px-3 py-2 text-xs [text-wrap:pretty]", status === "In review" ? "bg-brand-soft text-brand-ink" : "bg-neg-soft text-neg")}>{help}</p>}

        {full && (headline || ad.body) && (
          <div className="flex flex-col gap-1 rounded-ctl bg-surface-2 px-3 py-2.5 text-sm">
            {headline && <span className="font-semibold">{headline}</span>}
            {ad.body && <span className="line-clamp-3 text-ink-2">{ad.body}</span>}
          </div>
        )}

        <div className="grid grid-cols-3 gap-2 tabular-nums">
          <span className="flex flex-col">
            <span className="text-xs text-ink-2">ROAS</span>
            <span className="text-[15px] font-semibold">{r === null ? "—" : `${r.toFixed(2)}x`}</span>
          </span>
          <span className="flex flex-col">
            <span className="text-xs text-ink-2">CTR</span>
            <span className={cn("text-[15px] font-semibold", fatigued && ad.fatigue.reason?.startsWith("CTR") && "text-neg")}>{c === null ? "—" : `${c.toFixed(2)}%`}</span>
          </span>
          <span className="flex flex-col">
            <span className="text-xs text-ink-2">Spend</span>
            <span className="text-[15px] font-semibold">{ad.totals.spend > 0 ? fmtMoney(ad.totals.spend, currency, { whole: ad.totals.spend >= 1000 }) : "—"}</span>
          </span>
        </div>

        {ended ? (
          <p className="mt-auto text-xs text-ink-2">{ad.effectiveStatus === "DELETED" ? `Deleted on ${where}. Its results stay in the campaign totals.` : "This ad has ended."}</p>
        ) : (
          <div className="mt-auto flex flex-col gap-1.5">
            <span className="relative h-1.5 rounded-full bg-surface-3" role="meter" aria-label="Frequency" aria-valuemin={0} aria-valuemax={FREQ_CEILING} aria-valuenow={Math.min(freq, FREQ_CEILING)}>
              <span className={cn("absolute inset-y-0 left-0 rounded-full", freqColor)} style={{ width: `${Math.min(100, (freq / FREQ_CEILING) * 100)}%` }} />
            </span>
            <span className="text-xs text-ink-2">{freq > 0 ? `Frequency ${freq.toFixed(1)}` : "No frequency reported yet"}</span>
            {reason && <span className={cn("text-xs", fatigued ? "text-neg" : "text-ink-2")}>{reason}</span>}
          </div>
        )}

        <Dialog
          open={previewing}
          onClose={() => setPreviewing(false)}
          title={ad.name}
          sub={meta ? "How the ad looks on Meta. Switch between Facebook, Instagram and Reels / Stories." : play ? `How the ad looks on ${where}. Press play to watch the video.` : `How the ad looks on ${where}.`}
          width={meta ? 560 : 420}
          footer={
            <Button variant="secondary" onClick={() => setPreviewing(false)}>
              Close
            </Button>
          }
        >
          {previewing && !meta && <FeedPreview imageUrl={ad.imageUrl} name={ad.pageName || where} text={ad.body ?? ""} cta={ctaLabel(ad.callToAction)} play={play} />}
          {previewing && meta && (
            <VideoLoadContext.Provider value={play ?? undefined}>
            <MetaAdPreview
              pageName={ad.pageName || "Your Page"}
              imageUrl={ad.format === "VIDEO" ? null : ad.imageUrl}
              videoThumbnailUrl={ad.format === "VIDEO" ? ad.imageUrl : null}
              videoId={ad.format === "VIDEO" ? ad.videoId ?? null : null}
              carouselCards={cards ? cards.map((c) => ({ imageUrl: c.imageUrl, headline: c.headline, description: c.description, link: c.link })) : null}
              message={ad.body ?? ""}
              headline={ad.headline ?? ""}
              description={ad.description ?? ""}
              linkUrl={ad.linkUrl ?? ""}
              callToAction={ctaLabel(ad.callToAction)}
            />
            </VideoLoadContext.Provider>
          )}
        </Dialog>

        {full && onToggle && !ended && (
          <div className="flex items-center justify-between gap-3 border-t border-line pt-3 text-[13px]">
            <span className="text-ink-2">{ad.switchOn ? "On" : "Off"} on {where}</span>
            <span title={ad.statusBlocker ?? undefined}>
              <Toggle checked={ad.switchOn} onChange={onToggle} label={`${ad.switchOn ? "Pause" : "Resume"} ${ad.name}`} disabled={busy || Boolean(ad.statusBlocker)} />
            </span>
          </div>
        )}
      </div>
    </Card>
  );
}
