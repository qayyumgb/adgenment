"use client";

/**
 * Meta publish building blocks (plan A7): the ad state, validation, payload
 * builder and the Page / Audience / Creative steps. Extracted from the old
 * PublishToMetaModal so the New campaign wizard (/campaigns/new) is the one
 * create + publish flow. Behaviour is unchanged; styling uses the app tokens.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import toast from "react-hot-toast";
import {
  Check,
  Loader2,
  Users,
  MapPin,
  Image as ImageIcon,
  Eye,
  Upload,
  Library,
  Link as LinkIcon,
  Sparkles,
  AlertCircle,
  ExternalLink,
} from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient } from "@/lib/api";
import { MetaAdPreview } from "./MetaAdPreview";
import type {
  Audience,
  MetaPage,
  MetaGeoMeta,
  MetaCallToAction,
  MetaTargetingSpec,
  PublishCampaignPayload,
  Creative,
  CreativesResponse,
  ReusableMetaAd,
} from "@/lib/api";
import {
  CountryPicker,
  CityPicker,
  InterestPicker,
  CustomAudiencePicker,
  SavedAudiencePicker,
  type SelectedCity,
  type SelectedInterest,
  type SelectedAudience,
} from "@/components/app/targeting/pickers";

/* ──────────────────────────────────────────────────────────────────── */
/* Types                                                                */
/* ──────────────────────────────────────────────────────────────────── */

export interface WizardState {
  // Step 1
  pageId: string;
  pageName: string;
  // Step 2 (objective is taken from the campaign — confirmed here)
  // Step 3 — Audience (Full)
  countries: string[]; // ISO 2-letter codes
  cities: SelectedCity[];
  excludedCities: SelectedCity[];
  ageMin: number;
  ageMax: number;
  genders: number[]; // [] = all, [1] = male, [2] = female
  interests: SelectedInterest[];
  customAudiences: SelectedAudience[];
  /** The saved audience these fields were loaded from (A9) — recorded on the campaign. */
  libraryAudienceId?: string | null;
  excludedCustomAudiences: SelectedAudience[];
  savedAudiences: SelectedAudience[];
  // Step 4 (schedule is taken from the campaign — confirmed here)
  // Step 5
  /** Where the ad sends people (set on the Goal step). Missing = WEBSITE (older drafts). */
  destination?: MetaDestination;
  /** Call ads: the number the Call now button dials. */
  phone?: string;
  creativeSource: "upload" | "library" | "url";
  /** Type of the chosen asset. Drives which fields downstream we use. */
  creativeType: "IMAGE" | "VIDEO" | "CAROUSEL";
  /** Carousel cards (2-10). Populated when the user picks a carousel
   *  library creative — read-only in the wizard for MVP (edits happen
   *  in the Creatives tab). */
  carouselCards: Array<{
    imageUrl: string | null;
    imageHash: string | null;
    headline: string;
    description: string;
    link: string;
  }>;
  /** Placement preset — translated into publisher_platforms +
   *  facebook_positions + instagram_positions at submit time. */
  placement: PlacementMode;
  /** Probed video dimensions when the picked creative is a video, used to
   *  warn about placement-vs-aspect-ratio mismatches. */
  videoWidth: number | null;
  videoHeight: number | null;
  imageHash: string | null;
  imageUrl: string | null; // populated either from URL paste OR from upload preview
  /** Video-ad inputs. `videoId` is Meta's already-uploaded handle (set when
   *  the user picks a library video that was uploaded via Upload Creative).
   *  `videoUrl` is set when the user pastes a public URL — the backend
   *  uploads to Meta + polls transcode at publish time. `thumbnailUrl` is
   *  Meta's auto-generated poster, surfaced after transcode. */
  videoId: string | null;
  videoUrl: string | null;
  thumbnailUrl: string | null;
  libraryCreativeId: string | null;
  libraryCreativeName: string | null;
  headline: string;
  message: string;
  description: string;
  // When the user picks a library creative that came from AI Generate, we
  // populate all the alternate variants here so they can swap between them
  // via inline chips below each field. Empty arrays = no variants to pick.
  headlineVariants: string[];
  messageVariants: string[];
  descriptionVariants: string[];
  // CTA variants come from the AI as free text ("Shop now", "Learn more")
  // but Meta's CTA field is a fixed enum. We store the enum-mapped variants
  // so the chips can directly patch `callToAction`.
  ctaVariants: MetaCallToAction[];
  linkUrl: string;
  callToAction: MetaCallToAction;
  uploading: boolean;
  uploadFile: File | null;
}

/* ──────────────────────────────────────────────────────────────────── */
/* Copy limits                                                          */
/* ──────────────────────────────────────────────────────────────────── */

/**
 * Meta's hard caps, and the soft "start warning here" points.
 *
 * The warning thresholds sit BELOW the hard caps on purpose: Meta truncates
 * with an ellipsis well before the field limit on most placements, so an ad
 * that fits the cap can still read as cut off in the feed. Warning at 38/120
 * gives the user room to land the sentence instead of discovering the problem
 * in a live ad.
 */
const COPY_LIMITS = {
  headline: { warn: 38, max: 40 },
  message: { warn: 120, max: 2200 },
  description: { warn: 28, max: 120 },
} as const;

/** Is this something Meta will accept as a destination? Mirrors the identical
 *  server-side check so the user is corrected before they hit Publish. */
export function isValidDestinationUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.hostname.includes(".") && !url.hostname.endsWith(".");
}

/** Where the ad runs. Maps to Meta's publisher_platforms + positions
 *  arrays at submit time. "all" defers to Meta's Advantage+ placements
 *  recommendation, which is what 95% of advertisers should use unless they
 *  have a specific format constraint (e.g. a 9:16-only video). */
export type PlacementMode = "all" | "feed" | "reels_stories";

const PLACEMENT_OPTIONS: Array<{
  value: PlacementMode;
  label: string;
  description: string;
}> = [
  {
    value: "all",
    label: "All placements",
    description:
      "Recommended. Meta picks the best mix of Feed, Reels, Stories and the rest.",
  },
  {
    value: "feed",
    label: "Feed only",
    description: "Facebook + Instagram Feed. Square / 4:5 / 16:9 videos work best.",
  },
  {
    value: "reels_stories",
    label: "Reels & Stories only",
    description:
      "Vertical placements only. Needs a 9:16 video — square / landscape will fail delivery.",
  },
];

/**
 * Convert a PlacementMode to the Meta targeting fields. Returns the partial
 * targeting object the caller merges into the full MetaTargetingSpec.
 *
 * For "all" we omit publisher_platforms entirely — Meta treats absence as
 * "auto placements". For the constrained modes we pin BOTH the platform
 * list AND the per-platform positions (Meta rejects an ad set that has
 * publisher_platforms without matching positions arrays).
 */
export function placementToTargeting(
  mode: PlacementMode
): Partial<MetaTargetingSpec> {
  switch (mode) {
    case "all":
      return {};
    case "feed":
      return {
        publisher_platforms: ["facebook", "instagram"],
        facebook_positions: ["feed", "video_feeds"],
        // No "explore": Meta retired the Instagram Explore placement (Graph API v26.0).
        instagram_positions: ["stream"],
      };
    case "reels_stories":
      return {
        publisher_platforms: ["facebook", "instagram"],
        facebook_positions: ["facebook_reels", "story"],
        instagram_positions: ["reels", "story"],
      };
  }
}

/**
 * Validate the Audience step the way Meta will.
 *
 * Meta rejects an ad set whose targeting has no geography — "A location is
 * missing: Add at least one location or choose a custom audience." A custom or
 * saved audience satisfies it instead, because those carry their own
 * definition of who to reach.
 *
 * This used to surface only at publish, five steps after the field that caused
 * it. Checking here means the user fixes it where they set it.
 */
export function validateAudience(s: WizardState): { ok: boolean; reason: string | null } {
  if (s.ageMin < 13) {
    return { ok: false, reason: "Minimum age must be 13 or older." };
  }
  if (s.ageMin >= s.ageMax) {
    return {
      ok: false,
      reason: "The maximum age has to be higher than the minimum age.",
    };
  }
  const hasGeo = s.countries.length > 0 || s.cities.length > 0;
  const hasAudience = s.customAudiences.length > 0 || s.savedAudiences.length > 0;
  if (!hasGeo && !hasAudience) {
    return {
      ok: false,
      reason:
        "Meta needs to know where to show your ad. Add at least one country or city — or pick a saved/custom audience, which brings its own targeting.",
    };
  }
  if (locationOverlaps(s).length > 0) {
    return { ok: false, reason: "Some cities are inside a country you also picked. Choose which to keep above." };
  }
  return { ok: true, reason: null };
}

/** Cities that sit inside a selected country, grouped by that country. Meta
 *  refuses an ad set that names both ("locations overlap"). Cities whose
 *  country isn't known yet aren't counted; the server merges those at publish. */
export function locationOverlaps(s: Pick<WizardState, "countries" | "cities">): Array<{ country: string; cities: SelectedCity[] }> {
  return s.countries
    .map((country) => ({ country, cities: s.cities.filter((c) => c.countryCode === country) }))
    .filter((o) => o.cities.length > 0);
}

/** ["A","B","C"] → "A, B and C". */
function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

