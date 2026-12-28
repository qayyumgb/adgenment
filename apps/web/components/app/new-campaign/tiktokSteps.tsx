"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import toast from "react-hot-toast";
import { Check, Copy, Film, ImagePlus, KeyRound, Library, Loader2, Plus, RefreshCw, Save, Upload, X } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type Creative, type TikTokIdentity, type TikTokPixel, type TikTokPost } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Button, Card, PlatformBadge, Segmented } from "@/components/app/ui";
import { CountryPicker } from "@/components/app/targeting/pickers";
import { useClientScope } from "@/components/app/shell/ClientContext";
import {
  TIKTOK_AD_TEXT_MAX,
  TIKTOK_AGES,
  TIKTOK_CTAS,
  TIKTOK_PIXEL_EVENTS,
  isWebUrl,
  metaSpecFromTikTok,
  tiktokAudienceFromMeta,
  tiktokEvent,
  tiktokNeedsPixel,
  type Draft,
  type TikTokDraft,
} from "./model";

/**
 * TikTok's Audience and Ads cards in the wizard (phase 3). The ad is either
 * a video uploaded here (or sent from the creative library), shown with a
 * name and logo, so no TikTok profile is needed; or a Spark Ad: an existing
 * TikTok post its owner allowed for ads, added with the code made in the
 * TikTok app.
 */

const input =
  "h-10 w-full rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:opacity-60";

type PatchTikTok = (u: Partial<TikTokDraft>) => void;

function Heading({ title, sub }: { title: string; sub: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <PlatformBadge platform="TIKTOK" size={34} />
      <div className="min-w-0">
        <h2 className="m-0 text-lg font-semibold">{title}</h2>
        <p className="mt-1 text-[13px] text-ink-2">{sub}</p>
      </div>
    </div>
  );
}

/* ── Audience ───────────────────────────────────────────────────────────── */

/** Load a saved audience (its countries, ages and gender), or save these as one for next time. */
function SavedAudiences({ t, patch }: { t: TikTokDraft; patch: PatchTikTok }) {
  const api = useApiClient();
  const { clientId } = useClientScope();
  const q = useApi((c) => c.getAudiences({ limit: "100" }), []);
  // Ones with a country (what TikTok needs); made for TikTok first.
  const audiences = (q.data?.audiences ?? [])
    .filter((a) => (a.platforms.includes("TIKTOK") || a.platforms.includes("META")) && (a.targeting?.geo_locations?.countries?.length ?? 0) > 0)
    .sort((a, b) => Number(b.platforms.includes("TIKTOK")) - Number(a.platforms.includes("TIKTOK")));
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const load = (id: string) => {
    const a = audiences.find((x) => x.id === id);
    if (!a) return;
    const s = a.targeting ?? {};
    patch({ ...tiktokAudienceFromMeta({ countries: s.geo_locations?.countries ?? [], ageMin: s.age_min ?? 18, ageMax: s.age_max ?? 65, genders: s.genders ?? [] }), libraryAudienceId: a.id });
    const left = [s.geo_locations?.cities?.length && "cities", s.interests?.length && "interests", s.custom_audiences?.length && "custom audiences"].filter(Boolean);
    toast.success(left.length ? `Loaded “${a.name}”. Its ${left.join(", ")} stay on Meta.` : `Loaded “${a.name}”.`);
  };
  const save = async () => {
    if (!name.trim()) return void toast.error("Name the audience.");
    setBusy(true);
    try {
      const a = await api.createAudience({ name: name.trim().slice(0, 120), type: "SAVED", platforms: ["TIKTOK"], targeting: metaSpecFromTikTok(t), clientId });
      patch({ libraryAudienceId: a.id });
      toast.success(`Saved “${a.name}” to your audiences.`);
      setNaming(false);
      setName("");
      void q.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save the audience.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {audiences.length > 0 && (
        <select
          value={t.libraryAudienceId && audiences.some((a) => a.id === t.libraryAudienceId) ? t.libraryAudienceId : ""}
          onChange={(e) => load(e.target.value)}
          aria-label="Use a saved audience"
          className={cn(input, "h-9 w-auto min-w-[220px] cursor-pointer")}
        >
          <option value="" disabled>
            Use a saved audience…
          </option>
          {audiences.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.platforms.includes("TIKTOK") ? "" : " (Meta)"}
            </option>
          ))}
        </select>
      )}
      {naming ? (
        <span className="flex flex-wrap items-center gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void save()} maxLength={120} placeholder="Audience name" aria-label="Audience name" autoFocus className={cn(input, "h-9 w-56")} />
          <Button variant="primary" size="sm" loading={busy} onClick={() => void save()}>
            Save
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setNaming(false)} disabled={busy}>
            Cancel
          </Button>
        </span>
      ) : (
        !t.libraryAudienceId &&
        t.countries.length > 0 && (
          <Button variant="ghost" size="sm" icon={<Save size={13} />} onClick={() => setNaming(true)}>
            Save as an audience
          </Button>
        )
      )}
    </div>
  );
}

