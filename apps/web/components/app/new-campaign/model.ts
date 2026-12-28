import type { LucideIcon } from "lucide-react";
import { Eye, Heart, MousePointerClick, ShoppingBag, UserPlus } from "lucide-react";
import type { AnalyticsOverview, MetaTargetingSpec, Platform, TikTokIdentity, TikTokPost, TikTokPublishPayload, TikTokVideo } from "@/lib/api";
import { initialState, isCreativeReady, validateAudience, type WizardState } from "@/components/app/new-campaign/metaSteps";
import { autoPauseCheck, emptyAutoPause, type AutoPauseForm } from "@/components/app/campaign/AutoPauseFields";

/** What the campaign is for. `value` is the string stored on the Campaign row (unchanged from the old create flow). */
export type GoalId = "traffic" | "leads" | "conversions" | "awareness" | "video";

export const GOALS: { id: GoalId; value: string; name: string; desc: string; icon: LucideIcon; explainer: string; needsPixel?: boolean }[] = [
  {
    id: "traffic",
    value: "Traffic",
    name: "Website visits",
    desc: "Send people to your site",
    icon: MousePointerClick,
    explainer: "Shown to people most likely to click through. Works without any tracking set up — the safest place to start.",
  },
  {
    id: "leads",
    value: "Lead Generation",
    name: "Leads",
    desc: "Collect enquiries and contact details",
    icon: UserPlus,
    explainer: "Looks for people likely to fill in your form, not just click. Needs the Meta Pixel on your site (the TikTok pixel for TikTok).",
    needsPixel: true,
  },
  {
    id: "conversions",
    value: "Conversions",
    name: "Sales",
    desc: "Drive purchases and sign-ups",
    icon: ShoppingBag,
    explainer: "Finds people likely to buy, learning from past purchasers. The Meta Pixel (the TikTok pixel for TikTok) must be installed and recording purchases.",
    needsPixel: true,
  },
  {
    id: "awareness",
    value: "Awareness",
    name: "Awareness",
    desc: "Reach as many people as possible",
    icon: Eye,
    explainer: "The most people for your money. Judge it on reach, not sales — for launches and brand-building.",
  },
  {
    id: "video",
    value: "Video Views",
    name: "Video views",
    desc: "Video plays, likes, comments and shares",
    icon: Heart,
    explainer: "Optimizes for people who watch and react. Builds social proof and an audience to retarget later.",
  },
];

/** Platforms the wizard can create campaigns for. Meta and TikTok publish from Advertix; the rest are saved as drafts. */
export const WIZARD_PLATFORMS: { id: Platform; name: string; sub: string }[] = [
  { id: "META", name: "Meta", sub: "Facebook + Instagram" },
  { id: "GOOGLE", name: "Google Ads", sub: "Search · YouTube · Display" },
  { id: "TIKTOK", name: "TikTok", sub: "For You feed · video ads" },
  { id: "LINKEDIN", name: "LinkedIn", sub: "Sponsored content" },
];

export type LaunchMode = "paused" | "start" | "draft";

/** TikTok's part of the draft (phase 3): who sees it, and the ad: an uploaded video or a TikTok post (Spark Ad). */
export type TikTokDraft = {
  /** ISO country codes. */
  countries: string[];
  /** AGE_18_24 … AGE_55_100; empty = everyone 18+. */
  ages: string[];
  gender: "ALL" | "FEMALE" | "MALE";
  /** "video": a video uploaded here, shown with a name and logo (no TikTok profile needed). "post": a Spark Ad. */
  adKind: "video" | "post";
  post: TikTokPost | null;
  video: TikTokVideo | null;
  identity: TikTokIdentity | null;
  /** The uploaded video's text (a post shows its own caption). */
  adText: string;
  callToAction: string;
  landingUrl: string;
  /** The saved audience these countries, ages and gender came from (cleared when they're changed by hand). */
  libraryAudienceId?: string | null;
  /** Sales and Leads: the TikTok pixel on the website, and the event the campaign aims for. */
  pixelId?: string;
  optimizationEvent?: string;
};