let regionNames: Intl.DisplayNames | null = null;
/** "PK" → "Pakistan" (falls back to the code). */
export function countryName(code: string): string {
  try {
    regionNames ??= new Intl.DisplayNames(["en"], { type: "region" });
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Where an ad sends people (Meta's "conversion location"). Only a website ad
 * has a link; the others are built from the Page (mirrors the API's
 * destinationsFor / MetaDestination).
 */
export type MetaDestination = "WEBSITE" | "WHATSAPP" | "PAGE_LIKES" | "ON_POST" | "MESSENGER" | "INSTAGRAM_DIRECT" | "CALL" | "INSTAGRAM_PROFILE";
export const DESTINATIONS: Record<MetaDestination, { label: string; desc: string; button: string | null }> = {
  WEBSITE: { label: "Website", desc: "A link to your site, shop or landing page.", button: null },
  WHATSAPP: { label: "WhatsApp", desc: "People tap the ad to chat with you on WhatsApp. No website needed.", button: "Send WhatsApp message" },
  PAGE_LIKES: { label: "Page likes and follows", desc: "People like or follow your Facebook Page right from the ad.", button: "Like Page" },
  ON_POST: { label: "Likes and comments", desc: "Runs as a Page post for people likely to react, comment and share. No link.", button: null },
  MESSENGER: { label: "Messenger", desc: "People tap the ad to message your Facebook Page. No website needed.", button: "Send message" },
  INSTAGRAM_DIRECT: { label: "Instagram messages", desc: "People tap the ad to send your Instagram account a message.", button: "Send Instagram message" },
  CALL: { label: "Phone calls", desc: "A Call now button that rings your business. Runs on Facebook, on phones.", button: "Call now" },
  INSTAGRAM_PROFILE: { label: "Instagram profile", desc: "Sends people to your Instagram profile to browse and follow. Runs on Instagram.", button: "View Instagram profile" },
};
/** Destinations whose ads run from the Page's Instagram account (mirrors the API). */
export const needsInstagram = (d: MetaDestination) => d === "INSTAGRAM_DIRECT" || d === "INSTAGRAM_PROFILE";
/** "+", country code and number, 8-15 digits (mirrors the API's normalizePhone); null if it isn't one. */
export function normalizePhone(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").replace(/[\s\-().]/g, "");
  const intl = s.startsWith("00") ? `+${s.slice(2)}` : s;
  return /^\+[1-9]\d{7,14}$/.test(intl) ? intl : null;
}
/** The destinations each goal can use (wizard goal ids). */
export function destinationsForGoal(goal: string | null | undefined): MetaDestination[] {
  if (goal === "video") return ["WEBSITE", "WHATSAPP", "MESSENGER", "INSTAGRAM_DIRECT", "CALL", "PAGE_LIKES", "ON_POST"];
  if (goal === "conversions") return ["WEBSITE", "WHATSAPP", "MESSENGER", "INSTAGRAM_DIRECT"];
  if (goal === "traffic") return ["WEBSITE", "MESSENGER", "CALL", "INSTAGRAM_PROFILE"];
  if (goal === "leads") return ["WEBSITE", "CALL"];
  return ["WEBSITE"];
}

export const CTA_OPTIONS: { value: MetaCallToAction; label: string }[] = [
  { value: "LEARN_MORE", label: "Learn More" },
  { value: "SIGN_UP", label: "Sign Up" },
  { value: "SHOP_NOW", label: "Shop Now" },
  { value: "DOWNLOAD", label: "Download" },
  { value: "GET_QUOTE", label: "Get Quote" },
  { value: "SUBSCRIBE", label: "Subscribe" },
  { value: "CONTACT_US", label: "Contact Us" },
  { value: "APPLY_NOW", label: "Apply Now" },
  { value: "BOOK_TRAVEL", label: "Book Travel" },
  { value: "WATCH_MORE", label: "Watch More" },
  { value: "ORDER_NOW", label: "Order Now" },
];

/**
 * How each stored objective maps onto Meta, in plain English.
 *
 * `needsPixel` mirrors the server's `optimizationFor()` — those objectives
 * optimize against the Meta Pixel and Meta rejects the ad set without one, so
 * the wizard warns here rather than letting the user reach Publish and fail.
 */
export const OBJECTIVE_META: Record<
  string,
  { meta: string; label: string; description: string; needsPixel?: boolean }
> = {
  conversions: {
    meta: "OUTCOME_SALES",
    label: "Sales",
    description:
      "Meta hunts for people likely to actually buy, learning from who has purchased before. Needs your Meta Pixel installed and recording purchases — that's how it knows what a buyer looks like.",
    needsPixel: true,
  },
  sales: {
    meta: "OUTCOME_SALES",
    label: "Sales",
    description:
      "Meta hunts for people likely to actually buy. Needs your Meta Pixel installed and recording purchases.",
    needsPixel: true,
  },
  awareness: {
    meta: "OUTCOME_AWARENESS",
    label: "Awareness",
    description:
      "Meta shows your ad to as many different people as your budget allows. The cheapest way to be seen — judge it on how many people you reached, not on sales.",
  },
  traffic: {
    meta: "OUTCOME_TRAFFIC",
    label: "Website Visits",
    description:
      "Meta finds the people most likely to click through to your site. Works without any tracking set up, which makes it the safest place to start.",
  },
  leads: {
    meta: "OUTCOME_LEADS",
    label: "Leads",
    description:
      "Meta looks for people likely to fill in your form, not just click. Needs the Meta Pixel on your site so Meta can see which visits turned into enquiries.",
    needsPixel: true,
  },
  "lead generation": {
    meta: "OUTCOME_LEADS",
    label: "Leads",
    description:
      "Meta looks for people likely to fill in your form, not just click. Needs the Meta Pixel on your site so Meta can see which visits turned into enquiries.",
    needsPixel: true,
  },
  engagement: {
    meta: "OUTCOME_ENGAGEMENT",
    label: "Engagement",
    description:
      "Meta optimizes for likes, comments, shares and video views. Builds social proof on the post and warms up an audience you can retarget later.",
  },
  "video views": {
    meta: "OUTCOME_ENGAGEMENT",
    label: "Engagement",
    description:
      "Meta optimizes for people who watch and react. Good for building an audience, not for selling something today.",
  },
};

export function initialState(defaults: { headline?: string } = {}): WizardState {
  return {
    pageId: "",
    pageName: "",
    countries: [],
    cities: [],
    excludedCities: [],
    ageMin: 18,
    ageMax: 65,
    genders: [],
    interests: [],
    customAudiences: [],
    libraryAudienceId: null,
    excludedCustomAudiences: [],
    savedAudiences: [],
    destination: "WEBSITE",
    creativeSource: "library",
    creativeType: "IMAGE",
    carouselCards: [],
    placement: "all",
    videoWidth: null,
    videoHeight: null,
    imageHash: null,
    imageUrl: null,
    videoId: null,
    videoUrl: null,
    thumbnailUrl: null,
    libraryCreativeId: null,
    libraryCreativeName: null,
    headline: defaults.headline ?? "",
    message: "",
    description: "",
    headlineVariants: [],
    messageVariants: [],
    descriptionVariants: [],
    ctaVariants: [],
    linkUrl: "https://",
    callToAction: "LEARN_MORE",
    uploading: false,
    uploadFile: null,
  };
}

/* ──────────────────────────────────────────────────────────────────── */
/* Step 1 — Page picker                                                  */
/* ──────────────────────────────────────────────────────────────────── */

export function Step1Page({
  state,
  patch,
  adAccountId,
}: {
  state: WizardState;
  patch: (u: Partial<WizardState>) => void;
  /** The ad account (our id) the campaign publishes to. */
  adAccountId?: string | null;
}) {
  const pagesQ = useApi<MetaPage[]>((c) => c.getMetaPages(adAccountId), [adAccountId ?? ""], { key: "meta-pages" });
  const pages = pagesQ.data;

  // One Page: nothing to choose, so pick it. A Page this account can't
  // advertise from (picked under another account, or an old draft) is dropped
  // here rather than failing at publish.
  useEffect(() => {
    if (!pages) return;
    const current = pages.find((p) => p.id === state.pageId);
    if (current) {
      if (current.name !== state.pageName) patch({ pageName: current.name });
      return;
    }
    if (pages.length === 1) patch({ pageId: pages[0].id, pageName: pages[0].name });
    else if (state.pageId) patch({ pageId: "", pageName: "" });
  }, [pages, state.pageId, state.pageName, patch]);

  return (
    <div>
      <h3 className="mb-1 text-xl font-bold text-ink">
        Which Facebook Page should the ad be from?
      </h3>
      <p className="mb-5 text-sm text-ink-2">
        Every Meta ad has to &ldquo;originate&rdquo; from a Page. This is the
        sender identity people see in their feed.
      </p>

      {pagesQ.loading && (
        <div className="flex items-center justify-center py-12 text-sm text-ink-2">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Loading your Pages…
        </div>
      )}

      {pagesQ.error && (
        <div className="rounded-xl border border-neg/30 bg-neg-soft p-4 text-sm text-neg">
          Couldn&apos;t load Pages — {pagesQ.error}
        </div>
      )}

      {pagesQ.data && pagesQ.data.length === 0 && (
        <div className="rounded-xl border border-warn/30 bg-warn-soft p-4 text-sm text-warn">
          <p className="font-bold">No Pages with Advertise permission</p>
          <p className="mt-1 text-xs">
            Open Business Manager → Pages → assign yourself with the Advertiser
            role on at least one Page, then come back.
          </p>
        </div>
      )}

      {pagesQ.data && pagesQ.data.length > 0 && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {pagesQ.data.map((p) => {
            const selected = state.pageId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => patch({ pageId: p.id, pageName: p.name })}
                className={clsx(
                  "flex items-center gap-3 rounded-xl border-2 p-3 text-left transition",
                  selected
                    ? "border-brand bg-brand-soft shadow-[0_0_0_3px_rgb(var(--c-brand-soft))]"
                    : "border-line-2 bg-surface hover:border-line-2"
                )}
              >
                {p.pictureUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={p.pictureUrl}
                    alt={p.name}
                    className="h-10 w-10 rounded-full object-cover"
                  />
                ) : (
                  <div className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-3 text-xs font-bold text-ink-2">
                    {p.name.slice(0, 1).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-bold text-ink">
                    {p.name}
                  </div>
                  {p.category && (
                    <div className="truncate text-[11px] text-ink-2">
                      {p.category}
                    </div>
                  )}
                </div>
                {selected && (
                  <div className="flex h-5 w-5 items-center justify-center rounded-full bg-brand text-white">
                    <Check className="h-3 w-3" strokeWidth={3} />
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}
      {state.pageId && needsInstagram(state.destination ?? "WEBSITE") && (
        <InstagramAccountNote pageId={state.pageId} adAccountId={adAccountId} profile={state.destination === "INSTAGRAM_PROFILE"} />
      )}
    </div>
  );
}

/** Which Instagram account Instagram DM / profile ads from this Page run as, or how to link one. */
function InstagramAccountNote({ pageId, adAccountId, profile }: { pageId: string; adAccountId?: string | null; profile: boolean }) {
  const q = useApi((c) => c.getMetaInstagramAccount(pageId, adAccountId), [pageId, adAccountId ?? ""], { key: "meta-instagram" });
  if (q.loading) {
    return (
      <p className="mt-3 flex items-center gap-2 text-xs text-ink-2">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking this Page&apos;s Instagram account…
      </p>
    );
  }
  // Publishing checks again, so a failed lookup here only hides the note.
  if (q.error) return null;
  const ig = q.data;
  if (ig && (ig.username || !profile)) {
    return (
      <p className="mt-3 flex items-center gap-2 text-xs text-ink-2">
        <Check className="h-3.5 w-3.5 text-pos" strokeWidth={3} /> The ad runs as {ig.username ? <strong className="text-ink">@{ig.username}</strong> : "the Instagram account linked to this Page"} on Instagram.
      </p>
    );
  }
  return (
    <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn-soft p-3 text-xs leading-relaxed text-warn">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <strong>No Instagram account linked to this Page.</strong> Instagram message and profile ads run from your Instagram account. Link it in Meta Business Suite (Settings → Instagram accounts), or pick another destination on the Goal step.
        <a href="https://business.facebook.com/latest/settings" target="_blank" rel="noopener noreferrer" className="mt-1.5 flex items-center gap-1 font-semibold underline underline-offset-2">
          Open Business Suite settings <ExternalLink className="h-3 w-3" />
        </a>
      </div>
    </div>
  );
}

/* ──────────────────────────────────────────────────────────────────── */
/* Step 3 — Audience (Full)                                              */
/* ──────────────────────────────────────────────────────────────────── */

/** Prefill the whole targeting step from a reusable audience the user built
 *  on the Audiences page. Hidden when there are none saved. */
/** Wizard audience fields from a Meta targeting spec (a saved audience, or a draft's targeting). */
export function targetingToState(t: Partial<Audience["targeting"]> | null | undefined): Partial<WizardState> {
  if (!t || typeof t !== "object") return {};
  return {
    ageMin: t.age_min ?? 18,
    ageMax: t.age_max ?? 65,
    genders: t.genders ?? [],
    countries: t.geo_locations?.countries ?? [],
    // A name equal to the key means "unknown": Step3Audience looks it up.
    cities: (t.geo_locations?.cities ?? []).map((c) => ({
      key: c.key,
      name: c.name ?? c.key,
      ...(c.country_code ? { countryCode: c.country_code } : {}),
    })),
    interests: (t.interests ?? []).map((i) => ({ id: i.id, name: i.name ?? i.id })),
    customAudiences: (t.custom_audiences ?? []).map((c) => ({ id: c.id, name: c.name ?? c.id })),
  };
}

/** Wizard audience fields from a saved audience (Audiences page or ?audience=). */
export function audienceToState(a: Audience): Partial<WizardState> {
  return { ...targetingToState(a.targeting), libraryAudienceId: a.id };
}

function LoadSavedAudience({
  patch,
}: {
  patch: (u: Partial<WizardState>) => void;
}) {
  const q = useApi((c) => c.getAudiences({ limit: "100" }), []);
  // TikTok-only audiences aren't offered here.
  const audiences = (q.data?.audiences ?? []).filter((a) => a.platforms.includes("META"));
  if (q.loading || audiences.length === 0) return null;
  return (
    <div className="rounded-xl border border-brand/20 bg-brand-soft p-3">
      <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-brand">
        Load a saved audience
      </label>
      <select
        defaultValue=""
        onChange={(e) => {
          const a = audiences.find((x) => x.id === e.target.value);
          e.currentTarget.value = "";
          if (!a) return;
          patch(audienceToState(a));
          toast.success(`Loaded "${a.name}" — tweak below as needed.`);
        }}
        className="h-10 w-full cursor-pointer rounded-lg border border-line-2 bg-surface px-3 text-sm font-medium text-ink transition focus:border-brand focus:outline-none"
      >
        <option value="" disabled>
          Choose a saved audience…
        </option>
        {audiences.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <p className="mt-1 text-[10px] text-ink-2">
        Fills the fields below from an audience you built on the Audiences page.
      </p>
    </div>
  );
}

/**
 * Cities saved without a name or country (older AI audiences, resumed drafts)
 * get both from Meta, so chips read "Lahore" instead of a number and overlaps
 * with a selected country can be spotted here instead of at publish.
 */
function useCityDetails(
  state: WizardState,
  patch: (u: Partial<WizardState>) => void,
  adAccountId?: string | null
) {
  const api = useApiClient();
  // key → what Meta said (null: looked up, nothing known).
  const [looked, setLooked] = useState<Record<string, MetaGeoMeta["cities"][string] | null>>({});
  const missingKey = [
    ...new Set(
      [...state.cities, ...state.excludedCities]
        .filter((c) => !c.countryCode && !(c.key in looked))
        .map((c) => c.key)
    ),
  ]
    .sort()
    .join(",");

  useEffect(() => {
    if (!missingKey) return;
    const keys = missingKey.split(",");
    let live = true;
    const record = (res: MetaGeoMeta["cities"]) => {
      if (live) setLooked((l) => ({ ...l, ...Object.fromEntries(keys.map((k) => [k, res[k] ?? null])) }));
    };
    api
      .getMetaGeo({ cities: keys }, adAccountId)
      .then((res) => record(res.cities))
      .catch(() => record({}));
    return () => {
      live = false;
    };
  }, [missingKey, api, adAccountId]);

  // Apply what came back to the current lists (the user may have added or
  // removed cities while the lookup ran). Patches only on a real change.
  useEffect(() => {
    const fill = (list: SelectedCity[]) => {
      let changed = false;
      const out = list.map((c) => {
        const m = looked[c.key];
        if (!m) return c;
        const name = c.name && c.name !== c.key ? c.name : m.region ? `${m.name}, ${m.region}` : m.name;
        const countryCode = c.countryCode ?? m.countryCode;
        if (name === c.name && countryCode === c.countryCode) return c;
        changed = true;
        return { ...c, name, ...(countryCode ? { countryCode } : {}) };
      });
      return changed ? out : list;
    };
    const cities = fill(state.cities);
    const excludedCities = fill(state.excludedCities);
    if (cities !== state.cities || excludedCities !== state.excludedCities) patch({ cities, excludedCities });
  }, [looked, state.cities, state.excludedCities, patch]);
}

export function Step3Audience({
  state,
  patch,
  adAccountId,
}: {
  state: WizardState;
  patch: (u: Partial<WizardState>) => void;
  /** The ad account (our id) the campaign publishes to. Custom and saved
   *  audiences belong to one account, so the pickers list that one's. */
  adAccountId?: string | null;
}) {
  const audience = validateAudience(state);
  const hasLocation = state.countries.length > 0 || state.cities.length > 0;
  const coveredByAudience =
    state.customAudiences.length > 0 || state.savedAudiences.length > 0;
  useCityDetails(state, patch, adAccountId);
  const overlaps = locationOverlaps(state);
  const overlapCities = overlaps.flatMap((o) => o.cities);
  const keepCountries = () => {
    const drop = new Set(overlapCities.map((c) => c.key));
    patch({ cities: state.cities.filter((c) => !drop.has(c.key)) });
  };
  const keepCities = () => {
    const drop = new Set(overlaps.map((o) => o.country));
    patch({ countries: state.countries.filter((c) => !drop.has(c)) });
  };

  return (
    <div className="space-y-5">
      <div>
        <h3 className="mb-1 text-xl font-bold text-ink">
          Who should see this ad?
        </h3>
        <p className="text-sm text-ink-2">
          Location is required — everything else is optional, and leaving a
          field empty just means Meta targets broadly.
        </p>
      </div>

      {/* The one rule Meta enforces here. Shown as guidance up front, and only
          turns amber once it's actually unmet, so a fresh step doesn't open
          looking like an error. */}
      {!audience.ok && audience.reason && overlaps.length === 0 && (
        <div className="flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn-soft p-3.5">
          <AlertCircle
            className="mt-0.5 h-4 w-4 shrink-0 text-warn"
            strokeWidth={2.25}
          />
          <p className="text-xs leading-relaxed text-warn">
            {audience.reason}
          </p>
        </div>
      )}

      <LoadSavedAudience patch={patch} />

      <Section
        label={
          coveredByAudience ? "Location" : "Location (required)"
        }
        icon={MapPin}
      >
        {coveredByAudience && !hasLocation && (
          <p className="rounded-lg bg-surface-2 px-3 py-2 text-[11px] text-ink-2">
            Your saved/custom audience already defines who to reach, so a
            location isn&apos;t required. Add one to narrow it further.
          </p>
        )}
        {/* Meta refuses a city inside a country that's also picked. Ask which
            one the user meant, here, with one click to fix it. */}
        {overlaps.length > 0 && (
          <div role="alert" className="rounded-xl border border-warn/30 bg-warn-soft p-3.5">
            <p className="flex items-start gap-2 text-xs leading-relaxed text-warn">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2.25} />
              <span>
                {overlaps
                  .map((o) => `${joinNames(o.cities.map((c) => c.name.split(",")[0]))} ${o.cities.length === 1 ? "is" : "are"} in ${countryName(o.country)}`)
                  .join("; ")}
                , which you also picked. Meta won&apos;t run an ad that names both, so choose one:
              </span>
            </p>
            <div className="mt-2.5 flex flex-wrap gap-2 pl-6">
              <button
                type="button"
                onClick={keepCountries}
                className="rounded-lg border border-line-2 bg-surface px-3 py-1.5 text-xs font-bold text-ink transition hover:border-brand hover:text-brand"
              >
                All of {joinNames(overlaps.map((o) => countryName(o.country)))}
              </button>
              <button
                type="button"
                onClick={keepCities}
                className="rounded-lg border border-line-2 bg-surface px-3 py-1.5 text-xs font-bold text-ink transition hover:border-brand hover:text-brand"
              >
                Only {joinNames(overlapCities.map((c) => c.name.split(",")[0]))}
              </button>
            </div>
          </div>
        )}
        <CountryPicker
          values={state.countries}
          onChange={(v) => patch({ countries: v })}
          hint="Click to add or remove, or search for any country. Pick countries, cities, or both."
        />
        <CityPicker
          label="Cities to include"
          values={state.cities}
          onChange={(v) => patch({ cities: v })}
        />
        <CityPicker
          label="Cities to exclude"
          values={state.excludedCities}
          onChange={(v) => patch({ excludedCities: v })}
        />
      </Section>

      <Section label="Demographics" icon={Users}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
              Age range
            </label>
            <div className="flex items-center gap-2">
              <NumberInput
                value={state.ageMin}
                min={13}
                max={state.ageMax - 1}
                onChange={(v) => patch({ ageMin: v })}
              />
              <span className="text-ink-3">to</span>
              <NumberInput
                value={state.ageMax}
                min={state.ageMin + 1}
                max={65}
                onChange={(v) => patch({ ageMax: v })}
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
              Gender
            </label>
            <div className="inline-flex rounded-xl border border-line-2 bg-surface-2 p-0.5">
              {(
                [
                  { label: "All", value: [] as number[] },
                  { label: "Men", value: [1] },
                  { label: "Women", value: [2] },
                ] as const
              ).map((g) => {
                const selected =
                  JSON.stringify(g.value) === JSON.stringify(state.genders);
                return (
                  <button
                    key={g.label}
                    type="button"
                    onClick={() => patch({ genders: [...g.value] })}
                    className={clsx(
                      "rounded-lg px-3 py-1.5 text-xs font-bold transition",
                      selected
                        ? "bg-surface text-ink shadow-sm"
                        : "text-ink-2 hover:text-ink"
                    )}
                  >
                    {g.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </Section>

      <Section label="Interests" icon={Sparkles}>
        <InterestPicker
          values={state.interests}
          onChange={(v) => patch({ interests: v })}
        />
      </Section>

      <Section label="Custom audiences" icon={Library}>
        <CustomAudiencePicker
          label="Include"
          values={state.customAudiences}
          onChange={(v) => patch({ customAudiences: v })}
          adAccountId={adAccountId}
        />
        <CustomAudiencePicker
          label="Exclude"
          values={state.excludedCustomAudiences}
          onChange={(v) => patch({ excludedCustomAudiences: v })}
          adAccountId={adAccountId}
        />
      </Section>

      <Section label="Saved audiences" icon={Library}>
        <SavedAudiencePicker
          values={state.savedAudiences}
          onChange={(v) => patch({ savedAudiences: v })}
          adAccountId={adAccountId}
        />
      </Section>
    </div>
  );
}

/* ──────────────────────────────────────────────────────────────────── */
/* Step 5 — Creative                                                     */
/* ──────────────────────────────────────────────────────────────────── */

export function Step5Creative({
  state,
  patch,
  pageName,
  adAccountId,
}: {
  state: WizardState;
  patch: (u: Partial<WizardState>) => void;
  /** For the live preview's sender identity. */
  pageName: string;
  /** The ad account (our id) the campaign publishes to: uploads go there. */
  adAccountId?: string | null;
}) {
  const api = useApiClient();
  const fileRef = useRef<HTMLInputElement | null>(null);
  // A library video stored on TikTok is copied to Meta when picked.
  const [copying, setCopying] = useState<string | null>(null);
  const picked = useRef<string | null>(null);
  async function copyToMeta(c: Creative) {
    setCopying(c.name);
    try {
      const r = await api.metaVideoFromLibrary(c.id, adAccountId);
      // Still the one picked: use Meta's copy (publishing waits while Meta processes it).
      if (picked.current === c.id) patch({ videoId: r.videoId });
    } catch (err) {
      if (picked.current === c.id) toast.error(err instanceof Error ? err.message : "Couldn't copy the video to Meta.");
    } finally {
      setCopying(null);
    }
  }

  // "https://" is the seeded placeholder, so don't flag it as an error before
  // the user has typed anything real — only complain once they've engaged.
  const destination = state.destination ?? "WEBSITE";
  const toSite = destination === "WEBSITE";
  const urlValid = isValidDestinationUrl(state.linkUrl);
  const urlTouched = state.linkUrl.trim() !== "" && state.linkUrl.trim() !== "https://";
  const phoneValid = normalizePhone(state.phone) !== null;
  const phoneTouched = (state.phone ?? "").trim() !== "";

  const hasAsset = Boolean(
    state.imageHash ||
      state.imageUrl ||
      state.videoId ||
      state.videoUrl ||
      state.carouselCards.length >= 2
  );
  // Fetch IMAGE, VIDEO, and CAROUSEL creatives. We make three calls and
  // merge — the /creatives endpoint accepts a single `type` filter, so
  // this is the simplest path until we add multi-type filtering on the
  // backend.
  const imagesQ = useApi<CreativesResponse>(
    (c) => c.getCreatives({ type: "IMAGE", limit: "20" }),
    []
  );
  const videosQ = useApi<CreativesResponse>(
    (c) => c.getCreatives({ type: "VIDEO", limit: "20" }),
    []
  );
  const carouselsQ = useApi<CreativesResponse>(
    (c) => c.getCreatives({ type: "CAROUSEL", limit: "20" }),
    []
  );
  const creativesLoading =
    imagesQ.loading || videosQ.loading || carouselsQ.loading;
  const allCreatives = useMemo(() => {
    const imgs = imagesQ.data?.creatives ?? [];
    const vids = videosQ.data?.creatives ?? [];
    const cars = carouselsQ.data?.creatives ?? [];
    // Show most-recent first across all three types. Library creatives
    // carry `createdAt` as ISO strings — string compare works for ISO-8601.
    return [...imgs, ...vids, ...cars].sort((a, b) =>
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "")
    );
  }, [imagesQ.data, videosQ.data, carouselsQ.data]);

  // Fill the form from a library creative: its asset and its copy (a single
  // click behaves like "fill the form from this preset").
  function pickCreative(c: Creative) {
    picked.current = c.id;
    const copyPatch = extractCopyFields(c);
    // The link it ran with, unless the user already typed one.
    const link = extractLinkUrl(c);
    const linkPatch = link && (state.linkUrl.trim() === "" || state.linkUrl.trim() === "https://") ? { linkUrl: link } : {};
    if (c.type === "CAROUSEL") {
      patch({
        libraryCreativeId: c.id,
        libraryCreativeName: c.name,
        creativeType: "CAROUSEL",
        carouselCards: extractCarouselCards(c),
        // Clear other-asset fields so the submit handler takes the carousel branch unambiguously.
        imageHash: null,
        imageUrl: null,
        videoId: null,
        videoUrl: null,
        thumbnailUrl: null,
        videoWidth: null,
        videoHeight: null,
        ...copyPatch,
        ...linkPatch,
      });
    } else if (c.type === "VIDEO") {
      const v = extractVideoFields(c);
      patch({
        libraryCreativeId: c.id,
        libraryCreativeName: c.name,
        creativeType: "VIDEO",
        carouselCards: [],
        videoId: v.videoId,
        videoUrl: v.videoUrl,
        thumbnailUrl: v.thumbnailUrl,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        imageHash: null,
        imageUrl: null,
        ...copyPatch,
        ...linkPatch,
      });
      if (!v.videoId && videoOnTikTok(c.content)) void copyToMeta(c);
    } else {
      patch({
        libraryCreativeId: c.id,
        libraryCreativeName: c.name,
        creativeType: "IMAGE",
        carouselCards: [],
        imageUrl: extractImageUrl(c),
        // Carry the stored Meta image_hash through. Without it we send only the
        // preview URL, and for anything already on Meta that URL is a signed,
        // expiring scontent.fbcdn.net link — publish then asks Meta to
        // re-download its own CDN asset, which it refuses.
        imageHash: extractImageHash(c),
        videoId: null,
        videoUrl: null,
        thumbnailUrl: null,
        videoWidth: null,
        videoHeight: null,
        ...copyPatch,
        ...linkPatch,
      });
    }
  }

  // Ads synced from Meta that aren't in the library yet. Picking one saves it
  // there (with its image hash / video id) and fills the form from it.
  const pickingFromLibrary = state.creativeSource === "library";
  const metaAdsQ = useApi(
    (c) => (pickingFromLibrary ? c.getReusableMetaAds() : Promise.resolve({ ads: [] as ReusableMetaAd[] })),
    [pickingFromLibrary]
  );
  const metaAds = metaAdsQ.data?.ads ?? [];
  const [savingAd, setSavingAd] = useState<string | null>(null);
  async function pickMetaAd(ad: ReusableMetaAd) {
    setSavingAd(ad.adId);
    try {
      const c = await api.saveAdToLibrary(ad.adId);
      pickCreative(c);
      toast.success("Saved to your library and added to this ad");
      void Promise.all([imagesQ.refetch(), videosQ.refetch(), carouselsQ.refetch(), metaAdsQ.refetch()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't use that ad. Try again.");
    } finally {
      setSavingAd(null);
    }
  }

  async function handleUpload(file: File) {
    patch({ uploading: true, uploadFile: file });
    try {
      // Meta keeps images per ad account: upload to the one this campaign uses.
      const result = await api.uploadMetaImage(file, adAccountId);
      patch({
        imageHash: result.hash,
        imageUrl: result.url,
        creativeType: "IMAGE",
        carouselCards: [],
        videoId: null,
        videoUrl: null,
        thumbnailUrl: null,
        libraryCreativeId: null,
        libraryCreativeName: null,
      });
      toast.success("Image uploaded to Meta");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    } finally {
      patch({ uploading: false });
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h3 className="mb-1 text-xl font-bold text-ink">
          Ad creative
        </h3>
        <p className="text-sm text-ink-2">
          The image, headline, body, and link that make up the actual post
          people see in their feed.
        </p>
      </div>

      {/* Image source toggle */}
      <div>
        <label className="mb-2 block text-xs font-bold uppercase tracking-wider text-ink-2">
          Image source
        </label>
        <div className="inline-flex rounded-xl border border-line-2 bg-surface-2 p-0.5">
          {(
            [
              { value: "library", label: "Pick from library", icon: Library },
              { value: "upload", label: "Upload new", icon: Upload },
              { value: "url", label: "Paste URL", icon: LinkIcon },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() =>
                patch({
                  creativeSource: opt.value,
                  imageHash: null,
                  imageUrl: null,
                  videoId: null,
                  videoUrl: null,
                  thumbnailUrl: null,
                  videoWidth: null,
                  videoHeight: null,
                  carouselCards: [],
                  creativeType: "IMAGE",
                  libraryCreativeId: null,
                  libraryCreativeName: null,
                  // Don't reset the copy fields — the user might want to keep
                  // the AI-generated headline/body while switching the asset
                  // source. We only reset the *variant chips* because they're
                  // tied to a specific library creative.
                  headlineVariants: [],
                  messageVariants: [],
                  descriptionVariants: [],
                  ctaVariants: [],
                })
              }
              className={clsx(
                "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition",
                state.creativeSource === opt.value
                  ? "bg-surface text-ink shadow-sm"
                  : "text-ink-2 hover:text-ink"
              )}
            >
              <opt.icon className="h-3.5 w-3.5" />
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Library picker */}
      {state.creativeSource === "library" && (
        <div>
          {creativesLoading && (
            <div className="flex items-center gap-2 py-4 text-sm text-ink-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading creatives…
            </div>
          )}
          {!creativesLoading && allCreatives.length === 0 && (
            <div className="rounded-xl border border-dashed border-line-2 bg-surface-2 p-4 text-center text-sm text-ink-2">
              {metaAds.length > 0
                ? "Nothing saved to your library yet. Pick one of your Meta ads below, or use Upload new or Paste URL above."
                : metaAdsQ.loading
                  ? "Nothing saved to your library yet. Looking for your Meta ads…"
                  : "Nothing saved to your library yet. Make one in Creatives (Creative studio or Upload), or use Upload new or Paste URL above."}
            </div>
          )}
          {allCreatives.length > 0 && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {allCreatives.map((c) => {
                const selected = state.libraryCreativeId === c.id;
                const isVideo = c.type === "VIDEO";
                const isCarousel = c.type === "CAROUSEL";
                const previewUrl = extractImageUrl(c);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => pickCreative(c)}
                    className={clsx(
                      "group relative overflow-hidden rounded-xl border-2 text-left transition",
                      selected
                        ? "border-brand shadow-[0_0_0_3px_rgb(var(--c-brand-soft))]"
                        : "border-line-2 hover:border-line-2"
                    )}
                  >
                    {previewUrl ? (
                      // For both image AND video creatives the saved
                      // `content.url` is a still image (Meta's thumbnail
                      // for videos). Always render <img>; the type badge +
                      // play overlay below communicate that it's video.
                      <div className="relative">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={previewUrl}
                          alt={c.name}
                          className={clsx(
                            "aspect-square w-full object-cover",
                            isVideo && "bg-ink object-contain"
                          )}
                        />
                        {isVideo && (
                          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15">
                            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-white/95 shadow">
                              <svg
                                viewBox="0 0 24 24"
                                fill="currentColor"
                                className="ml-0.5 h-4 w-4 text-ink"
                                aria-hidden
                              >
                                <path d="M8 5v14l11-7z" />
                              </svg>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex aspect-square w-full items-center justify-center bg-surface-2 text-xs text-ink-3">
                        No preview
                      </div>
                    )}
                    {/* Type badge — so format is unmistakable in the picker. */}
                    <span
                      className={clsx(
                        "absolute left-2 top-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider shadow-sm backdrop-blur",
                        isVideo
                          ? "bg-black/75 text-white"
                          : isCarousel
                            ? "bg-warn text-white"
                            : "bg-white/90 text-black"
                      )}
                    >
                      {isVideo ? "Video" : isCarousel ? "Carousel" : "Image"}
                    </span>
                    <div className="truncate p-2 text-[11px] font-semibold text-ink">
                      {c.name}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {metaAds.length > 0 && (
            <div className="mt-4">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="text-xs font-bold uppercase tracking-wider text-ink-2">From your Meta ads</span>
                <span className="text-[11px] text-ink-3">Picking one saves it to your library</span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {metaAds.map((ad) => (
                  <button
                    key={ad.adId}
                    type="button"
                    disabled={savingAd !== null}
                    onClick={() => void pickMetaAd(ad)}
                    className="group relative overflow-hidden rounded-xl border-2 border-line-2 text-left transition hover:border-brand/50 disabled:cursor-wait"
                  >
                    {ad.imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={ad.imageUrl} alt={ad.name} className={clsx("aspect-square w-full object-cover", ad.format === "VIDEO" && "bg-ink object-contain")} />
                    ) : (
                      <div className="flex aspect-square w-full items-center justify-center bg-surface-2 text-xs text-ink-3">No preview</div>
                    )}
                    <span
                      className={clsx(
                        "absolute left-2 top-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider shadow-sm backdrop-blur",
                        ad.format === "VIDEO" ? "bg-black/75 text-white" : ad.format === "CAROUSEL" ? "bg-warn text-white" : "bg-white/90 text-black"
                      )}
                    >
                      {ad.format === "VIDEO" ? "Video" : ad.format === "CAROUSEL" ? `Carousel · ${ad.cardCount}` : "Image"}
                    </span>
                    {savingAd === ad.adId && (
                      <span className="absolute inset-0 flex items-center justify-center bg-surface/70">
                        <Loader2 className="h-5 w-5 animate-spin text-brand" aria-label="Saving to library" />
                      </span>
                    )}
                    <div className="p-2">
                      <div className="truncate text-[11px] font-semibold text-ink">{ad.name}</div>
                      <div className="truncate text-[10px] text-ink-3">{ad.campaignName}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {copying && (
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-line bg-surface-2 p-3 text-xs text-ink-2">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-brand" />
              Copying “{copying}” from TikTok to Meta. It takes a moment; Meta then processes it before the ad goes out.
            </div>
          )}

          {/* Library creative is selected but has no asset — guide the user
              to add one. Skipped for video creatives since they always have
              a videoId or videoUrl by the time they reach the library. */}
          {state.libraryCreativeId &&
            state.creativeType === "IMAGE" &&
            !state.imageUrl && (
            <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn-soft p-3">
              <ImageIcon
                className="mt-0.5 h-4 w-4 shrink-0 text-warn"
                strokeWidth={2.25}
              />
              <div className="flex-1 text-xs leading-relaxed text-warn">
                <strong>This creative has copy but no image.</strong> Switch to{" "}
                <strong>Upload new</strong> or <strong>Paste URL</strong> above
                to add one — your headline, body, and CTA will stay filled in.
              </div>
              <button
                type="button"
                onClick={() =>
                  patch({
                    creativeSource: "upload",
                    imageHash: null,
                    imageUrl: null,
                    libraryCreativeId: null,
                    libraryCreativeName: null,
                    // Keep variants so user can still swap copy after upload.
                  })
                }
                className="shrink-0 rounded-lg bg-warn px-2.5 py-1.5 text-[11px] font-bold text-white shadow-sm transition hover:bg-warn"
              >
                Upload now
              </button>
            </div>
          )}
        </div>
      )}

      {/* Upload — image-only at this surface; videos go through the
          Creatives tab → Upload Creative modal (where we run the transcode
          poll properly), then get picked from Library here. */}
      {state.creativeSource === "upload" && (
        <div>
          <div className="mb-2 flex items-start gap-2 rounded-lg bg-surface-2 px-3 py-2 text-[11px] text-ink-2">
            <ImageIcon
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-3"
              strokeWidth={2.25}
            />
            <span>
              For <strong>video ads</strong>, upload from{" "}
              <strong>Creatives → Upload Creative</strong> first, then pick the
              video from <strong>Pick from library</strong> here. That flow
              waits for Meta&apos;s transcode to finish.
            </span>
          </div>
          <input
            type="file"
            ref={fileRef}
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleUpload(f);
            }}
          />
          {state.imageUrl ? (
            <div className="rounded-xl border border-line-2 bg-surface p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={state.imageUrl}
                alt="Uploaded"
                className="mx-auto max-h-60 rounded-lg object-contain"
              />
              <p className="mt-2 text-center text-xs text-ink-2">
                Uploaded to Meta — image hash <code>{state.imageHash?.slice(0, 12)}…</code>
              </p>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="mt-2 w-full text-xs font-semibold text-brand hover:underline"
              >
                Replace image
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={state.uploading}
              className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-line-2 bg-surface-2 p-8 transition hover:border-brand/30 hover:bg-brand-soft disabled:cursor-not-allowed"
            >
              {state.uploading ? (
                <>
                  <Loader2 className="h-6 w-6 animate-spin text-brand" />
                  <span className="text-sm font-semibold text-ink">
                    Uploading to Meta…
                  </span>
                </>
              ) : (
                <>
                  <Upload className="h-6 w-6 text-ink-3" />
                  <span className="text-sm font-semibold text-ink">
                    Click to upload image
                  </span>
                  <span className="text-[11px] text-ink-2">
                    JPG, PNG up to 10MB. Recommended 1200×630.
                  </span>
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* URL paste — auto-detects image vs video from extension. Falls back
          to image when the URL doesn't end in a known video extension; the
          worst case is the backend image-uploads a video URL and Meta
          rejects it with a clear error. */}
      {state.creativeSource === "url" && (
        <UrlPasteTab state={state} patch={patch} />
      )}

      {/* Per-card edits live in the Creatives tab's detail modal; the
          publish wizard keeps it simple — pick the carousel, see the
          preview in the Review step, hit publish. */}

      {/* Placement picker — controls where the ad runs. Maps to Meta's
          publisher_platforms + positions arrays at submit time. */}
      {destination === "CALL" || destination === "INSTAGRAM_PROFILE" ? (
        <p className="rounded-xl border border-line-2 bg-surface-2 p-3 text-xs leading-relaxed text-ink-2">
          {destination === "CALL"
            ? "Call ads run on Facebook, on phones only, so people can tap to call. Meta shows them to people 18 and over."
            : "Instagram profile ads run on Instagram only."}
        </p>
      ) : (
        <PlacementPicker state={state} patch={patch} />
      )}

      {/* Copy fields */}
      <div className="space-y-3 border-t border-line pt-4">
        <div>
          <label
            htmlFor="ad-message"
            className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2"
          >
            Body copy (required)
          </label>
          <textarea
            id="ad-message"
            value={state.message}
            onChange={(e) => patch({ message: e.target.value })}
            rows={3}
            maxLength={COPY_LIMITS.message.max}
            aria-invalid={!state.message.trim()}
            placeholder="The main text people see above the image. Speak to your audience's pain or aspiration."
            className={clsx(
              "w-full rounded-xl border px-3 py-2 text-sm transition focus:outline-none",
              !state.message.trim()
                ? "border-line-2 focus:border-brand"
                : state.message.length > COPY_LIMITS.message.warn
                  ? "border-warn/30 focus:border-warn/30"
                  : "border-line-2 focus:border-brand"
            )}
          />
          <CharCounter
            value={state.message}
            warn={COPY_LIMITS.message.warn}
            max={COPY_LIMITS.message.max}
            hint={
              state.message.length > COPY_LIMITS.message.warn
                ? "Feed cuts off around 120 characters — the rest hides behind “See more”."
                : "The first line is what most people read. Lead with the benefit."
            }
          />
          <VariantChips
            variants={state.messageVariants}
            currentValue={state.message}
            onPick={(v) => patch({ message: v })}
          />
        </div>

        {destination !== "ON_POST" && (
        <div>
          <label
            htmlFor="ad-headline"
            className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2"
          >
            Headline
          </label>
          <input
            id="ad-headline"
            type="text"
            value={state.headline}
            onChange={(e) => patch({ headline: e.target.value })}
            maxLength={COPY_LIMITS.headline.max}
            placeholder="Short bold headline (shows below image)"
            className={clsx(
              "h-11 w-full rounded-xl border px-3 text-sm transition focus:outline-none",
              state.headline.length > COPY_LIMITS.headline.warn
                ? "border-warn/30 focus:border-warn/30"
                : "border-line-2 focus:border-brand"
            )}
          />
          <CharCounter
            value={state.headline}
            warn={COPY_LIMITS.headline.warn}
            max={COPY_LIMITS.headline.max}
            hint={
              state.headline.length > COPY_LIMITS.headline.warn
                ? "Getting long — Meta may trim this on smaller screens."
                : undefined
            }
          />
          <VariantChips
            variants={state.headlineVariants}
            currentValue={state.headline}
            onPick={(v) => patch({ headline: v })}
          />
        </div>
        )}

        {destination !== "ON_POST" && (
        <div>
          <label
            htmlFor="ad-description"
            className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2"
          >
            Link description (optional)
          </label>
          <input
            id="ad-description"
            type="text"
            value={state.description}
            onChange={(e) => patch({ description: e.target.value })}
            maxLength={COPY_LIMITS.description.max}
            placeholder="Subtitle below headline"
            className={clsx(
              "h-11 w-full rounded-xl border px-3 text-sm transition focus:outline-none",
              state.description.length > COPY_LIMITS.description.warn
                ? "border-warn/30 focus:border-warn/30"
                : "border-line-2 focus:border-brand"
            )}
          />
          <CharCounter
            value={state.description}
            warn={COPY_LIMITS.description.warn}
            max={COPY_LIMITS.description.max}
            hint={
              state.description.length > COPY_LIMITS.description.warn
                ? "Most placements only show the first ~28 characters."
                : undefined
            }
          />
          <VariantChips
            variants={state.descriptionVariants}
            currentValue={state.description}
            onPick={(v) => patch({ description: v })}
          />
        </div>
        )}

        {!toSite && (
          <div className="flex items-start gap-2.5 rounded-xl border border-line-2 bg-surface-2 p-3 text-xs leading-relaxed text-ink-2">
            <LinkIcon className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
            <div>
              {destination === "WHATSAPP" ? (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad&apos;s button is{" "}
                  <strong>Send WhatsApp message</strong> and opens a chat with the WhatsApp Business number linked to your Facebook Page.
                </>
              ) : destination === "MESSENGER" ? (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad&apos;s button is <strong>Send message</strong> and opens a Messenger chat with your Facebook Page.
                </>
              ) : destination === "INSTAGRAM_DIRECT" ? (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad&apos;s button is <strong>Send Instagram message</strong> and opens a chat with your Instagram account.
                </>
              ) : destination === "CALL" ? (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad&apos;s button is <strong>Call now</strong> and dials the number below.
                </>
              ) : destination === "INSTAGRAM_PROFILE" ? (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad&apos;s button is <strong>View Instagram profile</strong> and opens your profile.
                </>
              ) : destination === "PAGE_LIKES" ? (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad&apos;s button is <strong>Like Page</strong>, so people like or follow your Page without leaving the feed.
                </>
              ) : (
                <>
                  <strong className="text-ink">No link needed.</strong> The ad runs as a post from your Page, with Like, Comment and Share instead of a button.
                </>
              )}{" "}
              To send people to a website instead, change it on the Goal step.
            </div>
          </div>
        )}
        {destination === "CALL" && (
          <div>
            <label htmlFor="ad-phone" className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
              Phone number (required)
            </label>
            <input
              id="ad-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              value={state.phone ?? ""}
              onChange={(e) => patch({ phone: e.target.value })}
              aria-invalid={!phoneValid}
              placeholder="+92 300 1234567"
              className={clsx(
                "h-11 w-full rounded-xl border px-3 text-sm transition focus:outline-none",
                phoneTouched && !phoneValid ? "border-neg/30 focus:border-neg/30" : "border-line-2 focus:border-brand"
              )}
            />
            {phoneTouched && !phoneValid ? (
              <p className="mt-1 text-[11px] font-semibold text-neg">Start with + and the country code, for example +92 300 1234567.</p>
            ) : (
              <p className="mt-1 text-[11px] text-ink-2">
                Meta needs a number in the country you&apos;re targeting. Set your Page&apos;s opening hours so calls come when someone can answer.
              </p>
            )}
          </div>
        )}
        {!toSite && state.creativeType === "CAROUSEL" && (
          <div className="flex items-start gap-2.5 rounded-xl border border-warn/30 bg-warn-soft p-3 text-xs leading-relaxed text-warn">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <strong>A carousel needs a website link for its cards.</strong> Pick an image or video above, or send people to a website on the Goal step.
            </div>
          </div>
        )}

        {toSite && (
        <>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2">
            <label
              htmlFor="ad-link"
              className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2"
            >
              Destination URL (required)
            </label>
            <input
              id="ad-link"
              type="url"
              value={state.linkUrl}
              onChange={(e) => patch({ linkUrl: e.target.value })}
              aria-invalid={!urlValid}
              placeholder="https://your-site.com/landing"
              className={clsx(
                "h-11 w-full rounded-xl border px-3 text-sm transition focus:outline-none",
                urlTouched && !urlValid
                  ? "border-neg/30 focus:border-neg/30"
                  : "border-line-2 focus:border-brand"
              )}
            />
            {urlTouched && !urlValid && (
              <p className="mt-1 text-[11px] font-semibold text-neg">
                Enter the full web address people should land on, starting with
                https://
              </p>
            )}
          </div>
          <div>
            <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
              Call to action
            </label>
            <select
              value={state.callToAction}
              onChange={(e) =>
                patch({ callToAction: e.target.value as MetaCallToAction })
              }
              className="h-11 w-full rounded-xl border border-line-2 bg-surface px-3 text-sm transition focus:border-brand focus:outline-none"
            >
              {CTA_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        {state.ctaVariants.length > 1 && (
          <VariantChips
            label="AI suggested CTAs"
            variants={state.ctaVariants.map(
              (v) => CTA_OPTIONS.find((o) => o.value === v)?.label ?? v
            )}
            currentValue={
              CTA_OPTIONS.find((o) => o.value === state.callToAction)?.label ??
              state.callToAction
            }
            onPick={(label) => {
              const opt = CTA_OPTIONS.find((o) => o.label === label);
              if (opt) patch({ callToAction: opt.value });
            }}
          />
        )}
        </>
        )}
      </div>

      {/* Live preview — updates as they type. Seeing the real thing while
          writing it is what stops a headline getting truncated or an image
          getting cropped badly, so it belongs HERE, not only on Review. */}
      <div className="border-t border-line pt-4">
        <div className="mb-2 flex items-center gap-1.5">
          <Eye className="h-3.5 w-3.5 text-brand" strokeWidth={2.5} />
          <span className="text-xs font-bold uppercase tracking-wider text-ink-2">
            Live preview
          </span>
        </div>
        {hasAsset ? (
          <MetaAdPreview
            pageName={pageName || "Your Page"}
            imageUrl={state.imageUrl}
            videoUrl={state.creativeType === "VIDEO" ? state.videoUrl : null}
            videoThumbnailUrl={
              state.creativeType === "VIDEO" ? state.thumbnailUrl : null
            }
            videoId={state.creativeType === "VIDEO" ? state.videoId : null}
            carouselCards={
              state.creativeType === "CAROUSEL" ? state.carouselCards : null
            }
            message={state.message}
            headline={state.headline}
            description={state.description}
            linkUrl={
              toSite
                ? state.linkUrl
                : destination === "WHATSAPP"
                  ? "https://wa.me"
                  : destination === "MESSENGER"
                    ? "https://m.me"
                    : needsInstagram(destination)
                      ? "https://instagram.com"
                      : "https://facebook.com"
            }
            callToAction={
              toSite
                ? CTA_OPTIONS.find((c) => c.value === state.callToAction)?.label ?? state.callToAction
                : DESTINATIONS[destination].button ?? "Like"
            }
            initialPlacement={
              state.placement === "reels_stories" ? "reels" : "facebook"
            }
          />
        ) : (
          <div className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-line-2 bg-surface-2 px-6 py-10 text-center">
            <ImageIcon className="mb-2 h-6 w-6 text-ink-3" />
            <p className="text-sm font-semibold text-ink-2">
              Add an image or video to see your ad
            </p>
            <p className="mt-0.5 text-xs text-ink-2">
              Pick one from your library, upload a new one, or paste a URL above.
            </p>
          </div>
        )}
        {hasAsset && destination === "ON_POST" && (
          <p className="mt-2 text-[11px] text-ink-3">On Meta a post ad shows Like, Comment and Share under it, not a button.</p>
        )}
      </div>
    </div>
  );
}

/* ──────────────────────────────────────────────────────────────────── */
/* Step 6 — Review                                                       */
/* ──────────────────────────────────────────────────────────────────── */

function Section({
  label,
  icon: Icon,
  children,
}: {
  label: string;
  icon: typeof MapPin;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-line-2 bg-surface p-4">
      <div className="mb-3 flex items-center gap-2">
        <Icon className="h-4 w-4 text-brand" strokeWidth={2.25} />
        <h4 className="text-sm font-bold text-ink">{label}</h4>
      </div>
      <div className="space-y-3">{children}</div>
    </div>
  );
}

function NumberInput({
  value,
  onChange,
  min,
  max,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
}) {
  return (
    <input
      type="number"
      min={min}
      max={max}
      value={value}
      onChange={(e) => {
        const n = parseInt(e.target.value, 10);
        if (!Number.isNaN(n)) onChange(Math.min(max, Math.max(min, n)));
      }}
      className="h-9 w-20 rounded-lg border border-line-2 px-2 text-center text-sm font-bold transition focus:border-brand focus:outline-none"
    />
  );
}

/**
 * Character counter that turns amber as the text approaches the point where
 * Meta starts truncating, and red once past it. A plain "n/max" counter tells
 * the user nothing until they hit a wall they didn't know was there.
 */
function CharCounter({
  value,
  warn,
  max,
  hint,
}: {
  value: string;
  warn: number;
  max: number;
  hint?: string;
}) {
  const len = value.length;
  const over = len > warn;
  const atLimit = len >= max;
  return (
    <div className="mt-1 flex items-start justify-between gap-3">
      <span
        className={clsx(
          "text-[11px] leading-snug",
          over ? "font-semibold text-warn" : "text-ink-3"
        )}
      >
        {over && hint ? hint : hint && !over ? hint : ""}
      </span>
      <span
        className={clsx(
          "shrink-0 text-[11px] font-semibold tabular-nums",
          atLimit
            ? "text-neg"
            : over
              ? "text-warn"
              : "text-ink-3"
        )}
      >
        {len}/{max}
      </span>
    </div>
  );
}

/**
 * Where the ad will run. Three preset options instead of the 30+
 * checkbox grid Ads Manager shows — beta users don't need granular per-
 * position toggles, and "all" is the right default for almost everyone.
 *
 * Also surfaces an aspect-ratio warning when the picked placement is
 * incompatible with the picked video's orientation:
 *   - "feed" + vertical 9:16 video → Meta will letterbox the video
 *   - "reels_stories" + horizontal/square video → Reels delivery skipped
 */
function PlacementPicker({
  state,
  patch,
}: {
  state: WizardState;
  patch: (u: Partial<WizardState>) => void;
}) {
  // Compute the aspect-ratio mismatch hint, if any. We only show it when
  // the user explicitly picked a placement that filters by orientation
  // and the video doesn't match — silent on "all".
  const mismatch = (() => {
    if (state.creativeType !== "VIDEO") return null;
    if (!state.videoWidth || !state.videoHeight) return null;
    const ratio = state.videoWidth / state.videoHeight;
    const isVertical = ratio < 0.85;
    if (state.placement === "feed" && isVertical) {
      return "Your video is vertical (9:16). Feed placements expect square or horizontal — Meta will letterbox it.";
    }
    if (state.placement === "reels_stories" && !isVertical) {
      return "Your video isn't 9:16 vertical. Reels & Stories will skip delivery for this ad.";
    }
    return null;
  })();

  return (
    <div className="border-t border-line pt-4">
      <label className="mb-2 block text-xs font-bold uppercase tracking-wider text-ink-2">
        Where it runs
      </label>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {PLACEMENT_OPTIONS.map((opt) => {
          const selected = state.placement === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => patch({ placement: opt.value })}
              className={clsx(
                "rounded-xl border-2 p-3 text-left transition",
                selected
                  ? "border-brand bg-brand-soft shadow-[0_0_0_3px_rgb(var(--c-brand-soft))]"
                  : "border-line-2 bg-surface hover:border-line-2"
              )}
            >
              <div
                className={clsx(
                  "text-xs font-bold",
                  selected ? "text-brand" : "text-ink"
                )}
              >
                {opt.label}
              </div>
              <div className="mt-1 text-[10px] leading-snug text-ink-2">
                {opt.description}
              </div>
            </button>
          );
        })}
      </div>
      {mismatch && (
        <div className="mt-2 flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-soft p-2.5 text-[11px] leading-relaxed text-warn">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden
          >
            <path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
          </svg>
          <span>{mismatch}</span>
        </div>
      )}
    </div>
  );
}

/**
 * URL paste tab — supports both image + video URLs. We auto-detect the
 * asset type from the file extension so the user doesn't have to flip a
 * toggle. The detected type drives:
 *   - which wizard state field gets populated (imageUrl vs videoUrl)
 *   - whether the preview renders <img> or <video>
 *   - the help text + placeholder
 */
function UrlPasteTab({
  state,
  patch,
}: {
  state: WizardState;
  patch: (u: Partial<WizardState>) => void;
}) {
  const VIDEO_EXT = /\.(mp4|mov|webm|m4v)(\?|#|$)/i;
  // Whichever side currently has a value is the live URL we render.
  const liveUrl = state.videoUrl ?? state.imageUrl ?? "";
  const looksLikeVideo = VIDEO_EXT.test(liveUrl);

  function handleChange(url: string) {
    const trimmed = url.trim();
    if (VIDEO_EXT.test(trimmed)) {
      patch({
        creativeType: "VIDEO",
        videoUrl: trimmed,
        imageUrl: null,
        imageHash: null,
        videoId: null,
        thumbnailUrl: null,
        libraryCreativeId: null,
        libraryCreativeName: null,
      });
    } else {
      patch({
        creativeType: "IMAGE",
        imageUrl: trimmed,
        videoUrl: null,
        videoId: null,
        thumbnailUrl: null,
        imageHash: null,
        libraryCreativeId: null,
        libraryCreativeName: null,
      });
    }
  }

  return (
    <div>
      <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
        Public image or video URL
      </label>
      <input
        type="url"
        value={liveUrl}
        onChange={(e) => handleChange(e.target.value)}
        placeholder="https://example.com/asset.jpg  (or .mp4, .mov, .webm)"
        className="h-11 w-full rounded-xl border border-line-2 px-3 text-sm transition focus:border-brand focus:outline-none"
      />
      <p className="mt-1 text-[11px] text-ink-2">
        Meta downloads + processes the asset on publish. Video URLs are
        auto-detected by extension; ad publishing will wait for Meta&apos;s
        transcode (usually 10–30 seconds).
      </p>
      {liveUrl.startsWith("http") &&
        (looksLikeVideo ? (
          <video
            src={liveUrl}
            controls
            playsInline
            muted
            preload="metadata"
            className="mt-3 max-h-60 w-full rounded-lg border border-line-2 bg-ink object-contain"
          />
        ) : (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={liveUrl}
            alt="Preview"
            className="mt-3 max-h-60 rounded-lg border border-line-2 object-contain"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ))}
    </div>
  );
}

/** The destination a creative saved from a Meta ad ran with. */
function extractLinkUrl(c: Creative): string | null {
  if (!c.content || typeof c.content !== "object") return null;
  const v = (c.content as Record<string, unknown>).linkUrl;
  return typeof v === "string" && /^https?:\/\//.test(v) ? v : null;
}

function extractImageUrl(c: Creative): string | null {
  if (!c.content || typeof c.content !== "object") return null;
  const obj = c.content as Record<string, unknown>;
  if (typeof obj.imageUrl === "string") return obj.imageUrl;
  if (typeof obj.url === "string") return obj.url;
  if (typeof obj.image === "string") return obj.image;
  return null;
}

/**
 * The Meta `image_hash` stored on a library creative, if it has one.
 *
 * Creatives that were uploaded to (or generated on) Meta save their hash —
 * see the Creatives page, which notes it exists so "the publish wizard can
 * skip re-uploading to Meta". The wizard previously never read it back, so it
 * fell through to the URL path and asked Meta to fetch its own
 * scontent.fbcdn.net URL. Those are signed, referrer-protected and expiring,
 * and Meta rejects the attempt outright.
 *
 * Returns null for creatives that only ever had a plain hosted URL (e.g. a
 * pasted third-party image) — those legitimately need the upload path.
 */
function extractImageHash(c: Creative): string | null {
  if (!c.content || typeof c.content !== "object") return null;
  const obj = c.content as Record<string, unknown>;
  return typeof obj.imageHash === "string" && obj.imageHash.trim() !== ""
    ? obj.imageHash
    : null;
}

/**
 * Pull video-asset fields off a library creative. Returns the Meta video_id
 * if the upload modal already uploaded it (the common path), plus a thumbnail
 * URL if Meta auto-generated one and the preview URL we display in-app.
 *
 * If the library creative was saved via URL paste, only `url` will be set —
 * the publish backend then uploads to Meta + polls transcode at publish time.
 */
/**
 * Pull carousel cards off a library creative. Library carousels store the
 * card list at `content.cards` (set by the Upload Creative modal's carousel
 * flow). Each saved card carries `imageUrl` (Meta-hosted) + `imageHash`
 * (pre-uploaded handle) + optional headline / description / link.
 *
 * Returns an empty array for non-carousel creatives or malformed content.
 */
function extractCarouselCards(c: Creative): Array<{
  imageUrl: string | null;
  imageHash: string | null;
  headline: string;
  description: string;
  link: string;
}> {
  if (!c.content || typeof c.content !== "object") return [];
  const obj = c.content as Record<string, unknown>;
  if (!Array.isArray(obj.cards)) return [];
  return obj.cards
    .map((raw): {
      imageUrl: string | null;
      imageHash: string | null;
      headline: string;
      description: string;
      link: string;
    } | null => {
      if (!raw || typeof raw !== "object") return null;
      const card = raw as Record<string, unknown>;
      return {
        imageUrl:
          typeof card.imageUrl === "string"
            ? card.imageUrl
            : typeof card.url === "string"
              ? card.url
              : null,
        imageHash:
          typeof card.imageHash === "string" ? card.imageHash : null,
        headline:
          typeof card.headline === "string"
            ? card.headline
            : typeof card.name === "string"
              ? card.name
              : "",
        description:
          typeof card.description === "string" ? card.description : "",
        link: typeof card.link === "string" ? card.link : "",
      };
    })
    .filter((card): card is NonNullable<typeof card> => card !== null);
}

/** A library video stored on TikTok (and not on Meta yet). */
export function videoOnTikTok(content: unknown): boolean {
  if (!content || typeof content !== "object") return false;
  const o = content as Record<string, unknown>;
  return typeof o.videoId !== "string" && Boolean(o.tiktok) && typeof o.tiktok === "object" && Object.keys(o.tiktok as object).length > 0;
}

function extractVideoFields(c: Creative): {
  videoId: string | null;
  videoUrl: string | null;
  thumbnailUrl: string | null;
  videoWidth: number | null;
  videoHeight: number | null;
} {
  if (!c.content || typeof c.content !== "object")
    return {
      videoId: null,
      videoUrl: null,
      thumbnailUrl: null,
      videoWidth: null,
      videoHeight: null,
    };
  const obj = c.content as Record<string, unknown>;
  // `videoUrl` is the ONLY playable-video field. Don't fall back to
  // `content.url` here — for device-uploaded videos, `content.url` is a
  // thumbnail (image) and feeding it into `<video src>` produces a broken
  // player. The wizard's MetaAdPreview falls through to thumbnail-as-img
  // when videoUrl is null but thumbnailUrl is set.
  // Two saved shapes: a device upload has `videoId` and `url` = its poster;
  // a pasted link has only `url`, and that url IS the video file. Without
  // this the pasted video counted as "no asset" and couldn't be published.
  const videoId = typeof obj.videoId === "string" ? obj.videoId : null;
  const url = typeof obj.url === "string" ? obj.url : null;
  // A third shape: stored on TikTok, `url` is its poster (copied to Meta when picked).
  const poster = Boolean(videoId) || videoOnTikTok(obj);
  const thumb =
    typeof obj.thumbnailUrl === "string"
      ? obj.thumbnailUrl
      : poster
        ? url
        : null;
  return {
    videoId,
    videoUrl: typeof obj.videoUrl === "string" ? obj.videoUrl : !poster ? url : null,
    thumbnailUrl: thumb,
    videoWidth: typeof obj.videoWidth === "number" ? obj.videoWidth : null,
    videoHeight: typeof obj.videoHeight === "number" ? obj.videoHeight : null,
  };
}

/**
 * When the user picks a library creative whose content includes AI-generated
 * copy (headlines, primary_texts, descriptions, ctas — the shape produced by
 * our /api/ai/generate-copy endpoint), pull out the first variant of each
 * field so the publish wizard form auto-populates. Returns a partial patch
 * for the wizard state.
 *
 * We pick item [0] from each array because the AI is prompted to put the
 * "pick the strongest" variant first. The remaining variants come back via
 * the *Variants arrays so the wizard can render swap chips below each field.
 */
function extractCopyFields(c: Creative): {
  headline?: string;
  message?: string;
  description?: string;
  callToAction?: MetaCallToAction;
  headlineVariants?: string[];
  messageVariants?: string[];
  descriptionVariants?: string[];
  ctaVariants?: MetaCallToAction[];
} {
  if (!c.content || typeof c.content !== "object") return {};
  const obj = c.content as {
    headlines?: unknown;
    primary_texts?: unknown;
    descriptions?: unknown;
    ctas?: unknown;
    source?: unknown;
    headline?: unknown;
    body?: unknown;
    description?: unknown;
    callToAction?: unknown;
  };

  // Saved from a Meta ad: the copy exactly as it ran (no AI-variant trimming).
  if (obj.source === "meta_ad") {
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
    const cta = CTA_OPTIONS.find((o) => o.value === obj.callToAction)?.value;
    const out: ReturnType<typeof extractCopyFields> = { headlineVariants: [], messageVariants: [], descriptionVariants: [], ctaVariants: [] };
    if (text(obj.headline)) out.headline = text(obj.headline);
    if (text(obj.body)) out.message = text(obj.body);
    if (text(obj.description)) out.description = text(obj.description);
    if (cta) out.callToAction = cta;
    return out;
  }

  const headlines = sanitizeStringArray(obj.headlines).map((s) => s.slice(0, 40));
  const messages = sanitizeStringArray(obj.primary_texts).map((s) => s.slice(0, 125));
  const descs = sanitizeStringArray(obj.descriptions).map((s) => s.slice(0, 30));
  // Map AI's free-text CTAs ("Shop now", "Learn more") onto Meta's enum.
  // De-dupe by enum so we don't show three different chips that all map to
  // LEARN_MORE.
  const ctas = sanitizeStringArray(obj.ctas)
    .map(mapAiCtaToEnum)
    .filter((v, i, arr) => arr.indexOf(v) === i);

  const out: ReturnType<typeof extractCopyFields> = {};
  if (headlines.length) {
    out.headline = headlines[0];
    out.headlineVariants = headlines;
  }
  if (messages.length) {
    out.message = messages[0];
    out.messageVariants = messages;
  }
  if (descs.length) {
    out.description = descs[0];
    out.descriptionVariants = descs;
  }
  if (ctas.length) {
    out.callToAction = ctas[0];
    out.ctaVariants = ctas;
  }
  return out;
}

/**
 * Renders a row of AI-generated variant suggestions under a copy field. The
 * currently-selected variant is highlighted; clicking another swaps it in.
 * Doesn't render anything when there's only one (or zero) variant — no point
 * showing a "swap" UI when there's nothing to swap to.
 */
function VariantChips({
  variants,
  currentValue,
  onPick,
  label = "AI variants",
}: {
  variants: string[];
  currentValue: string;
  onPick: (variant: string) => void;
  label?: string;
}) {
  if (!variants || variants.length < 2) return null;
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-brand">
        <Sparkles className="h-3 w-3" strokeWidth={2.5} />
        {label}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {variants.map((v, i) => {
          const isActive = v === currentValue;
          return (
            <button
              key={`${i}-${v}`}
              type="button"
              onClick={() => onPick(v)}
              className={clsx(
                "max-w-full truncate rounded-full border px-2.5 py-1 text-[11px] font-medium transition",
                isActive
                  ? "border-brand bg-brand text-white shadow-sm"
                  : "border-line-2 bg-surface text-ink hover:border-brand/40 hover:bg-brand-soft hover:text-brand"
              )}
              title={v}
            >
              {v}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function sanitizeStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
}

/**
 * Fuzzy-map an AI-generated CTA string to the closest Meta enum value.
 * Falls back to LEARN_MORE because it's the safest default — works for
 * almost any campaign type and never flags Meta's review.
 */
function mapAiCtaToEnum(text: string): MetaCallToAction {
  const t = text.toLowerCase().trim();
  if (/shop|buy|cart/.test(t)) return "SHOP_NOW";
  if (/sign[- ]?up|join|register/.test(t)) return "SIGN_UP";
  if (/download|install/.test(t)) return "DOWNLOAD";
  if (/quote|estimate|pricing/.test(t)) return "GET_QUOTE";
  if (/subscribe/.test(t)) return "SUBSCRIBE";
  if (/contact|reach/.test(t)) return "CONTACT_US";
  if (/apply/.test(t)) return "APPLY_NOW";
  if (/book|reserve|schedule/.test(t)) return "BOOK_TRAVEL";
  if (/watch|view/.test(t)) return "WATCH_MORE";
  if (/order/.test(t)) return "ORDER_NOW";
  return "LEARN_MORE";
}


/* ──────────────────────────────────────────────────────────────────── */
/* Readiness + payload                                                   */
/* ──────────────────────────────────────────────────────────────────── */

/**
 * The Ads step is complete: body copy, a destination Meta accepts, and a real
 * asset. A library creative with no media resolves to nothing at publish
 * time, so `libraryCreativeId` alone is NOT enough.
 */
export function isCreativeReady(s: WizardState): boolean {
  if (!s.message.trim()) return false;
  const destination = s.destination ?? "WEBSITE";
  // Only a website ad has a link, and only it can be a carousel (each card links somewhere).
  if (destination === "WEBSITE" && !isValidDestinationUrl(s.linkUrl)) return false;
  if (destination !== "WEBSITE" && s.creativeType === "CAROUSEL") return false;
  if (destination === "CALL" && !normalizePhone(s.phone)) return false;
  return Boolean(s.imageHash || s.imageUrl || s.videoId || s.videoUrl || s.carouselCards.length >= 2);
}

/** Build the POST /campaigns/:id/publish body from the wizard state. */
export function buildPublishPayload(state: WizardState): PublishCampaignPayload {
  const targeting: MetaTargetingSpec = {
    age_min: state.ageMin,
    age_max: state.ageMax,
    ...(state.genders.length > 0 ? { genders: state.genders } : {}),
    ...(state.countries.length > 0 || state.cities.length > 0 || state.excludedCities.length > 0
      ? {
          geo_locations: {
            ...(state.countries.length > 0 ? { countries: state.countries } : {}),
            ...(state.cities.length > 0
              ? { cities: state.cities.map((c) => ({ key: c.key, radius: 25, distance_unit: "mile" as const })) }
              : {}),
          },
        }
      : {}),
    ...(state.excludedCities.length > 0
      ? { excluded_geo_locations: { cities: state.excludedCities.map((c) => ({ key: c.key, radius: 25, distance_unit: "mile" as const })) } }
      : {}),
    ...(state.interests.length > 0 ? { interests: state.interests.map((i) => ({ id: i.id, name: i.name })) } : {}),
    ...(state.customAudiences.length > 0 ? { custom_audiences: state.customAudiences.map((a) => ({ id: a.id })) } : {}),
    ...(state.excludedCustomAudiences.length > 0 ? { excluded_custom_audiences: state.excludedCustomAudiences.map((a) => ({ id: a.id })) } : {}),
    ...(state.savedAudiences.length > 0 ? { saved_audiences: state.savedAudiences.map((a) => ({ id: a.id })) } : {}),
    // Placement preset → publisher_platforms + positions; a no-op for "all".
    ...placementToTargeting(state.placement),
  };

  // Asset priority: carousel cards > Meta handle (imageHash / videoId) > raw URL > library reference.
  const assetFields: Partial<PublishCampaignPayload["creative"]> = (() => {
    if (state.creativeType === "CAROUSEL" && state.carouselCards.length >= 2) {
      return {
        cards: state.carouselCards.map((c) => ({
          ...(c.imageHash ? { imageHash: c.imageHash } : {}),
          ...(c.imageUrl ? { imageUrl: c.imageUrl } : {}),
          ...(c.headline.trim() ? { headline: c.headline.trim() } : {}),
          ...(c.description.trim() ? { description: c.description.trim() } : {}),
          ...(c.link.trim() ? { link: c.link.trim() } : {}),
        })),
      };
    }
    if (state.videoId) return { videoId: state.videoId, ...(state.thumbnailUrl ? { thumbnailUrl: state.thumbnailUrl } : {}) };
    // The URL rides along: Meta keeps images per ad account, and the server
    // re-uploads from it if the hash isn't in the account being published to.
    if (state.imageHash) return { imageHash: state.imageHash, ...(state.imageUrl ? { imageUrl: state.imageUrl } : {}) };
    if (state.videoUrl) return { videoUrl: state.videoUrl };
    if (state.imageUrl) return { imageUrl: state.imageUrl };
    if (state.libraryCreativeId) return { libraryCreativeId: state.libraryCreativeId };
    return {};
  })();

  const destination = state.destination ?? "WEBSITE";
  return {
    pageId: state.pageId,
    targeting,
    destination,
    creative: {
      message: state.message,
      headline: destination === "ON_POST" ? undefined : state.headline || undefined,
      description: destination === "ON_POST" ? undefined : state.description || undefined,
      linkUrl: destination === "WEBSITE" ? state.linkUrl : "",
      callToAction: state.callToAction,
      ...(destination === "CALL" ? { phone: normalizePhone(state.phone) ?? (state.phone ?? "").trim() } : {}),
      ...assetFields,
    },
  };
}