export function TikTokAudienceCard({ draft, patch: patchDraft }: { draft: Draft; patch: PatchTikTok }) {
  const t = draft.tiktok;
  // Changing who it reaches by hand unlinks the saved audience it came from.
  const patch: PatchTikTok = (u) => patchDraft("libraryAudienceId" in u || !("countries" in u || "ages" in u || "gender" in u) ? u : { ...u, libraryAudienceId: null });
  // Meta's audience in TikTok's terms, when Meta is picked too and has countries.
  const fromMeta = draft.platforms.includes("META") && draft.meta.countries.length ? tiktokAudienceFromMeta(draft.meta) : null;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  const sameAsMeta = !!fromMeta && same(fromMeta.countries, t.countries) && same(fromMeta.ages, t.ages) && fromMeta.gender === t.gender;
  const toggleAge = (id: string) => patch({ ages: t.ages.includes(id) ? t.ages.filter((a) => a !== id) : [...t.ages, id] });
  return (
    <Card className="flex flex-col gap-5 p-6">
      <Heading title="Who sees it on TikTok" sub="TikTok finds the people most likely to act within these. Broad works well on TikTok." />
      <SavedAudiences t={t} patch={patchDraft} />
      <div className="flex flex-col gap-2">
        <CountryPicker values={t.countries} onChange={(countries) => patch({ countries })} hint="TikTok targets whole countries. Click to add or remove, or search for any country." />
        {fromMeta && !sameAsMeta && (
          <span className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" icon={<Copy size={13} />} onClick={() => patch(fromMeta)}>
              Copy from the Meta audience
            </Button>
            <span className="text-xs text-ink-2">Countries, ages and gender. Interests stay on Meta: TikTok has its own.</span>
          </span>
        )}
        {!t.countries.length && <span className="text-xs font-medium text-warn">Pick at least one country.</span>}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-bold uppercase tracking-wider text-ink-2">Ages</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Ages">
          {TIKTOK_AGES.map((a) => {
            const on = t.ages.includes(a.id);
            return (
              <button
                key={a.id}
                type="button"
                aria-pressed={on}
                onClick={() => toggleAge(a.id)}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-semibold transition",
                  on ? "border-brand bg-brand text-white" : "border-line-2 bg-surface text-ink-2 hover:border-brand hover:text-brand"
                )}
              >
                {a.label}
              </button>
            );
          })}
        </div>
        <span className="text-xs text-ink-2">{t.ages.length ? "Only these ages." : "None picked: everyone 18 and over."}</span>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-bold uppercase tracking-wider text-ink-2">Gender</span>
        <Segmented
          label="Gender"
          value={t.gender}
          onChange={(gender) => patch({ gender })}
          options={[
            { value: "ALL", label: "All" },
            { value: "FEMALE", label: "Women" },
            { value: "MALE", label: "Men" },
          ]}
        />
      </div>
    </Card>
  );
}

/* ── Ad: an uploaded video, or a TikTok post (Spark Ad) ─────────────────── */