export const emptyTikTok = (): TikTokDraft => ({
  countries: [],
  ages: [],
  gender: "ALL",
  adKind: "video",
  post: null,
  video: null,
  identity: null,
  adText: "",
  callToAction: "LEARN_MORE",
  landingUrl: "",
  libraryAudienceId: null,
  pixelId: "",
  optimizationEvent: "",
});

/**
 * A TikTok draft's saved choices (its targeting: countries, ages, gender, and
 * the ad under `publishDraft`, kept when a publish fails) as wizard state.
 */
export function tiktokDraftFromCampaign(targeting: unknown): TikTokDraft {
  const t = (targeting && typeof targeting === "object" && !Array.isArray(targeting) ? targeting : {}) as Record<string, unknown>;
  const base = emptyTikTok();
  if (!Array.isArray(t.countries)) return base;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const o = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const d = o(t.publishDraft) ?? {};
  const video = o(d.video);
  const identity = o(d.identity);
  const post = o(d.post);
  return {
    ...base,
    countries: t.countries.filter((c): c is string => typeof c === "string"),
    ages: Array.isArray(t.ages) ? t.ages.filter((a): a is string => typeof a === "string") : [],
    gender: t.gender === "FEMALE" || t.gender === "MALE" ? t.gender : "ALL",
    adKind: d.kind === "post" ? "post" : "video",
    video: video && s(video.videoId) ? { videoId: s(video.videoId), coverImageId: s(video.coverImageId), coverUrl: s(video.coverUrl) || null, width: null, height: null, duration: null, name: s(video.name) || null } : null,
    identity: identity && s(identity.identityId) ? { identityId: s(identity.identityId), displayName: s(identity.displayName), avatarUrl: s(identity.avatarUrl) || null } : null,
    post:
      post && s(post.itemId)
        ? { itemId: s(post.itemId), identityId: s(post.identityId) || null, identityType: s(post.identityType), accountName: s(post.accountName) || null, text: s(post.text) || null, itemType: "VIDEO", posterUrl: s(post.posterUrl) || null, authStatus: null, authEnd: null, usable: true }
        : null,
    adText: s(d.adText),
    callToAction: s(d.callToAction) || base.callToAction,
    landingUrl: s(d.landingUrl),
    pixelId: s(d.pixelId),
    optimizationEvent: s(d.optimizationEvent),
  };
}

/** TikTok's longest ad text. */
export const TIKTOK_AD_TEXT_MAX = 100;

/**
 * The Meta audience's countries, ages and gender in TikTok's terms. Meta's
 * exact ages become every TikTok age group they touch (18–30 → 18–24 and
 * 25–34); all of them means everyone 18+. Meta's 65 means "65 and over".
 */
export function tiktokAudienceFromMeta(m: { countries: string[]; ageMin: number; ageMax: number; genders: number[] }): Pick<TikTokDraft, "countries" | "ages" | "gender"> {
  const max = m.ageMax >= 65 ? 100 : m.ageMax;
  const ages = TIKTOK_AGES.filter((a) => {
    const [lo, hi] = a.id.replace("AGE_", "").split("_").map(Number);
    return lo <= max && hi >= m.ageMin;
  }).map((a) => a.id);
  return {
    countries: [...m.countries],
    ages: ages.length === TIKTOK_AGES.length ? [] : ages,
    gender: m.genders.length === 1 ? (m.genders[0] === 1 ? "MALE" : "FEMALE") : "ALL",
  };
}

/** TikTok's countries, age groups and gender as a saved audience's targeting (ages become the range they cover; 65 = 65+). */
export function metaSpecFromTikTok(t: Pick<TikTokDraft, "countries" | "ages" | "gender">): MetaTargetingSpec {
  const bounds = t.ages.map((id) => id.replace("AGE_", "").split("_").map(Number));
  const lo = bounds.length ? Math.min(...bounds.map((b) => b[0])) : 18;
  const hi = bounds.length ? Math.min(65, Math.max(...bounds.map((b) => b[1]))) : 65;
  return {
    age_min: lo,
    age_max: hi,
    ...(t.gender === "ALL" ? {} : { genders: [t.gender === "MALE" ? 1 : 2] }),
    geo_locations: { countries: [...t.countries] },
  };
}

export const TIKTOK_AGES: { id: string; label: string }[] = [
  { id: "AGE_18_24", label: "18–24" },
  { id: "AGE_25_34", label: "25–34" },
  { id: "AGE_35_44", label: "35–44" },
  { id: "AGE_45_54", label: "45–54" },
  { id: "AGE_55_100", label: "55+" },
];

export const TIKTOK_CTAS: { id: string; label: string }[] = [
  { id: "LEARN_MORE", label: "Learn more" },
  { id: "SHOP_NOW", label: "Shop now" },
  { id: "ORDER_NOW", label: "Order now" },
  { id: "SIGN_UP", label: "Sign up" },
  { id: "BOOK_NOW", label: "Book now" },
  { id: "CONTACT_US", label: "Contact us" },
  { id: "APPLY_NOW", label: "Apply now" },
  { id: "GET_QUOTE", label: "Get quote" },
  { id: "SUBSCRIBE", label: "Subscribe" },
  { id: "DOWNLOAD", label: "Download" },
  { id: "WATCH_NOW", label: "Watch now" },
  { id: "VISIT_STORE", label: "Visit store" },
];

/** Goals TikTok campaigns publish with from Advertix. Sales and Leads go to TikTok as Smart+ campaigns. */
export const TIKTOK_GOALS: GoalId[] = ["traffic", "conversions", "leads", "awareness", "video"];

/** Sales and Leads on TikTok learn from the TikTok pixel on the website. */
export const tiktokNeedsPixel = (goal: GoalId | null) => goal === "conversions" || goal === "leads";

/** The website events a Sales or Leads campaign can aim for (TikTok's optimization events), the usual one first. */
export const TIKTOK_PIXEL_EVENTS: Record<"conversions" | "leads", { id: string; label: string }[]> = {
  conversions: [
    { id: "SHOPPING", label: "Complete payment" },
    { id: "ON_WEB_ORDER", label: "Place an order" },
    { id: "INITIATE_ORDER", label: "Initiate checkout" },
    { id: "ADD_BILLING", label: "Add payment info" },
    { id: "ON_WEB_CART", label: "Add to cart" },
    { id: "ON_WEB_REGISTER", label: "Complete registration" },
    { id: "ON_WEB_SUBSCRIBE", label: "Subscribe" },
  ],
  leads: [
    { id: "FORM", label: "Submit form" },
    { id: "ON_WEB_REGISTER", label: "Complete registration" },
    { id: "CONSULT", label: "Contact" },
    { id: "ON_WEB_SUBSCRIBE", label: "Subscribe" },
    { id: "BUTTON", label: "Click button" },
  ],
};

/** The event a Sales or Leads campaign aims for: the one picked, else the usual one. */
export function tiktokEvent(goal: GoalId | null, picked: string | undefined): string | null {
  if (goal !== "conversions" && goal !== "leads") return null;
  const list = TIKTOK_PIXEL_EVENTS[goal];
  return list.find((e) => e.id === picked)?.id ?? list[0].id;
}
/** TikTok's smallest daily budget (an ad group's), for US dollar accounts. */
export const TIKTOK_MIN_DAILY_USD = 20;

/** A full web address TikTok will take. */
export function isWebUrl(v: string): boolean {
  try {
    const u = new URL(v.trim());
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.includes(".") && !u.hostname.endsWith(".");
  } catch {
    return false;
  }
}