function Poster({ url, className }: { url: string | null; className?: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className={cn("flex items-center justify-center overflow-hidden bg-surface-3 text-ink-3", className)}>
      {url && !broken ? (
        // TikTok's cover links expire after a few hours, so they aren't proxied through next/image.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" className="h-full w-full object-cover" onError={() => setBroken(true)} />
      ) : (
        <Film size={20} aria-hidden="true" />
      )}
    </span>
  );
}

const why = (p: TikTokPost) => (p.itemType === "CAROUSEL" ? "Photo posts can't run from Advertix yet" : !p.identityId ? "TikTok didn't say which account it's from" : "Its ad permission has ended");

export function TikTokAdCard({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const t = draft.tiktok;
  const isVideo = t.adKind === "video";
  const smartPlus = tiktokNeedsPixel(draft.goal);
  // An uploaded video has no TikTok profile to send people to, so its button needs a website; so do visits, sales and leads.
  const urlRequired = isVideo || draft.goal === "traffic" || smartPlus;
  const urlError = t.landingUrl.trim() && !isWebUrl(t.landingUrl) ? "Use a full address starting with https://, for example https://yoursite.com/offer" : null;

  return (
    <Card className="flex flex-col gap-5 p-6">
      <Heading
        title="The TikTok ad"
        sub={
          isVideo
            ? "A video ad in the For You feed, shown with your name and logo. No TikTok profile needed."
            : "A Spark Ad: it runs an existing TikTok post, with its likes and comments, and people can follow the account from it."
        }
      />
      <Segmented
        label="Ad type"
        value={t.adKind}
        onChange={(adKind) => patch({ adKind })}
        options={[
          { value: "video", label: "Upload a video" },
          { value: "post", label: "Use a TikTok post" },
        ]}
        className="self-start"
      />

      {isVideo ? <VideoAd draft={draft} patch={patch} /> : <PostAd draft={draft} patch={patch} />}

      {smartPlus && <PixelPicker draft={draft} patch={patch} />}

      <div className="grid gap-4 min-[600px]:grid-cols-[1fr_200px]">
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          {urlRequired ? "Website" : "Website (optional)"}
          <input
            value={t.landingUrl}
            onChange={(e) => patch({ landingUrl: e.target.value })}
            placeholder="https://yoursite.com/offer"
            inputMode="url"
            aria-invalid={!!urlError}
            className={cn(input, urlError && "border-neg")}
          />
          {urlError ? (
            <span className="text-xs font-medium text-neg">{urlError}</span>
          ) : (
            <span className="text-xs font-normal text-ink-2">
              {urlRequired ? "Where people go when they tap the button." : "Adds a button to the post. Leave empty to send people to the TikTok account."}
            </span>
          )}
        </label>
        {t.landingUrl.trim() && (
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Button
            <select value={t.callToAction} onChange={(e) => patch({ callToAction: e.target.value })} className={input}>
              {TIKTOK_CTAS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="m-0 text-xs text-ink-2">
        {isVideo ? "TikTok reviews the ad before it runs." : "The ad shows the post's own caption and sound. TikTok reviews it before it runs."}
        {smartPlus && " TikTok runs Sales and Leads as Smart+ campaigns: it picks where the ad shows and finds the people most likely to act within your countries, ages and gender."}
      </p>
    </Card>
  );
}

/* ── Sales and Leads: the TikTok pixel and the event to aim for ───────────── */

const ALL_PIXEL_EVENTS = new Set([...TIKTOK_PIXEL_EVENTS.conversions, ...TIKTOK_PIXEL_EVENTS.leads].map((e) => e.id));

function PixelPicker({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const t = draft.tiktok;
  const goal = draft.goal === "leads" ? "leads" : "conversions";
  const adAccountId = draft.accountIds.TIKTOK ?? "";
  const q = useApi((c) => (adAccountId ? c.getTikTokPixels(adAccountId) : Promise.resolve({ pixels: [] as TikTokPixel[] })), [adAccountId], { key: "tiktok-pixels" });
  const pixels = q.data?.pixels ?? [];
  const picked = pixels.find((p) => p.pixelId === t.pixelId) ?? null;
  const events = TIKTOK_PIXEL_EVENTS[goal];
  const event = tiktokEvent(goal, t.optimizationEvent) ?? events[0].id;
  const eventLabel = events.find((e) => e.id === event)?.label ?? event;
  // Only warn when TikTok listed the pixel's events in the words Advertix knows.
  const notRecorded = !!picked && picked.events.some((e) => ALL_PIXEL_EVENTS.has(e)) && !picked.events.includes(event);

  // One pixel: that's the one.
  const onlyPixel = pixels.length === 1 ? pixels[0].pixelId : null;
  useEffect(() => {
    if (!t.pixelId && onlyPixel) patch({ pixelId: onlyPixel });
  }, [onlyPixel, t.pixelId, patch]);

  return (
    <div className="flex flex-col gap-3 rounded-ctl border border-line-2 p-4">
      <div className="flex flex-col gap-0.5">
        <span className="text-sm font-semibold">{goal === "leads" ? "What counts as a lead" : "What counts as a sale"}</span>
        <span className="text-xs text-ink-2">TikTok learns from the TikTok pixel on your website and shows the ad to people most likely to do this there.</span>
      </div>
      <div className="grid gap-4 min-[600px]:grid-cols-2">
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          TikTok pixel
          {q.loading && !pixels.length ? (
            <span className="text-[13px] font-normal text-ink-3">Loading…</span>
          ) : q.error && !pixels.length ? (
            <span className="flex flex-wrap items-center gap-2 text-[13px] font-normal text-neg">
              {q.error}
              <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void q.refetch()}>
                Try again
              </Button>
            </span>
          ) : !pixels.length ? (
            <span className="flex flex-col items-start gap-1.5 text-[13px] font-normal text-warn">
              This TikTok ad account has no pixel yet. Set one up on your website in TikTok Events Manager, then refresh.
              <Button variant="secondary" size="sm" icon={<RefreshCw size={13} />} onClick={() => void q.refetch()}>
                Refresh
              </Button>
            </span>
          ) : (
            <select value={t.pixelId ?? ""} onChange={(e) => patch({ pixelId: e.target.value })} className={input}>
              <option value="">Pick a pixel</option>
              {pixels.map((p) => (
                <option key={p.pixelId} value={p.pixelId}>
                  {p.name}
                  {p.code ? ` (${p.code})` : ""}
                </option>
              ))}
            </select>
          )}
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          Aim for
          <select value={event} onChange={(e) => patch({ optimizationEvent: e.target.value })} className={input}>
            {events.map((e) => (
              <option key={e.id} value={e.id}>
                {e.label}
              </option>
            ))}
          </select>
          {notRecorded && (
            <span className="text-xs font-medium text-warn">
              This pixel doesn&apos;t record “{eventLabel}” yet. Set the event up in TikTok Events Manager, or TikTok has nothing to learn from.
            </span>
          )}
        </label>
      </div>
    </div>
  );
}

/* ── Uploaded video ─────────────────────────────────────────────────────── */

const MAX_VIDEO_MB = 200;
const VIDEO_TYPES = "video/mp4,video/quicktime,video/mpeg,video/x-msvideo,video/3gpp";

const duration = (s: number | null) => (s && s > 0 ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : null);

/** A library video's preview image: its poster (uploads) or its thumbnail. */
function libraryThumb(c: Creative): string | null {
  const o = c.content && typeof c.content === "object" ? (c.content as Record<string, unknown>) : {};
  if (typeof o.thumbnailUrl === "string") return o.thumbnailUrl;
  return typeof o.videoId === "string" && typeof o.url === "string" ? o.url : null;
}

function VideoAd({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const api = useApiClient();
  const t = draft.tiktok;
  const adAccountId = draft.accountIds.TIKTOK ?? "";
  const fileRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [fromLibrary, setFromLibrary] = useState<string | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryQ = useApi((c) => (libraryOpen ? c.getCreatives({ type: "VIDEO", limit: "24" }) : Promise.resolve(null)), [libraryOpen]);
  const library = libraryQ.data?.creatives ?? [];
  const busy = progress !== null || fromLibrary !== null;
  const v = t.video;
  const horizontal = v?.width && v.height ? v.width > v.height : false;
  const textLen = t.adText.trim().length;

  const upload = async (file: File) => {
    setVideoError(null);
    if (!file.type.startsWith("video/")) return setVideoError("That file isn't a video. Use an MP4 or MOV file.");
    if (file.size > MAX_VIDEO_MB * 1024 * 1024) return setVideoError(`That video is over ${MAX_VIDEO_MB} MB. Make it smaller (shorter, or 1080p) and try again.`);
    setProgress(0);
    try {
      const { video } = await api.uploadTikTokVideo(adAccountId, file, setProgress);
      patch({ video });
    } catch (err) {
      setVideoError(err instanceof Error ? err.message : "The upload didn't work. Try again.");
    } finally {
      setProgress(null);
    }
  };

  const pickLibrary = async (c: Creative) => {
    setVideoError(null);
    setFromLibrary(c.id);
    try {
      const { video } = await api.tiktokVideoFromLibrary(adAccountId, c.id);
      patch({ video });
      setLibraryOpen(false);
    } catch (err) {
      setVideoError(err instanceof Error ? err.message : "Couldn't send this video to TikTok. Try again.");
    } finally {
      setFromLibrary(null);
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2.5">
        <span className="text-sm font-semibold">Video</span>
        <input
          ref={fileRef}
          type="file"
          accept={VIDEO_TYPES}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void upload(f);
          }}
        />
        {v && !busy ? (
          <div className="flex items-center gap-3.5 rounded-menu border border-line p-3">
            <Poster url={v.coverUrl} className="aspect-[9/16] w-[64px] shrink-0 rounded-ctl" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm font-semibold">{v.name || "Video"}</span>
              <span className="text-xs text-ink-2">
                {[duration(v.duration), v.width && v.height ? `${v.width}×${v.height}` : null, "on TikTok"].filter(Boolean).join(" · ")}
              </span>
              {horizontal && <span className="text-xs font-medium text-warn">A horizontal video: TikTok shows vertical (9:16) videos best.</span>}
            </div>
            <div className="flex shrink-0 gap-1.5">
              <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()} disabled={!adAccountId}>
                Replace
              </Button>
              <Button variant="ghost" size="sm" icon={<X size={13} />} onClick={() => patch({ video: null })} aria-label="Remove the video">
                Remove
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 rounded-menu border border-dashed border-line-2 bg-surface-2 px-4 py-6 text-center">
            {progress !== null ? (
              <>
                <span className="text-sm font-semibold">{progress < 100 ? `Uploading… ${progress}%` : "TikTok is processing the video…"}</span>
                <span className="h-1.5 w-full max-w-[320px] overflow-hidden rounded-full bg-surface-3" aria-hidden="true">
                  <span className="block h-full rounded-full bg-brand transition-[width]" style={{ width: `${progress}%` }} />
                </span>
                <span className="text-xs text-ink-2">Keep this page open until it&apos;s done.</span>
              </>
            ) : fromLibrary ? (
              <span className="flex items-center gap-2 text-sm font-semibold">
                <Loader2 size={15} className="animate-spin" aria-hidden="true" /> Sending the library video to TikTok…
              </span>
            ) : (
              <>
                <Upload size={20} className="text-ink-3" aria-hidden="true" />
                <Button variant="secondary" onClick={() => fileRef.current?.click()} disabled={!adAccountId}>
                  Choose a video file
                </Button>
                <span className="text-xs text-ink-2">MP4 or MOV, up to {MAX_VIDEO_MB} MB. Vertical (9:16), 9 to 60 seconds, works best.</span>
              </>
            )}
          </div>
        )}
        {videoError && <span className="text-xs font-medium text-neg">{videoError}</span>}

        {!busy && (
          <Button variant="ghost" size="sm" className="self-start" icon={<Library size={13} />} onClick={() => setLibraryOpen((o) => !o)} aria-expanded={libraryOpen}>
            {libraryOpen ? "Hide the library" : "Or pick a video from your library"}
          </Button>
        )}
        {libraryOpen && (
          <div className="rounded-menu border border-line p-3">
            {libraryQ.loading ? (
              <span className="text-[13px] text-ink-3">Loading your library videos…</span>
            ) : libraryQ.error ? (
              <span className="text-[13px] text-neg">{libraryQ.error}</span>
            ) : !library.length ? (
              <span className="text-[13px] text-ink-2">No videos in your creative library yet. Upload a file above.</span>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2.5">
                {library.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void pickLibrary(c)}
                    className={cn(
                      "flex flex-col overflow-hidden rounded-menu border text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-soft disabled:cursor-wait disabled:opacity-60",
                      v?.libraryCreativeId === c.id ? "border-brand ring-2 ring-brand" : "border-line hover:border-line-2"
                    )}
                  >
                    <Poster url={libraryThumb(c)} className="aspect-[9/12] w-full" />
                    <span className="truncate p-2 text-xs font-semibold">{c.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <IdentityPicker draft={draft} patch={patch} />

      <label className="flex flex-col gap-1.5 text-sm font-medium">
        Ad text
        <textarea
          value={t.adText}
          onChange={(e) => patch({ adText: e.target.value.replace(/\n/g, " ") })}
          rows={2}
          placeholder="Fresh coffee delivered in 30 minutes. Order today."
          aria-invalid={textLen > TIKTOK_AD_TEXT_MAX}
          className={cn(input, "h-auto py-2 leading-snug", textLen > TIKTOK_AD_TEXT_MAX && "border-neg")}
        />
        <span className={cn("text-xs font-normal", textLen > TIKTOK_AD_TEXT_MAX ? "font-medium text-neg" : "text-ink-2")}>
          {textLen}/{TIKTOK_AD_TEXT_MAX} · Shows under your name on the video.
        </span>
      </label>
    </>
  );
}

/* ── Name and logo (custom identity) ────────────────────────────────────── */

/** The logo as a 512×512 JPEG, cropped to the middle square (TikTok wants 1:1). */
async function squareLogo(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("That image couldn't be read. Use a PNG or JPG."));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 512;
    const ctx = canvas.getContext("2d");
    if (!ctx || !side) throw new Error("That image couldn't be read. Use a PNG or JPG.");
    ctx.fillStyle = "#ffffff"; // transparent logos get a white background
    ctx.fillRect(0, 0, 512, 512);
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 512, 512);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't prepare the logo."))), "image/jpeg", 0.92));
  } finally {
    URL.revokeObjectURL(url);
  }
}

function Avatar({ url, name }: { url: string | null; name: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-surface-3 text-[11px] font-bold text-ink-2">
      {url && !broken ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" className="h-full w-full object-cover" onError={() => setBroken(true)} />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

function IdentityPicker({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const api = useApiClient();
  const t = draft.tiktok;
  const adAccountId = draft.accountIds.TIKTOK ?? "";
  const q = useApi((c) => (adAccountId ? c.getTikTokIdentities(adAccountId) : Promise.resolve({ identities: [] as TikTokIdentity[] })), [adAccountId], { key: "tiktok-identities" });
  const saved = q.data?.identities ?? [];
  // The picked one stays visible even before the list has it.
  const shown = t.identity && !saved.some((i) => i.identityId === t.identity!.identityId) ? [t.identity, ...saved] : saved;
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [logo, setLogo] = useState<{ blob: Blob; preview: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const logoRef = useRef<HTMLInputElement>(null);
  const formOpen = adding || (!q.loading && !shown.length);

  useEffect(() => () => {
    if (logo) URL.revokeObjectURL(logo.preview);
  }, [logo]);

  // Only one name and logo on the account: use it, as Command does.
  const only = !q.loading && saved.length === 1 ? saved[0] : null;
  useEffect(() => {
    if (only && !t.identity) patch({ identity: only });
  }, [only, t.identity, patch]);

  const pickLogo = async (file: File) => {
    setError(null);
    if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) return setError("Use a PNG or JPG logo.");
    try {
      const blob = await squareLogo(file);
      setLogo({ blob, preview: URL.createObjectURL(blob) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "That image couldn't be read.");
    }
  };

  const save = async () => {
    const n = name.trim();
    if (!n || !logo || !adAccountId) return;
    setSaving(true);
    setError(null);
    try {
      const { identity } = await api.createTikTokIdentity(adAccountId, n, logo.blob);
      patch({ identity });
      setAdding(false);
      setName("");
      setLogo(null);
      void q.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the name and logo. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold">Name and logo</span>
        {shown.length > 0 && !formOpen && (
          <Button variant="ghost" size="sm" icon={<Plus size={13} />} onClick={() => setAdding(true)}>
            New
          </Button>
        )}
      </div>
      <span className="-mt-1.5 text-xs text-ink-2">Shown on the ad where a TikTok account name would be, like your brand name.</span>
      {q.loading && !shown.length ? (
        <span className="text-[13px] text-ink-3">Loading…</span>
      ) : q.error && !shown.length && !formOpen ? (
        <span className="text-[13px] text-neg">{q.error}</span>
      ) : (
        shown.length > 0 && (
          <div role="radiogroup" aria-label="Name and logo" className="flex flex-wrap gap-2">
            {shown.map((i) => {
              const on = t.identity?.identityId === i.identityId;
              return (
                <button
                  key={i.identityId}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => patch({ identity: i })}
                  className={cn(
                    "flex items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-[13px] font-semibold transition-colors",
                    on ? "border-brand bg-brand-soft text-brand" : "border-line-2 bg-surface text-ink hover:border-brand"
                  )}
                >
                  <Avatar url={i.avatarUrl} name={i.displayName} />
                  {i.displayName}
                </button>
              );
            })}
          </div>
        )
      )}
      {formOpen && (
        <div className="flex flex-col gap-3 rounded-menu border border-line bg-surface-2 p-4">
          <div className="flex flex-wrap items-end gap-3">
            <input
              ref={logoRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void pickLogo(f);
              }}
            />
            <button
              type="button"
              onClick={() => logoRef.current?.click()}
              aria-label={logo ? "Change the logo" : "Add a logo"}
              className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full border border-dashed border-line-2 bg-surface text-ink-3 hover:border-brand hover:text-brand"
            >
              {logo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={logo.preview} alt="" className="h-full w-full object-cover" />
              ) : (
                <ImagePlus size={18} aria-hidden="true" />
              )}
            </button>
            <label className="flex min-w-[200px] flex-1 flex-col gap-1.5 text-sm font-medium">
              Name
              <input value={name} onChange={(e) => setName(e.target.value.slice(0, 40))} placeholder="Your brand" className={input} />
            </label>
            <div className="flex gap-1.5">
              <Button loading={saving} disabled={!name.trim() || !logo || !adAccountId} onClick={() => void save()}>
                Save
              </Button>
              {shown.length > 0 && (
                <Button variant="ghost" onClick={() => setAdding(false)} disabled={saving}>
                  Cancel
                </Button>
              )}
            </div>
          </div>
          <span className="text-xs text-ink-2">The logo is cropped to a square. Saved on the TikTok account, so you can reuse it in later ads.</span>
          {error && <span className="text-xs font-medium text-neg">{error}</span>}
        </div>
      )}
    </div>
  );
}

/* ── TikTok post (Spark Ad) ─────────────────────────────────────────────── */

function PostAd({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const api = useApiClient();
  const t = draft.tiktok;
  const adAccountId = draft.accountIds.TIKTOK ?? "";
  const postsQ = useApi((c) => (adAccountId ? c.getTikTokPosts(adAccountId) : Promise.resolve({ posts: [] })), [adAccountId], { key: "tiktok-posts" });
  const [code, setCode] = useState("");
  const [checking, setChecking] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const posts = postsQ.data?.posts ?? [];
  // The picked post stays visible even when the list hasn't loaded it (added by code just now, or a restored draft).
  const shown = t.post && !posts.some((p) => p.itemId === t.post!.itemId) ? [t.post, ...posts] : posts;

  const addByCode = async () => {
    const c = code.trim();
    if (!c || !adAccountId) return;
    setChecking(true);
    setCodeError(null);
    try {
      const res = await api.checkTikTokPost(adAccountId, c);
      if (!res.post) {
        setCodeError(res.error ?? "TikTok is still adding this post. Try again in a minute.");
        return;
      }
      if (!res.post.usable) {
        setCodeError(`${why(res.post)}. Pick another post.`);
        return;
      }
      patch({ post: res.post });
      setCode("");
      void postsQ.refetch();
    } catch (err) {
      setCodeError(err instanceof Error ? err.message : "Couldn't check this code. Try again.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">Pick a post</span>
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void postsQ.refetch()} disabled={postsQ.loading}>
            Refresh
          </Button>
        </div>
        {postsQ.loading && !posts.length ? (
          <span className="text-[13px] text-ink-3">Loading this account&apos;s posts…</span>
        ) : postsQ.error && !shown.length ? (
          <span className="text-[13px] text-neg">{postsQ.error}</span>
        ) : !shown.length ? (
          <span className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
            No posts are allowed for ads on this account yet. Add one with its code below. No TikTok profile? Use <strong>Upload a video</strong> instead.
          </span>
        ) : (
          <div role="radiogroup" aria-label="TikTok post" className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2.5">
            {shown.map((p) => {
              const on = t.post?.itemId === p.itemId;
              return (
                <button
                  key={p.itemId}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={!p.usable}
                  title={p.usable ? undefined : why(p)}
                  onClick={() => patch({ post: p })}
                  className={cn(
                    "flex flex-col overflow-hidden rounded-menu border text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-soft disabled:cursor-not-allowed disabled:opacity-50",
                    on ? "border-brand ring-2 ring-brand" : "border-line hover:border-line-2"
                  )}
                >
                  <span className="relative">
                    <Poster url={p.posterUrl} className="aspect-[9/12] w-full" />
                    {on && (
                      <span className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-brand text-white">
                        <Check size={12} strokeWidth={3} aria-hidden="true" />
                      </span>
                    )}
                  </span>
                  <span className="flex flex-col gap-0.5 p-2.5">
                    <span className="truncate text-xs font-semibold">{p.accountName ? `@${p.accountName}` : "TikTok post"}</span>
                    <span className="line-clamp-2 text-[11px] leading-snug text-ink-2">{p.usable ? p.text || "No caption" : why(p)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2 rounded-menu border border-line bg-surface-2 p-4">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <KeyRound size={15} aria-hidden="true" /> Add a post with its code
        </span>
        <span className="text-[13px] text-ink-2 [text-wrap:pretty]">
          The post&apos;s owner makes the code in the TikTok app: open the post, tap <strong>⋯</strong> → <strong>Ad settings</strong>, turn on <strong>Ad authorization</strong>, then{" "}
          <strong>Generate code</strong> and pick how long ads may use it. Paste it here. Working with a creator? Ask them for the code.
        </span>
        <div className="flex flex-wrap gap-2">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void addByCode();
              }
            }}
            placeholder="#…"
            aria-label="TikTok ad code"
            className={cn(input, "min-w-[220px] flex-1 font-mono text-[13px]")}
          />
          <Button variant="secondary" loading={checking} disabled={!code.trim() || !adAccountId} onClick={() => void addByCode()}>
            Add post
          </Button>
        </div>
        {codeError && <span className="text-xs font-medium text-neg">{codeError}</span>}
      </div>
    </>
  );
}