export type Draft = {
  goal: GoalId | null;
  name: string;
  /** User typed a name (stop auto-naming). */
  nameTouched: boolean;
  platforms: Platform[];
  /** Ad account per platform. */
  accountIds: Partial<Record<Platform, string>>;
  budgetType: "DAILY" | "LIFETIME";
  /** Raw text so the field can be emptied (a number state snaps back to 0). */
  budgetInput: string;
  /** With several platforms, each campaign's own budget (raw text, its account's currency); a missing one is `budgetInput`. */
  budgetInputs?: Partial<Record<Platform, string>>;
  startDate: string;
  endDate: string;
  runContinuously: boolean;
  /** The budget's ad account time zone (kept in step by the page): Meta counts a total budget's minimum by the hour there. */
  budgetTz?: string | null;
  /** Auto-pause (C6), Meta only: spend cap, blackout dates, tracking stops. */
  autoPause: AutoPauseForm;
  /** Smart hours (C7): Advertix watches its hours and suggests changes (Meta one-click needs a total budget). */
  smartHours: boolean;
  launch: LaunchMode;
  meta: WizardState;
  tiktok: TikTokDraft;
  /** Campaign rows already created by a launch attempt that failed at publish — reused on retry (no duplicates). */
  createdIds: Partial<Record<Platform, string>>;
  /** Platforms a failed multi-platform launch already published to: a retry doesn't publish them again. */
  publishedOn?: Partial<Record<Platform, boolean>>;
};

/** Today in the viewer's own calendar (toISOString would give the UTC date, a day off near midnight). */
export const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function emptyDraft(): Draft {
  return {
    goal: null,
    name: "",
    nameTouched: false,
    platforms: [],
    accountIds: {},
    budgetType: "DAILY",
    budgetInput: "",
    startDate: todayStr(),
    endDate: "",
    runContinuously: true,
    autoPause: emptyAutoPause(),
    smartHours: false,
    launch: "paused",
    meta: initialState(),
    tiktok: emptyTikTok(),
    createdIds: {},
  };
}

export const budgetOf = (d: Draft) => {
  const n = Number(d.budgetInput);
  return d.budgetInput.trim() !== "" && Number.isFinite(n) ? n : 0;
};

/** More than one platform: one campaign on each, each with its own budget. */
export const multiPlatform = (d: Pick<Draft, "platforms">) => d.platforms.length > 1;

/** The platform the single budget field belongs to: Meta's if picked, else the first. */
export const mainPlatform = (d: Pick<Draft, "platforms">): Platform | undefined => (d.platforms.includes("META") ? "META" : d.platforms[0]);

/** The raw budget text for one platform's campaign. */
export const budgetInputFor = (d: Draft, p: Platform) => (multiPlatform(d) ? d.budgetInputs?.[p] ?? d.budgetInput : d.budgetInput);

/** One platform's budget: its own when there are several, else the one budget. */
export const budgetFor = (d: Draft, p: Platform) => {
  const raw = budgetInputFor(d, p);
  const n = Number(raw);
  return raw.trim() !== "" && Number.isFinite(n) ? n : 0;
};

/** Each platform's smallest daily budget (its ad account's; TikTok's in dollars), or one number for all. */
export type Floors = number | null | Partial<Record<Platform, number | null>>;
const floorOf = (f: Floors, p: Platform | undefined) => (f === null || typeof f === "number" ? f : p ? f[p] ?? null : null);

/** Minutes the zone is ahead of UTC at instant t. */
function offsetMinutes(t: number, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(t))
      .map((x) => [x.type, x.value])
  );
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000) / 60_000);
}
/** Midnight starting a calendar day in a time zone (UTC when unknown), as in the API's lib/schedule-time. */
function midnight(day: string, tz: string | null | undefined) {
  const [y, m, dd] = day.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, dd);
  if (!tz) return wall;
  try {
    let t = wall - offsetMinutes(wall, tz) * 60_000;
    t = wall - offsetMinutes(t, tz) * 60_000;
    return t;
  } catch {
    return wall;
  }
}
/** Hours from 00:00 on the first day to the end of the last, in the zone (a clock change makes a day 23 or 25). */
export function scheduleHours(start: string, end: string, tz: string | null | undefined) {
  const next = new Date(`${end}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return Math.round((midnight(next.toISOString().slice(0, 10), tz) - midnight(start, tz)) / 3_600_000);
}

/**
 * Everything Meta would reject about budget and schedule (moved from the old
 * create modal): the account's daily floor; a lifetime budget covering it for
 * every hour it runs (Meta counts by the hour, in the account's time zone, so
 * a day with a clock change counts 23 or 25 hours, and the total has to be
 * more than that, not equal); start not in the past; end on or after start;
 * a lifetime budget needs an end date.
 */
export function scheduleCheck(d: Draft, floors: Floors, sym = "", platform?: Platform) {
  const p = platform ?? mainPlatform(d);
  const amount = p ? budgetFor(d, p) : budgetOf(d);
  const minDailyBudget = floorOf(floors, p);
  // A letter code (PKR) needs a space before the amount; a sign ($) doesn't.
  const cur = /[A-Za-z]$/.test(sym) ? `${sym} ` : sym;
  const dailyFloor = Math.max(1, minDailyBudget && minDailyBudget > 0 ? minDailyBudget : 1);
  const dated = !d.runContinuously && !!d.endDate && !!d.startDate && d.endDate >= d.startDate;
  const days = dated ? Math.max(1, Math.round((new Date(d.endDate).getTime() - new Date(d.startDate).getTime()) / 86_400_000) + 1) : null;
  const hours = dated ? scheduleHours(d.startDate, d.endDate, d.budgetTz) : null;
  const floor = d.budgetType === "DAILY" ? dailyFloor : Math.ceil((dailyFloor * (hours ?? 24)) / 24 * 100 + 1) / 100;
  const clockChange = !!days && !!hours && hours !== days * 24;
  let budget: string | null = null;
  if (!(amount > 0)) budget = "Enter a budget above zero.";
  else if (amount < floor)
    budget =
      d.budgetType === "DAILY"
        ? `The minimum for this account is ${cur}${dailyFloor.toLocaleString()} per day.`
        : `A ${days ?? 1}-day campaign needs at least ${cur}${floor.toLocaleString()} in total (${cur}${dailyFloor.toLocaleString()} a day${clockChange ? `, counted by the hour: it runs ${hours} hours because the clocks change` : ""}).`;
  let start: string | null = null;
  if (!d.startDate) start = "Pick a start date.";
  else if (d.startDate < todayStr()) start = "The start date can't be in the past.";
  let end: string | null = null;
  if (!d.runContinuously) {
    if (!d.endDate) end = "Pick an end date, or choose “Run continuously”.";
    else if (d.endDate < d.startDate) end = "The end date can't be before the start date.";
  }
  if (d.budgetType === "LIFETIME" && d.runContinuously) end = "A total budget needs an end date so the platform can spread it.";
  return { amount, budget, start, end, days, hours, clockChange, floor, dailyFloor, ok: !budget && !start && !end };
}

/** The budget and dates checked for every platform's campaign (one check when there's one platform). */
export function budgetChecks(d: Draft, floors: Floors, sym: (p: Platform) => string = () => "") {
  if (!multiPlatform(d)) return [{ platform: mainPlatform(d), ...scheduleCheck(d, floors, mainPlatform(d) ? sym(mainPlatform(d)!) : "") }];
  return d.platforms.map((p) => ({ platform: p as Platform | undefined, ...scheduleCheck(d, floors, sym(p), p) }));
}

export const hasMeta = (d: Draft) => d.platforms.includes("META");
export const hasTikTok = (d: Pick<Draft, "platforms">) => d.platforms.includes("TIKTOK");
/** TikTok is picked and the goal is one it publishes with (else it's saved as a draft). */
export const tiktokPublishes = (d: Pick<Draft, "platforms" | "goal">) => hasTikTok(d) && !!d.goal && TIKTOK_GOALS.includes(d.goal);

/** POST /campaigns/:id/publish body for TikTok. */
export function buildTikTokPayload(d: Draft): TikTokPublishPayload {
  const t = d.tiktok;
  const url = t.landingUrl.trim();
  const ad: Pick<TikTokPublishPayload, "kind" | "post" | "video" | "identity" | "adText"> =
    t.adKind === "video"
      ? {
          kind: "video",
          video: { videoId: t.video!.videoId, coverImageId: t.video!.coverImageId, coverUrl: t.video!.coverUrl, name: t.video!.name },
          identity: { identityId: t.identity!.identityId, displayName: t.identity!.displayName, avatarUrl: t.identity!.avatarUrl },
          adText: t.adText.trim(),
        }
      : {
          kind: "post",
          post: { itemId: t.post!.itemId, identityId: t.post!.identityId ?? "", identityType: t.post!.identityType, text: t.post!.text, posterUrl: t.post!.posterUrl, accountName: t.post!.accountName },
        };
  const event = tiktokEvent(d.goal, t.optimizationEvent);
  return {
    countries: t.countries,
    ages: t.ages,
    gender: t.gender,
    ...ad,
    ...(url ? { landingUrl: url, callToAction: t.callToAction } : {}),
    ...(event ? { pixelId: t.pixelId ?? "", optimizationEvent: event } : {}),
  };
}

/**
 * The TikTok choices to keep on the draft row (its targeting), so a draft
 * saved here, or a publish that fails, can be picked up again anywhere.
 * Same shape as the publish body; partial is fine.
 */
export function tiktokSavedTargeting(d: Draft): Record<string, unknown> | null {
  const t = d.tiktok;
  if (!t.countries.length) return null;
  return {
    countries: t.countries,
    ages: t.ages,
    gender: t.gender,
    kind: t.adKind,
    ...(t.video ? { video: { videoId: t.video.videoId, coverImageId: t.video.coverImageId, coverUrl: t.video.coverUrl, name: t.video.name } } : {}),
    ...(t.identity ? { identity: { identityId: t.identity.identityId, displayName: t.identity.displayName, avatarUrl: t.identity.avatarUrl } } : {}),
    ...(t.post ? { post: { itemId: t.post.itemId, identityId: t.post.identityId ?? "", identityType: t.post.identityType, text: t.post.text, posterUrl: t.post.posterUrl, accountName: t.post.accountName } } : {}),
    adText: t.adText,
    landingUrl: t.landingUrl,
    callToAction: t.callToAction,
    pixelId: t.pixelId ?? "",
    optimizationEvent: t.optimizationEvent ?? "",
  };
}

/** What TikTok still needs, per step (null = done). */
export function tiktokCheck(d: Draft): { audience: string | null; ads: string | null } {
  if (!tiktokPublishes(d)) return { audience: null, ads: null };
  const t = d.tiktok;
  const audience = t.countries.length ? null : "Pick at least one country for TikTok";
  const text = t.adText.trim();
  const pixel = tiktokNeedsPixel(d.goal) && !t.pixelId ? "Pick the TikTok pixel on your website" : null;
  const ads =
    pixel ??
    (t.adKind === "video"
      ? !t.video
        ? "Upload the video for the TikTok ad"
        : !t.identity
          ? "Add the name and logo the TikTok ad shows"
          : !text
            ? "Write the TikTok ad's text"
            : text.length > TIKTOK_AD_TEXT_MAX
              ? `Keep the TikTok ad's text to ${TIKTOK_AD_TEXT_MAX} characters`
              : !t.landingUrl.trim()
                ? "Add the website people go to from the TikTok ad"
                : !isWebUrl(t.landingUrl)
                  ? "The TikTok ad's website needs a full address starting with https://"
                  : null
      : !t.post
        ? "Pick the TikTok post this ad runs"
        : !t.post.usable
          ? "That TikTok post can't run as an ad. Pick another"
          : (d.goal === "traffic" || tiktokNeedsPixel(d.goal)) && !t.landingUrl.trim()
            ? "Add the website people go to from the TikTok ad"
            : t.landingUrl.trim() && !isWebUrl(t.landingUrl)
              ? "The TikTok ad's website needs a full address starting with https://"
              : null);
  return { audience, ads };
}

/** Which steps are complete (1-based). */
export function stepValid(d: Draft, step: number, minDailyBudget: Floors): boolean {
  switch (step) {
    case 1:
      return d.goal !== null;
    case 2:
      return d.platforms.length > 0 && d.platforms.every((p) => !!d.accountIds[p]) && budgetChecks(d, minDailyBudget).every((x) => x.ok) && (!hasMeta(d) || autoPauseCheck(d.autoPause).ok);
    case 3:
      return (!hasMeta(d) || validateAudience(d.meta).ok) && !tiktokCheck(d).audience;
    case 4:
      return (!hasMeta(d) || (d.meta.pageId !== "" && isCreativeReady(d.meta))) && !tiktokCheck(d).ads;
    default:
      // Review & launch: the name is filled in automatically once a platform is picked.
      return d.name.trim().length > 0;
  }
}

/** Setup strength (0–100) and what's still missing, from the real fields. */
export function strength(d: Draft, minDailyBudget: Floors): { score: number; missing: string[] } {
  const m = d.meta;
  const meta = hasMeta(d);
  // Until a platform is picked, the Meta-only checks aren't "done" either.
  const none = d.platforms.length === 0;
  const ok = (v: boolean) => !none && (!meta || v);
  const tk = tiktokCheck(d);
  const checks: [boolean, number, string][] = [
    [d.goal !== null, 15, "Pick a goal"],
    [d.platforms.length > 0, 10, "Choose where it runs"],
    [budgetChecks(d, minDailyBudget).every((x) => x.ok), 15, "Set a valid budget and dates"],
    [ok(validateAudience(m).ok) && !tk.audience, 15, !meta && tk.audience ? tk.audience : "Add a location or audience"],
    [ok(m.interests.length > 0 || m.customAudiences.length > 0 || m.savedAudiences.length > 0), 5, "Add interests or an audience (optional)"],
    [ok(m.pageId !== ""), 10, "Pick the Facebook Page"],
    [
      ok(isCreativeReady(m)) && !tk.ads,
      20,
      !meta && tk.ads ? tk.ads : (m.destination ?? "WEBSITE") === "WEBSITE" ? "Add the ad: media, text and link" : m.destination === "CALL" ? "Add the ad: media, text and phone number" : "Add the ad: media and text",
    ],
    [ok(m.headline.trim().length > 0 && m.headline.length <= 40), 5, "Write a headline under 40 characters"],
    [ok(m.description.trim().length > 0), 5, "Add a description (optional)"],
  ];
  const score = checks.reduce((n, [ok, w]) => n + (ok ? w : 0), 0);
  return { score: Math.min(100, score), missing: checks.filter(([ok]) => !ok).map(([, , label]) => label) };
}

/**
 * Forecast from the workspace's (or client's) last 30 days: CPM, CTR and
 * conversion rate applied to the daily budget. Without history there's no
 * honest estimate, so it says so instead of inventing one.
 */
export function forecast(d: Draft, minDailyBudget: Floors, history: AnalyticsOverview | null, currencies: Partial<Record<Platform, string | null>> = {}) {
  const s = scheduleCheck(d, minDailyBudget);
  const days = d.runContinuously ? 30 : s.days ?? 30;
  const perDay = (amount: number) => (d.budgetType === "LIFETIME" && s.days ? amount / s.days : amount);
  // Several platforms: each campaign spends its own budget, so the total adds them up (when they're in one currency).
  const parts = multiPlatform(d) ? d.platforms.map((p) => ({ platform: p, daily: perDay(budgetFor(d, p)), total: perDay(budgetFor(d, p)) * days, currency: currencies[p] ?? null })) : [];
  const mixed = new Set(parts.map((x) => (x.currency ?? "").toUpperCase())).size > 1;
  const daily = parts.length ? (mixed ? 0 : parts.reduce((n, x) => n + x.daily, 0)) : perDay(s.amount);
  const h = history;
  const based = !mixed && !!h && h.impressions > 1000 && h.spend > 0;
  if (!based || !(daily > 0)) return { based: false as const, daily, days, total: daily * days, parts, mixed };
  const cpm = (h.spend / h.impressions) * 1000;
  const ctr = h.clicks / h.impressions;
  const cvr = h.clicks > 0 ? h.conversions / h.clicks : 0;
  const impressions = (daily / cpm) * 1000;
  return {
    based: true as const,
    daily,
    days,
    total: daily * days,
    parts,
    mixed,
    cpm,
    ctr,
    // Unique people per day, assuming an average frequency of ~1.6.
    reachPerDay: impressions / 1.6,
    clicksPerDay: impressions * ctr,
    conversionsPerDay: impressions * ctr * cvr,
    roas: h.spend > 0 && h.revenue > 0 ? h.revenue / h.spend : null,
  };
}

export const AUTOSAVE_KEY = "advertix.newCampaign.draft";
