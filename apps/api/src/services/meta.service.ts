/**
 * Meta Graph / Marketing API wrapper (v26.0, plan C16).
 *
 * OAuth 2.0 flow, ad-account + campaign + insights fetching, campaign
 * creation, and AES-256-CBC encryption of stored access tokens.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { encryptToken, decryptToken } from "../lib/crypto";
import { createOAuthState } from "../lib/oauth-state";

/**
 * appsecret_proof (security, 2026-11-09): every Graph call carries
 * HMAC-SHA256(access_token, app secret). With "Require App Secret" switched on
 * in the Meta app's Advanced settings, a token copied out of Advertix is
 * useless on its own: Meta refuses calls without the matching proof, and only
 * our server has the secret.
 */
export function withAppSecretProof(url: string, init?: RequestInit): string {
  const secret = process.env.META_APP_SECRET;
  if (!secret || /[?&]appsecret_proof=/.test(url)) return url;
  let token: string | null = null;
  try {
    token = new URL(url).searchParams.get("access_token");
  } catch {
    return url;
  }
  const body = init?.body;
  if (!token && body instanceof URLSearchParams) token = body.get("access_token");
  if (!token && typeof FormData !== "undefined" && body instanceof FormData) {
    const v = body.get("access_token");
    token = typeof v === "string" ? v : null;
  }
  if (!token) return url; // OAuth code / token exchange: no user token yet
  const proof = createHmac("sha256", secret).update(token).digest("hex");
  if (new URL(url).searchParams.has("access_token")) return `${url}${url.includes("?") ? "&" : "?"}appsecret_proof=${proof}`;
  if (body instanceof URLSearchParams) body.set("appsecret_proof", proof);
  else if (body instanceof FormData) body.set("appsecret_proof", proof);
  return url;
}

/**
 * Verify and decode a Meta `signed_request` (deauthorize and data-deletion
 * callbacks): "<base64url HMAC-SHA256 of the payload part>.<base64url JSON>",
 * signed with the app secret. Null when the secret isn't set, the signature
 * doesn't match, or it isn't HMAC-SHA256.
 */
export function parseSignedRequest(signedRequest: unknown, secret = process.env.META_APP_SECRET): { user_id?: string; issued_at?: number; algorithm?: string } | null {
  if (!secret || typeof signedRequest !== "string") return null;
  const [sigPart, payloadPart, extra] = signedRequest.split(".");
  if (!sigPart || !payloadPart || extra !== undefined) return null;
  const expected = createHmac("sha256", secret).update(payloadPart).digest();
  const given = Buffer.from(sigPart, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as { user_id?: unknown; issued_at?: unknown; algorithm?: unknown };
    if (typeof payload.algorithm !== "string" || payload.algorithm.toUpperCase() !== "HMAC-SHA256") return null;
    return {
      algorithm: payload.algorithm,
      user_id: payload.user_id === undefined || payload.user_id === null ? undefined : String(payload.user_id),
      issued_at: typeof payload.issued_at === "number" ? payload.issued_at : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * One version for every call (C16, 2026-11-09: v19.0 → v26.0). Meta keeps a
 * Marketing API version for about a year, then silently runs old calls on the
 * oldest supported one, so check the changelog and move up yearly. Override
 * with META_API_VERSION (e.g. "v27.0") to try a newer one without a deploy.
 * Before moving past v26: v27 rejects `country` in a lookalike_spec, turns on
 * "other mobile devices" and Product showcase by default.
 */
export const META_API_VERSION = /^v\d+\.\d+$/.test(process.env.META_API_VERSION ?? "") ? process.env.META_API_VERSION! : "v26.0";
const GRAPH_BASE = `https://graph.facebook.com/${META_API_VERSION}`;
/** A/B tests (Experiments, C9): same version unless META_STUDIES_API_VERSION pins another. */
const STUDIES_BASE = `https://graph.facebook.com/${process.env.META_STUDIES_API_VERSION || META_API_VERSION}`;
const FB_DIALOG = `https://www.facebook.com/${META_API_VERSION}/dialog/oauth`;

/**
 * Placements Meta no longer accepts: Instagram Explore errors from v26.0, and
 * Messenger Stories is silently dropped on every version since Oct 2026.
 * Stripped from any targeting before it's sent (wizard, drafts, duplicates of
 * ad sets synced from Ads Manager).
 */
const RETIRED_POSITIONS: Record<string, string[]> = {
  instagram_positions: ["explore", "explore_home"],
  messenger_positions: ["story"],
};
const POSITION_PLATFORM: Record<string, string> = {
  facebook_positions: "facebook",
  instagram_positions: "instagram",
  messenger_positions: "messenger",
  audience_network_positions: "audience_network",
};

/** Remove retired placements; a platform left with no positions is dropped; none left → automatic placements. */
export function withoutRetiredPlacements<T extends object>(targeting: T): T {
  const t = { ...(targeting as Record<string, unknown>) };
  let platforms = Array.isArray(t.publisher_platforms) ? [...(t.publisher_platforms as string[])] : null;
  for (const [key, retired] of Object.entries(RETIRED_POSITIONS)) {
    const list = t[key];
    if (!Array.isArray(list)) continue;
    const kept = (list as string[]).filter((p) => !retired.includes(p));
    if (kept.length === list.length) continue;
    if (kept.length) t[key] = kept;
    else {
      delete t[key];
      if (platforms) platforms = platforms.filter((p) => p !== POSITION_PLATFORM[key]);
    }
  }
  if (platforms) {
    if (platforms.length) t.publisher_platforms = platforms;
    else {
      // Nothing explicit left: let Meta place it everywhere eligible.
      delete t.publisher_platforms;
      for (const key of Object.keys(POSITION_PLATFORM)) delete t[key];
    }
  }
  return t as T;
}

/** Matches the multer cap on the device-upload route so both paths agree. */
const MAX_REMOTE_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Is this IP in a range we must never fetch from a user-supplied URL?
 * Covers loopback, RFC1918 private space, link-local (incl. cloud metadata at
 * 169.254.169.254), carrier-grade NAT, and the IPv6 equivalents.
 */
function isPrivateAddress(ip: string): boolean {
  if (ip === "::1" || ip === "0.0.0.0" || ip.startsWith("fe80:")) return true;
  // fc00::/7 — IPv6 unique-local
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const parts = v4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Identify an image from its magic bytes. Needed because image hosts routinely
 * serve the wrong content-type — Google's `encrypted-tbn0.gstatic.com`
 * thumbnail proxy is a common offender — and Meta rejects a mislabelled upload.
 */
function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) return "image/gif";
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  return null;
}

// `pages_show_list` lets us list the user's Pages via /me/accounts (the
//   getPages endpoint). Without it, /me/accounts returns empty even for
//   users who do admin Pages.
// `ads_management` is already enough to actually USE the Page as the
//   sender when publishing (Meta's ad creation accepts any page_id the
//   user has permission on, gated by ads_management — NOT by a separate
//   Page-scoped permission).
// `business_management` covers Pages owned by a Business Manager.
// `pages_read_engagement` reads the Page's name, category and picture for the
//   Page picker and ad preview; App Review requires it alongside
//   ads_management.
// `ads_read` is NOT requested: Meta declined it in App Review (2026-11-08) and
//   ads_management already covers reading campaigns and insights. Asking for it
//   only made every non-tester connection look like it was missing a permission.
const SCOPES = [
  "ads_management",
  "business_management",
  "pages_show_list",
  "pages_read_engagement",
];

export interface MetaAdAccount {
  id: string;
  name: string;
  currency: string;
  timezone: string;
  accountStatus: number;
  /** Why the account is disabled (Meta disable_reason), when applicable. */
  disableReason?: number | null;
  /** Minimum daily budget in the account currency (e.g. 1.00 = PKR 1.00).
   *  Meta returns it in minor units; we divide by 100. Null if absent. */
  minDailyBudget: number | null;
}

export interface MetaCampaign {
  id: string;
  name: string;
  /** Toggle state: ACTIVE | PAUSED | DELETED | ARCHIVED */
  status: string;
  /**
   * Delivery state. More accurate than `status` because it accounts for
   * budget exhaustion, end_time passing, ad set issues, etc.
   *
   * Possible values: ACTIVE, PAUSED, DELETED, PENDING_REVIEW, DISAPPROVED,
   * PREAPPROVED, PENDING_BILLING_INFO, CAMPAIGN_PAUSED, ARCHIVED,
   * ADSET_PAUSED, IN_PROCESS, WITH_ISSUES.
   *
   * Note: Meta doesn't return a literal "COMPLETED" — once delivery ends
   * via stop_time or budget cap, `status` stays ACTIVE but the campaign
   * stops serving. Use `stop_time < now` as a secondary signal.
   */
  effective_status?: string;
  objective: string;
  daily_budget?: string;
  lifetime_budget?: string;
  start_time?: string;
  stop_time?: string;
  created_time?: string;
}

export interface MetaInsight {
  campaign_id: string;
  campaign_name: string;
  date_start: string;
  date_stop: string;
  impressions: string;
  clicks: string;
  spend: string;
  actions?: Array<{ action_type: string; value: string }>;
  /** Monetary value per action type — the real purchase revenue lives here
   *  (e.g. action_type "purchase" / "...fb_pixel_purchase"). */
  action_values?: Array<{ action_type: string; value: string }>;
  purchase_roas?: Array<{ action_type: string; value: string }>;
  /** Instagram profile visits from the ad (a number, or Meta's action-style list). */
  instagram_profile_visits?: string | Array<{ action_type?: string; value: string }>;
}

/** One hour of one day (account time zone) for one campaign (smart hours, C7). */
export interface MetaHourlyInsight extends MetaInsight {
  /** "13:00:00 - 13:59:59" */
  hourly_stats_aggregated_by_advertiser_time_zone?: string;
}

/** An A/B test or lift study (Experiments, C9). */
export interface MetaAdStudy {
  id: string;
  name?: string;
  type?: string;
  start_time?: string;
  end_time?: string;
}
/** One version of a study, and the objects it runs on. */
export interface MetaAdStudyCell {
  id: string;
  name?: string;
  treatment_percentage?: number | string;
  campaigns?: { data?: { id: string }[] };
  adsets?: { data?: { id: string }[] };
  ads?: { data?: { id: string }[] };
  adaccounts?: { data?: { id: string; account_id?: string }[] };
}

/** A block of an ad set's delivery schedule: minutes from midnight; days 0 = Sunday. */
export interface MetaScheduleBlock {
  start_minute: number;
  end_minute: number;
  days: number[];
  timezone_type?: "USER" | "ADVERTISER";
}

export interface MetaAdSet {
  id: string;
  name: string;
  status: string;
  effective_status?: string;
  campaign_id: string;
  daily_budget?: string;
  lifetime_budget?: string;
  optimization_goal?: string;
  start_time?: string;
  end_time?: string;
  /** status: LEARNING | SUCCESS | FAIL ("learning limited"). */
  learning_stage_info?: { status?: string };
  targeting?: Record<string, unknown>;
}

export interface MetaAdCreativeInfo {
  id: string;
  title?: string;
  body?: string;
  image_url?: string;
  thumbnail_url?: string;
  call_to_action_type?: string;
  object_type?: string;
  video_id?: string;
  object_story_spec?: {
    page_id?: string;
    link_data?: {
      name?: string;
      message?: string;
      description?: string;
      link?: string;
      picture?: string;
      image_hash?: string;
      call_to_action?: { type?: string };
      /** Carousel cards: Meta returns each image as a hash only (no URL). */
      child_attachments?: Array<{ name?: string; description?: string; picture?: string; image_hash?: string; link?: string }>;
    };
    video_data?: { title?: string; message?: string; link_description?: string; video_id?: string; image_url?: string; call_to_action?: { type?: string; value?: { link?: string } } };
  };
  asset_feed_spec?: {
    titles?: Array<{ text?: string }>;
    bodies?: Array<{ text?: string }>;
    images?: Array<{ url?: string }>;
    videos?: Array<{ thumbnail_url?: string; video_id?: string }>;
    link_urls?: Array<{ website_url?: string }>;
    call_to_action_types?: string[];
  };
}

export interface MetaAd {
  id: string;
  name: string;
  status: string;
  effective_status?: string;
  adset_id: string;
  campaign_id: string;
  creative?: MetaAdCreativeInfo;
}

export interface MetaAdInsight {
  ad_id: string;
  adset_id: string;
  campaign_id: string;
  date_start: string;
  date_stop: string;
  impressions: string;
  reach?: string;
  clicks: string;
  spend: string;
  actions?: Array<{ action_type: string; value: string }>;
  action_values?: Array<{ action_type: string; value: string }>;
  purchase_roas?: Array<{ action_type: string; value: string }>;
  instagram_profile_visits?: string | Array<{ action_type?: string; value: string }>;
}

interface MetaErrorResponse {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    /** Human-readable specifics — for code 100 ("Invalid parameter") these
     *  name the exact field/reason. We were dropping them, which made publish
     *  failures undebuggable. */
    error_user_title?: string;
    error_user_msg?: string;
    fbtrace_id?: string;
  };
}

/* ──────────────────────────────────────── */
/* Phase 1A — Publish-flow types             */
/* ──────────────────────────────────────── */

export type MetaObjective =
  | "OUTCOME_SALES"
  | "OUTCOME_AWARENESS"
  | "OUTCOME_TRAFFIC"
  | "OUTCOME_LEADS"
  | "OUTCOME_ENGAGEMENT"
  | "OUTCOME_APP_PROMOTION";

export type MetaCallToActionType =
  | "LEARN_MORE"
  | "SIGN_UP"
  | "SHOP_NOW"
  | "DOWNLOAD"
  | "GET_QUOTE"
  | "SUBSCRIBE"
  | "CONTACT_US"
  | "APPLY_NOW"
  | "BOOK_TRAVEL"
  | "WATCH_MORE"
  | "ORDER_NOW";

export interface MetaPage {
  id: string;
  name: string;
  category?: string;
  pictureUrl?: string;
  // No Page access token: never fetched, never sent to the browser.
}

export interface MetaPixel {
  id: string;
  name: string;
  /** ISO timestamp of the last event Meta received. Null = never fired, which
   *  means the pixel exists but isn't installed on the site yet. */
  lastFiredTime: string | null;
}

/**
 * What Meta requires on an ad set for a given campaign objective. Each
 * `optimization_goal` has a mandatory `promoted_object` shape — getting it
 * wrong is the single most common publish failure (Meta answers with a bare
 * "Invalid parameter (code 100)").
 *
 *   - "none"  → omit promoted_object entirely
 *   - "page"  → { page_id }
 *   - "pixel" → { pixel_id, custom_event_type }
 */
/**
 * Where an ad sends people (Meta's "conversion location").
 *  - WEBSITE: a link ad (the default, and the only one before Phase 1)
 *  - WHATSAPP: click to WhatsApp — the Page's linked WhatsApp Business number, no link
 *  - PAGE_LIKES: a "Like Page" / Follow ad, people like the Page from the ad
 *  - ON_POST: post engagement (likes, comments, shares), no link
 *  - MESSENGER: click to Messenger, a chat with the Page
 *  - INSTAGRAM_DIRECT: click to Instagram Direct, needs the Page's Instagram account
 *  - CALL: a Call now button that phones the business (Facebook, mobile only)
 *  - INSTAGRAM_PROFILE: Instagram profile visits (Traffic), needs the Page's Instagram account
 */
export type MetaDestination = "WEBSITE" | "WHATSAPP" | "PAGE_LIKES" | "ON_POST" | "MESSENGER" | "INSTAGRAM_DIRECT" | "CALL" | "INSTAGRAM_PROFILE";
export const META_DESTINATIONS: readonly MetaDestination[] = ["WEBSITE", "WHATSAPP", "PAGE_LIKES", "ON_POST", "MESSENGER", "INSTAGRAM_DIRECT", "CALL", "INSTAGRAM_PROFILE"];

/**
 * The destinations Advertix publishes for each objective. Every pair here was
 * accepted by Meta on the test account (Dec 2026).
 */
export function destinationsFor(objective: MetaObjective): MetaDestination[] {
  if (objective === "OUTCOME_ENGAGEMENT") return ["WEBSITE", "WHATSAPP", "MESSENGER", "INSTAGRAM_DIRECT", "CALL", "PAGE_LIKES", "ON_POST"];
  if (objective === "OUTCOME_SALES") return ["WEBSITE", "WHATSAPP", "MESSENGER", "INSTAGRAM_DIRECT"];
  if (objective === "OUTCOME_TRAFFIC") return ["WEBSITE", "MESSENGER", "CALL", "INSTAGRAM_PROFILE"];
  if (objective === "OUTCOME_LEADS") return ["WEBSITE", "CALL"];
  return ["WEBSITE"];
}

/** Destinations whose ads run from the Page's Instagram account. */
export const needsInstagram = (d: MetaDestination) => d === "INSTAGRAM_DIRECT" || d === "INSTAGRAM_PROFILE";

/**
 * A phone number for a Call now button: "+" then the country code and number,
 * 8 to 15 digits (spaces, dashes, dots and brackets are dropped). Null when
 * it isn't one.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").replace(/[\s\-().]/g, "");
  const intl = s.startsWith("00") ? `+${s.slice(2)}` : s;
  return /^\+[1-9]\d{7,14}$/.test(intl) ? intl : null;
}

/** Meta's click-to-WhatsApp link: the number comes from the Page, not from here. */
export const WHATSAPP_SEND_LINK = "https://api.whatsapp.com/send";
/** Meta's link for click-to-Messenger ads (the chat is with the Page). */
export const MESSENGER_LINK = "https://fb.com/messenger_doc/";

/**
 * Placements a destination can run on: a call ad only on Facebook on phones,
 * an Instagram profile ad only on Instagram. Others keep the wizard's choice.
 */
export function placementsFor(destination: MetaDestination, t: MetaTargeting): MetaTargeting {
  if (destination === "CALL") {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { instagram_positions, facebook_positions, ...rest } = t;
    // Meta only runs call ads to people 18 and over.
    return { ...rest, publisher_platforms: ["facebook"], device_platforms: ["mobile"], age_min: Math.max(rest.age_min ?? 18, 18) };
  }
  if (destination === "INSTAGRAM_PROFILE") {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { facebook_positions, ...rest } = t;
    return { ...rest, publisher_platforms: ["instagram"] };
  }
  return t;
}

export interface MetaOptimizationSpec {
  optimizationGoal: string;
  billingEvent: string;
  promotedObject: "none" | "page" | "pixel";
  /** The ad set's destination_type, when it isn't a website (WHATSAPP, ON_PAGE, ON_POST). */
  destinationType?: string;
  /** Only meaningful when promotedObject === "pixel". */
  pixelEvent?: "PURCHASE" | "LEAD" | "COMPLETE_REGISTRATION";
}

export interface MetaCustomAudience {
  id: string;
  name: string;
  /** CUSTOM | LOOKALIKE | WEBSITE | APP | ENGAGEMENT | etc. */
  subtype: string;
  isLookalike: boolean;
  /** Upper bound of Meta's size range (kept for older callers). */
  approxSize: number | null;
  /** Meta's size range; it only reports bounds, never an exact count. */
  sizeLower: number | null;
  sizeUpper: number | null;
  description?: string;
  ready: boolean;
  /** Lookalikes: the seed audience(s), similarity ratio (0.01 = 1%) and country. */
  lookalike?: { originIds: string[]; originNames: string[]; ratio: number | null; country: string | null };
}

export interface MetaSavedAudience {
  id: string;
  name: string;
  description?: string;
  approxSize: number | null;
}

export interface MetaTargetingSuggestion {
  id: string;
  name: string;
  audienceSize: number | null;
  path?: string[];
}

export interface MetaGeoLocation {
  key: string;
  name: string;
  type: "country" | "region" | "city" | "zip";
  countryCode?: string;
  countryName?: string;
  region?: string;
}

/**
 * Meta's targeting spec JSON. We only model the fields we set — Meta
 * supports many more (behaviors, demographics, family statuses, etc.)
 * that we'll expose iteratively.
 */
export interface MetaTargeting {
  age_min?: number;
  age_max?: number;
  /** Meta uses [1] for male, [2] for female, omit for "all". */
  genders?: number[];
  geo_locations?: {
    countries?: string[];
    regions?: Array<{ key: string }>;
    cities?: Array<{ key: string; radius?: number; distance_unit?: "mile" | "kilometer" }>;
    zips?: Array<{ key: string }>;
  };
  excluded_geo_locations?: MetaTargeting["geo_locations"];
  interests?: Array<{ id: string; name?: string }>;
  custom_audiences?: Array<{ id: string }>;
  excluded_custom_audiences?: Array<{ id: string }>;
  saved_audiences?: Array<{ id: string }>;
  /** Placement controls; omit for automatic placements (Meta's default
   *  recommendation). Set to e.g. `["facebook"]` for FB only. */
  publisher_platforms?: Array<"facebook" | "instagram" | "messenger" | "audience_network">;
  /** Devices to deliver on; omit for all (call ads pin "mobile"). */
  device_platforms?: Array<"mobile" | "desktop">;
  /** Per-platform position picks. Meta requires that every entry in
   *  `publisher_platforms` has a corresponding *_positions array. */
  facebook_positions?: Array<
    | "feed"
    | "right_hand_column"
    | "instant_article"
    | "instream_video"
    | "marketplace"
    | "story"
    | "search"
    | "facebook_reels"
    | "video_feeds"
  >;
  /** No "explore": Meta retired the Explore placement in v26.0. */
  instagram_positions?: Array<
    | "stream"
    | "story"
    | "reels"
    | "igtv"
    | "shop"
  >;
  flexible_spec?: Array<{ interests?: Array<{ id: string }>; behaviors?: Array<{ id: string }> }>;
  /**
   * Advantage+ audience opt-in. Meta now REQUIRES an explicit decision on every
   * new ad set — omitting it fails with "Advantage Audience Flag Required".
   *
   *   1 — Meta may deliver beyond the targeting below when it predicts better
   *       results (your interests/audiences become a suggestion).
   *   0 — deliver strictly inside the targeting below.
   *
   * `createAdSet` defaults this to 0 when the caller doesn't set it, so the
   * audience the user built in the wizard is the audience they get.
   */
  targeting_automation?: { advantage_audience?: 0 | 1 };
}

class MetaAdsService {
  private get appId(): string {
    const v = process.env.META_APP_ID;
    if (!v) throw new Error("META_APP_ID is not configured");
    return v;
  }

  private get appSecret(): string {
    const v = process.env.META_APP_SECRET;
    if (!v) throw new Error("META_APP_SECRET is not configured");
    return v;
  }

  private get redirectUri(): string {
    const v = process.env.META_REDIRECT_URI;
    if (!v) throw new Error("META_REDIRECT_URI is not configured");
    return v;
  }

  /* ───────────────────────────────── */
  /* OAuth URL                         */
  /* ───────────────────────────────── */

  getOAuthUrl(userId: string): string {
    const params = new URLSearchParams({
      client_id: this.appId,
      redirect_uri: this.redirectUri,
      scope: SCOPES.join(","),
      state: createOAuthState(userId, "META"),
      response_type: "code",
    });
    return `${FB_DIALOG}?${params.toString()}`;
  }

  /* ───────────────────────────────── */
  /* Token exchange                    */
  /* ───────────────────────────────── */

  async exchangeCodeForToken(code: string): Promise<{
    accessToken: string;
    tokenType: string;
    expiresIn: number;
  }> {
    const params = new URLSearchParams({
      client_id: this.appId,
      client_secret: this.appSecret,
      redirect_uri: this.redirectUri,
      code,
    });
    const data = await this.graphFetch<{
      access_token: string;
      token_type?: string;
      expires_in?: number;
    }>(`${GRAPH_BASE}/oauth/access_token?${params.toString()}`);

    return {
      accessToken: data.access_token,
      tokenType: data.token_type ?? "bearer",
      expiresIn: data.expires_in ?? 0,
    };
  }

  async getLongLivedToken(shortToken: string): Promise<{
    accessToken: string;
    expiresIn: number;
  }> {
    const params = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: this.appId,
      client_secret: this.appSecret,
      fb_exchange_token: shortToken,
    });
    const data = await this.graphFetch<{
      access_token: string;
      expires_in?: number;
    }>(`${GRAPH_BASE}/oauth/access_token?${params.toString()}`);

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in ?? 5_184_000, // ~60 days
    };
  }

  /* ───────────────────────────────── */
  /* Data fetching                     */
  /* ───────────────────────────────── */

  async getAdAccounts(accessToken: string): Promise<MetaAdAccount[]> {
    const params = new URLSearchParams({
      fields:
        "id,name,currency,timezone_name,account_status,disable_reason,min_daily_budget",
      access_token: accessToken,
    });
    const data = await this.graphFetch<{
      data: Array<{
        id: string;
        name: string;
        currency: string;
        timezone_name: string;
        account_status: number;
        disable_reason?: number;
        min_daily_budget?: string;
      }>;
    }>(`${GRAPH_BASE}/me/adaccounts?${params.toString()}`);

    return data.data.map((a) => ({
      id: a.id,
      name: a.name,
      currency: a.currency,
      timezone: a.timezone_name,
      accountStatus: a.account_status,
      disableReason: a.disable_reason ?? null,
      // Meta returns min_daily_budget in the currency's minor units (×100),
      // matching how we send budgets elsewhere. Divide to get the display value.
      minDailyBudget:
        a.min_daily_budget !== undefined && a.min_daily_budget !== ""
          ? (parseInt(a.min_daily_budget, 10) || 0) / 100
          : null,
    }));
  }

  /** Basic identity check — used by the health check to validate the token. */
  async getMe(accessToken: string): Promise<{ id: string; name: string }> {
    const params = new URLSearchParams({
      fields: "id,name",
      access_token: accessToken,
    });
    return this.graphFetch<{ id: string; name: string }>(
      `${GRAPH_BASE}/me?${params.toString()}`
    );
  }

  /** Granted permissions, so we can verify ads_management etc. were approved. */
  async getPermissions(
    accessToken: string
  ): Promise<Array<{ permission: string; status: string }>> {
    const params = new URLSearchParams({ access_token: accessToken });
    const data = await this.graphFetch<{
      data: Array<{ permission: string; status: string }>;
    }>(`${GRAPH_BASE}/me/permissions?${params.toString()}`);
    return data.data ?? [];
  }

  /** Funding source — to detect "no payment method" before a launch fails. */
  async getFundingSource(
    accessToken: string,
    adAccountId: string
  ): Promise<{ hasFunding: boolean; isPrepay: boolean }> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields: "funding_source_details,is_prepay_account",
      access_token: accessToken,
    });
    const data = await this.graphFetch<{
      funding_source_details?: { id?: string; type?: number } | null;
      is_prepay_account?: boolean;
    }>(`${GRAPH_BASE}/${accountPath}?${params.toString()}`);
    return {
      hasFunding: !!data.funding_source_details?.id,
      isPrepay: data.is_prepay_account === true,
    };
  }

  /** Lightweight "can we read campaigns?" probe (limit 1) for the sync test. */
  async testReadCampaigns(
    accessToken: string,
    adAccountId: string
  ): Promise<void> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields: "id",
      limit: "1",
      access_token: accessToken,
    });
    await this.graphFetch<{ data: unknown[] }>(
      `${GRAPH_BASE}/${accountPath}/campaigns?${params.toString()}`
    );
  }

  async getCampaigns(
    accessToken: string,
    adAccountId: string
  ): Promise<MetaCampaign[]> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields:
        "id,name,status,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time,created_time",
      // Without an explicit limit Meta defaults to 25 — accounts with more
      // campaigns (e.g. several boosted posts) would silently truncate. We
      // page through everything via graphFetchAll regardless, but a larger
      // page size means fewer round-trips.
      limit: "200",
      access_token: accessToken,
    });
    return this.graphFetchAll<MetaCampaign>(
      `${GRAPH_BASE}/${accountPath}/campaigns?${params.toString()}`
    );
  }

  async getCampaignInsights(
    accessToken: string,
    adAccountId: string,
    datePreset: string = "last_30d"
  ): Promise<MetaInsight[]> {
    const accountPath = this.accountPath(adAccountId);
    const url = (fields: string) =>
      `${GRAPH_BASE}/${accountPath}/insights?${new URLSearchParams({
        fields,
        date_preset: datePreset,
        level: "campaign",
        time_increment: "1",
        // Daily breakdown over 30 days yields up to ~30 rows PER campaign — far
        // past Meta's default 25-row page. Page through all of them, else
        // metrics undercount badly on multi-campaign accounts.
        limit: "500",
        access_token: accessToken,
      }).toString()}`;
    return this.withProfileVisits<MetaInsight>(url, "campaign_id,campaign_name,date_start,date_stop,impressions,clicks,spend,actions,action_values,purchase_roas");
  }

  /**
   * Insights with Meta's instagram_profile_visits field added (Instagram
   * profile ads count it as their result). Should an account refuse the
   * field, the same request runs without it, so it can never break a sync.
   */
  private async withProfileVisits<T>(url: (fields: string) => string, fields: string): Promise<T[]> {
    try {
      return await this.graphFetchAll<T>(url(`${fields},instagram_profile_visits`));
    } catch (err) {
      const e = err as { message?: string; metaUserMessage?: string };
      if (!/instagram_profile_visits/.test(`${e?.message ?? ""} ${e?.metaUserMessage ?? ""}`)) throw err;
      console.warn("[meta] instagram_profile_visits refused; insights fetched without it");
      return this.graphFetchAll<T>(url(fields));
    }
  }

  /**
   * Hour-by-hour results per campaign and day, in the ad account's time zone
   * (smart hours, C7). `since` / `until` are YYYY-MM-DD. Up to 24 rows per
   * campaign per day, so it pages.
   */
  async getHourlyInsights(accessToken: string, adAccountId: string, since: string, until: string): Promise<MetaHourlyInsight[]> {
    const params = new URLSearchParams({
      fields: "campaign_id,campaign_name,date_start,date_stop,impressions,clicks,spend,actions,action_values",
      level: "campaign",
      time_increment: "1",
      breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
      time_range: JSON.stringify({ since, until }),
      limit: "500",
      access_token: accessToken,
    });
    return this.graphFetchAll<MetaHourlyInsight>(`${GRAPH_BASE}/${this.accountPath(adAccountId)}/insights?${params.toString()}`);
  }

  /**
   * A/B tests (Experiments, C9). Meta documents the list on the Business
   * (`/{business_id}/ad_studies`); the ad account edge is tried first because
   * it also covers accounts without a Business. Pass the path ("act_123" or a
   * business id).
   */
  async getAdStudies(accessToken: string, ownerPath: string): Promise<MetaAdStudy[]> {
    const params = new URLSearchParams({ fields: "id,name,type,start_time,end_time", limit: "100", access_token: accessToken });
    return this.graphFetchAll<MetaAdStudy>(`${STUDIES_BASE}/${ownerPath}/ad_studies?${params.toString()}`);
  }

  /** A study's versions. `ads` (creative tests) isn't on every API version, so it falls back without it. */
  async getAdStudyCells(accessToken: string, studyId: string): Promise<MetaAdStudyCell[]> {
    const read = (fields: string) =>
      this.graphFetchAll<MetaAdStudyCell>(`${STUDIES_BASE}/${studyId}/cells?${new URLSearchParams({ fields, limit: "50", access_token: accessToken }).toString()}`);
    try {
      return await read("id,name,treatment_percentage,campaigns{id},adsets{id},ads{id},adaccounts{id,account_id}");
    } catch {
      return read("id,name,treatment_percentage,campaigns{id},adsets{id},adaccounts{id,account_id}");
    }
  }

  /**
   * Start a creative A/B test (C9b): one ad per cell, 2–5 cells summing to
   * 100%, and the test's own daily budget (account currency, sent in minor
   * units). Times are unix seconds. `ownerId`: the Business id, or "me" for a
   * personal ad account (Meta's user edge).
   */
  async createCreativeTest(
    accessToken: string,
    ownerId: string,
    params: { name: string; description?: string; startTime: number; endTime: number; dailyBudget: number; cells: { name: string; percent: number; adId: string }[] }
  ): Promise<{ id: string }> {
    const body = new URLSearchParams({
      access_token: accessToken,
      name: params.name,
      description: params.description ?? "Created from Advertix",
      type: "SPLIT_TEST_V2",
      start_time: String(params.startTime),
      end_time: String(params.endTime),
      cells: JSON.stringify(params.cells.map((c) => ({ name: c.name, treatment_percentage: c.percent, ads: [c.adId] }))),
      creative_test_config: JSON.stringify({ daily_budget: Math.round(params.dailyBudget * 100) }),
    });
    return this.graphFetch<{ id: string }>(`${STUDIES_BASE}/${ownerId}/ad_studies`, { method: "POST", body });
  }

  /** End a test now (or move its end). `endTime` in unix seconds. */
  async endAdStudy(accessToken: string, studyId: string, endTime: number): Promise<void> {
    const body = new URLSearchParams({ access_token: accessToken, end_time: String(endTime) });
    await this.graphFetch(`${STUDIES_BASE}/${studyId}`, { method: "POST", body });
  }

  /** The Facebook Page an ad's creative posts as (for campaigns Advertix didn't publish itself). */
  async getCreativePageId(accessToken: string, creativeId: string): Promise<string | null> {
    const params = new URLSearchParams({ fields: "actor_id,object_story_spec", access_token: accessToken });
    const r = await this.graphFetch<{ actor_id?: string; object_story_spec?: { page_id?: string } }>(`${GRAPH_BASE}/${creativeId}?${params.toString()}`);
    return r.object_story_spec?.page_id ?? r.actor_id ?? null;
  }

  /**
   * The reusable media handles behind an ad's creative: the image hash (ads
   * made in Ads Manager carry it at the top level, ads made over the API in
   * link_data, dynamic ones in asset_feed_spec) and the video id.
   */
  async getCreativeMedia(accessToken: string, creativeId: string): Promise<{ imageHash: string | null; videoId: string | null }> {
    const params = new URLSearchParams({
      fields: "image_hash,video_id,object_story_spec{link_data{image_hash},video_data{video_id,image_hash}},asset_feed_spec{images{hash},videos{video_id}}",
      access_token: accessToken,
    });
    const r = await this.graphFetch<{
      image_hash?: string;
      video_id?: string;
      object_story_spec?: { link_data?: { image_hash?: string }; video_data?: { video_id?: string; image_hash?: string } };
      asset_feed_spec?: { images?: Array<{ hash?: string }>; videos?: Array<{ video_id?: string }> };
    }>(`${GRAPH_BASE}/${creativeId}?${params.toString()}`);
    return {
      imageHash: r.image_hash ?? r.object_story_spec?.link_data?.image_hash ?? r.asset_feed_spec?.images?.find((i) => i.hash)?.hash ?? null,
      videoId: r.video_id ?? r.object_story_spec?.video_data?.video_id ?? r.asset_feed_spec?.videos?.find((v) => v.video_id)?.video_id ?? null,
    };
  }

  /** The Business that owns an ad account, or null for a personal account. */
  async getAdAccountBusinessId(accessToken: string, adAccountId: string): Promise<string | null> {
    const params = new URLSearchParams({ fields: "business{id}", access_token: accessToken });
    const r = await this.graphFetch<{ business?: { id?: string } }>(`${GRAPH_BASE}/${this.accountPath(adAccountId)}?${params.toString()}`);
    return r.business?.id ?? null;
  }

  /** An ad set's hour schedule and budget (smart hours, C7). No schedule = runs around the clock. */
  async getAdSetSchedule(accessToken: string, adSetId: string): Promise<{ schedule: MetaScheduleBlock[]; pacingType: string[]; lifetimeBudget: number | null }> {
    const params = new URLSearchParams({ fields: "adset_schedule,pacing_type,lifetime_budget", access_token: accessToken });
    const r = await this.graphFetch<{ adset_schedule?: MetaScheduleBlock[]; pacing_type?: string[]; lifetime_budget?: string }>(`${GRAPH_BASE}/${adSetId}?${params.toString()}`);
    const lifetime = r.lifetime_budget ? Number(r.lifetime_budget) / 100 : 0;
    return { schedule: r.adset_schedule ?? [], pacingType: r.pacing_type ?? [], lifetimeBudget: lifetime > 0 ? lifetime : null };
  }

  /**
   * Range-level unique reach per campaign (NO time_increment). Reach is
   * de-duplicated across days, so it CANNOT be summed from daily rows — this
   * returns the single figure Ads Manager shows for the period. Keyed by
   * Meta campaign id.
   */
  async getCampaignReach(
    accessToken: string,
    adAccountId: string,
    datePreset: string = "last_30d"
  ): Promise<Record<string, number>> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields: "campaign_id,reach",
      date_preset: datePreset,
      level: "campaign",
      limit: "500",
      access_token: accessToken,
    });
    const rows = await this.graphFetchAll<{ campaign_id?: string; reach?: string }>(
      `${GRAPH_BASE}/${accountPath}/insights?${params.toString()}`
    );
    const map: Record<string, number> = {};
    for (const r of rows) {
      if (r.campaign_id) map[r.campaign_id] = parseInt(r.reach || "0", 10) || 0;
    }
    return map;
  }

  /**
   * Ad sets of the whole account, or of one campaign when `metaCampaignId` is
   * given (used right after publish / launch). Deleted ones aren't returned.
   */
  async getAdSets(accessToken: string, adAccountId: string, metaCampaignId?: string): Promise<MetaAdSet[]> {
    const params = new URLSearchParams({
      fields:
        "id,name,status,effective_status,campaign_id,daily_budget,lifetime_budget,optimization_goal,start_time,end_time,learning_stage_info,targeting",
      limit: "200",
      access_token: accessToken,
    });
    const parent = metaCampaignId ?? this.accountPath(adAccountId);
    return this.graphFetchAll<MetaAdSet>(`${GRAPH_BASE}/${parent}/adsets?${params.toString()}`);
  }

  /** Ads with what their creative shows (headline, text, image, CTA). */
  async getAds(accessToken: string, adAccountId: string, metaCampaignId?: string): Promise<MetaAd[]> {
    const params = new URLSearchParams({
      fields:
        "id,name,status,effective_status,adset_id,campaign_id,creative{id,title,body,image_url,thumbnail_url,call_to_action_type,object_type,video_id,object_story_spec,asset_feed_spec}",
      limit: "200",
      access_token: accessToken,
    });
    const parent = metaCampaignId ?? this.accountPath(adAccountId);
    return this.graphFetchAll<MetaAd>(`${GRAPH_BASE}/${parent}/ads?${params.toString()}`);
  }

  /** Daily ad-level insights, including landing-page views and add-to-cart (in `actions`). */
  async getAdInsights(accessToken: string, adAccountId: string, datePreset: string = "last_30d"): Promise<MetaAdInsight[]> {
    const url = (fields: string) =>
      `${GRAPH_BASE}/${this.accountPath(adAccountId)}/insights?${new URLSearchParams({
        fields,
        date_preset: datePreset,
        level: "ad",
        time_increment: "1",
        limit: "500",
        access_token: accessToken,
      }).toString()}`;
    return this.withProfileVisits<MetaAdInsight>(url, "ad_id,adset_id,campaign_id,date_start,date_stop,impressions,reach,clicks,spend,actions,action_values,purchase_roas");
  }

  /**
   * Range-level unique reach and frequency per ad or ad set (no daily
   * breakdown — like getCampaignReach, these can't be summed from days).
   */
  async getReachFrequency(
    accessToken: string,
    adAccountId: string,
    level: "ad" | "adset",
    datePreset: string = "last_30d"
  ): Promise<Record<string, { reach: number; frequency: number }>> {
    const idField = level === "ad" ? "ad_id" : "adset_id";
    const params = new URLSearchParams({
      fields: `${idField},reach,frequency`,
      date_preset: datePreset,
      level,
      limit: "500",
      access_token: accessToken,
    });
    const rows = await this.graphFetchAll<{ ad_id?: string; adset_id?: string; reach?: string; frequency?: string }>(
      `${GRAPH_BASE}/${this.accountPath(adAccountId)}/insights?${params.toString()}`
    );
    const map: Record<string, { reach: number; frequency: number }> = {};
    for (const r of rows) {
      const id = level === "ad" ? r.ad_id : r.adset_id;
      if (id) map[id] = { reach: parseInt(r.reach || "0", 10) || 0, frequency: parseFloat(r.frequency || "0") || 0 };
    }
    return map;
  }

  /** Pause / resume a single ad. */
  async updateAdStatus(accessToken: string, adId: string, status: "ACTIVE" | "PAUSED"): Promise<{ success: boolean }> {
    const body = new URLSearchParams({ status, access_token: accessToken });
    await this.graphFetch<{ success?: boolean }>(`${GRAPH_BASE}/${adId}`, { method: "POST", body });
    return { success: true };
  }

  /* ───────────────────────────────── */
  /* Mutations                         */
  /* ───────────────────────────────── */

  async createCampaign(
    accessToken: string,
    adAccountId: string,
    data: {
      name: string;
      objective: string;
      status: string;
      daily_budget?: number;
      lifetime_budget?: number;
      start_time?: string;
      stop_time?: string;
    }
  ): Promise<{ id: string }> {
    const accountPath = this.accountPath(adAccountId);
    const body = new URLSearchParams({
      name: data.name,
      objective: data.objective,
      status: data.status,
      special_ad_categories: "[]",
      access_token: accessToken,
    });
    if (data.daily_budget !== undefined) {
      body.set("daily_budget", String(Math.round(data.daily_budget * 100)));
    }
    if (data.lifetime_budget !== undefined) {
      body.set("lifetime_budget", String(Math.round(data.lifetime_budget * 100)));
    }
    // When a campaign carries NO budget (we put budget at the ad-set level for
    // OUTCOME_* objectives), recent Meta API versions REQUIRE an explicit
    // is_adset_budget_sharing_enabled flag — omitting it is code 100/4834011.
    // We send `false`: ad sets keep their own budgets, no auto 20% sharing.
    if (data.daily_budget === undefined && data.lifetime_budget === undefined) {
      body.set("is_adset_budget_sharing_enabled", "false");
    }
    if (data.start_time) body.set("start_time", data.start_time);
    if (data.stop_time) body.set("stop_time", data.stop_time);

    const created = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/campaigns`,
      { method: "POST", body }
    );
    return { id: created.id };
  }

  async updateCampaignStatus(
    accessToken: string,
    metaCampaignId: string,
    status: "ACTIVE" | "PAUSED" | "DELETED"
  ): Promise<{ success: boolean }> {
    const body = new URLSearchParams({
      status,
      access_token: accessToken,
    });
    await this.graphFetch<{ success?: boolean }>(
      `${GRAPH_BASE}/${metaCampaignId}`,
      { method: "POST", body }
    );
    return { success: true };
  }

  /**
   * Rename a campaign on Meta (and optionally flip its status).
   *
   * Objective is deliberately absent: Meta won't let you change a campaign's
   * objective after creation, so an "edit" that appears to change it has to be
   * a new campaign.
   *
   * `dailyBudget` is only for campaigns that carry their own budget (campaign
   * budget optimisation, typically created in Ads Manager and synced). Our own
   * publishes keep the budget on the ad set — use updateAdSet for those.
   */
  async updateCampaign(
    accessToken: string,
    metaCampaignId: string,
    fields: { name?: string; status?: "ACTIVE" | "PAUSED"; dailyBudget?: number; lifetimeBudget?: number }
  ): Promise<{ success: boolean }> {
    const body = new URLSearchParams({ access_token: accessToken });
    if (fields.name) body.set("name", fields.name);
    if (fields.status) body.set("status", fields.status);
    if (fields.dailyBudget !== undefined) {
      body.set("daily_budget", String(Math.round(fields.dailyBudget * 100)));
    }
    if (fields.lifetimeBudget !== undefined) {
      body.set("lifetime_budget", String(Math.round(fields.lifetimeBudget * 100)));
    }
    // Nothing to send — don't burn a call (or a rate-limit slot) on a no-op.
    if ([...body.keys()].length <= 1) return { success: true };

    await this.graphFetch<{ success?: boolean }>(
      `${GRAPH_BASE}/${metaCampaignId}`,
      { method: "POST", body }
    );
    return { success: true };
  }

  /**
   * Update an existing ad set.
   *
   * This is where budget and schedule edits have to go. Our publish flow
   * creates the campaign with no budget and puts it on the ad set (campaign
   * budget optimisation is opt-in and we don't use it), so pushing a budget
   * change to the campaign object would silently do nothing.
   *
   * Budgets are sent in minor units, matching `createAdSet`.
   */
  async updateAdSet(
    accessToken: string,
    adSetId: string,
    fields: {
      name?: string;
      status?: "ACTIVE" | "PAUSED";
      dailyBudget?: number;
      lifetimeBudget?: number;
      startTime?: string;
      endTime?: string;
      /** Hour schedule (needs a lifetime budget): the blocks it runs in. */
      schedule?: MetaScheduleBlock[];
      /** A new audience (replaces the whole spec). Meta restarts learning. */
      targeting?: MetaTargeting;
    }
  ): Promise<{ success: boolean }> {
    const body = new URLSearchParams({ access_token: accessToken });
    if (fields.name) body.set("name", fields.name);
    if (fields.status) body.set("status", fields.status);
    if (fields.dailyBudget !== undefined) {
      body.set("daily_budget", String(Math.round(fields.dailyBudget * 100)));
    }
    if (fields.lifetimeBudget !== undefined) {
      body.set("lifetime_budget", String(Math.round(fields.lifetimeBudget * 100)));
    }
    if (fields.startTime) body.set("start_time", fields.startTime);
    if (fields.endTime) body.set("end_time", fields.endTime);
    if (fields.schedule) {
      body.set("pacing_type", JSON.stringify(["day_parting"]));
      body.set("adset_schedule", JSON.stringify(fields.schedule));
    }
    if (fields.targeting) {
      // Same rule as createAdSet: Meta wants the Advantage+ audience flag stated.
      const t = withoutRetiredPlacements(fields.targeting);
      body.set("targeting", JSON.stringify({ ...t, targeting_automation: { advantage_audience: fields.targeting.targeting_automation?.advantage_audience ?? 0 } }));
    }
    if ([...body.keys()].length <= 1) return { success: true };

    await this.graphFetch<{ success?: boolean }>(`${GRAPH_BASE}/${adSetId}`, {
      method: "POST",
      body,
    });
    return { success: true };
  }

  /**
   * Generic delete — used by the publish-rollback path when ad set / creative
   * / ad creation fails partway through. Best-effort: errors are swallowed
   * by the caller so the rollback continues.
   */
  async deleteObject(
    accessToken: string,
    metaObjectId: string
  ): Promise<{ success: boolean }> {
    const params = new URLSearchParams({ access_token: accessToken });
    await this.graphFetch<{ success?: boolean }>(
      `${GRAPH_BASE}/${metaObjectId}?${params.toString()}`,
      { method: "DELETE" }
    );
    return { success: true };
  }

  /* ───────────────────────────────── */
  /* Phase 1A — Publish discovery      */
  /* ───────────────────────────────── */

  /**
   * Facebook Pages the user manages. Required for ad creatives — every ad
   * has to "originate" from a Page.
   *
   * Security (2026-11-09): Page access tokens are NOT requested. They used to
   * be fetched and sent to the browser through GET /meta/pages although
   * nothing used them; ads are created with the user's token.
   */
  async getPages(accessToken: string): Promise<MetaPage[]> {
    const params = new URLSearchParams({
      fields: "id,name,category,picture{url},tasks",
      access_token: accessToken,
      limit: "100",
    });
    const data = await this.graphFetch<{
      data: Array<{
        id: string;
        name: string;
        category?: string;
        picture?: { data?: { url?: string } };
        tasks?: string[];
      }>;
    }>(`${GRAPH_BASE}/me/accounts?${params.toString()}`);
    return data.data
      // Pages without ADVERTISE permission can't be used as ad senders
      .filter((p) => !p.tasks || p.tasks.includes("ADVERTISE"))
      .map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        pictureUrl: p.picture?.data?.url,
      }));
  }

  /**
   * Meta Pixels on the ad account. Conversion objectives (Sales, Leads) can't
   * be published without one — we resolve it before creating the ad set and
   * tell the user to install the pixel when the list is empty.
   *
   * `lastFiredTime === null` means the pixel object exists but has never
   * received an event, i.e. it isn't actually installed on the site yet.
   */
  async getPixels(
    accessToken: string,
    adAccountId: string
  ): Promise<MetaPixel[]> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields: "id,name,last_fired_time",
      access_token: accessToken,
      limit: "50",
    });
    const data = await this.graphFetch<{
      data?: Array<{ id: string; name?: string; last_fired_time?: string }>;
    }>(`${GRAPH_BASE}/${accountPath}/adspixels?${params.toString()}`);
    return (data.data ?? []).map((p) => ({
      id: p.id,
      name: p.name || "Meta Pixel",
      lastFiredTime: p.last_fired_time ?? null,
    }));
  }

  /**
   * Custom audiences (including lookalikes). Filter `subtype === "LOOKALIKE"`
   * client-side to surface lookalikes separately in the wizard UI.
   */
  async getCustomAudiences(
    accessToken: string,
    adAccountId: string
  ): Promise<MetaCustomAudience[]> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields:
        "id,name,subtype,approximate_count_lower_bound,approximate_count_upper_bound,description,operation_status,delivery_status,lookalike_spec",
      access_token: accessToken,
      limit: "200",
    });
    const data = await this.graphFetch<{
      data: Array<{
        id: string;
        name: string;
        subtype?: string;
        approximate_count_lower_bound?: number;
        approximate_count_upper_bound?: number;
        description?: string;
        operation_status?: { code?: number; description?: string };
        delivery_status?: { code?: number; description?: string };
        lookalike_spec?: { ratio?: number; country?: string; origin?: Array<{ id?: string; name?: string }>; origin_audience_id?: string };
      }>;
    }>(
      `${GRAPH_BASE}/${accountPath}/customaudiences?${params.toString()}`
    );
    return data.data.map((a) => ({
      id: a.id,
      name: a.name,
      subtype: a.subtype ?? "CUSTOM",
      isLookalike: a.subtype === "LOOKALIKE",
      approxSize:
        a.approximate_count_upper_bound ??
        a.approximate_count_lower_bound ??
        null,
      sizeLower: a.approximate_count_lower_bound ?? null,
      sizeUpper: a.approximate_count_upper_bound ?? null,
      description: a.description,
      ready: (a.operation_status?.code ?? 200) === 200,
      ...(a.lookalike_spec
        ? {
            lookalike: {
              originIds: [...(a.lookalike_spec.origin ?? []).map((o) => o.id ?? ""), a.lookalike_spec.origin_audience_id ?? ""].filter(Boolean),
              originNames: (a.lookalike_spec.origin ?? []).map((o) => o.name ?? "").filter(Boolean),
              ratio: typeof a.lookalike_spec.ratio === "number" ? a.lookalike_spec.ratio : null,
              country: a.lookalike_spec.country ?? null,
            },
          }
        : {}),
    }));
  }

  /**
   * Saved audiences — Meta's older audience-template feature. Different
   * endpoint and shape from customaudiences.
   */
  async getSavedAudiences(
    accessToken: string,
    adAccountId: string
  ): Promise<MetaSavedAudience[]> {
    const accountPath = this.accountPath(adAccountId);
    const params = new URLSearchParams({
      fields: "id,name,description,approximate_count",
      access_token: accessToken,
      limit: "100",
    });
    const data = await this.graphFetch<{
      data: Array<{
        id: string;
        name: string;
        description?: string;
        approximate_count?: number;
      }>;
    }>(`${GRAPH_BASE}/${accountPath}/saved_audiences?${params.toString()}`);
    return data.data.map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      approxSize: a.approximate_count ?? null,
    }));
  }

  /**
   * How many people a targeting reaches each month, as Meta estimates it for
   * this ad account (location, ages, interests and custom audiences together).
   */
  async reachEstimate(
    accessToken: string,
    adAccountId: string,
    targeting: Record<string, unknown>
  ): Promise<{ lower: number | null; upper: number | null }> {
    const params = new URLSearchParams({
      optimization_goal: "REACH",
      targeting_spec: JSON.stringify(targeting),
      access_token: accessToken,
    });
    const data = await this.graphFetch<{
      data?: Array<{ estimate_mau_lower_bound?: number; estimate_mau_upper_bound?: number; estimate_ready?: boolean }>;
    }>(`${GRAPH_BASE}/${this.accountPath(adAccountId)}/delivery_estimate?${params.toString()}`);
    const e = data.data?.[0];
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
    return { lower: n(e?.estimate_mau_lower_bound), upper: n(e?.estimate_mau_upper_bound) };
  }

  /**
   * Interest keyword search — type-ahead for the audience step.
   */
  async searchInterests(
    accessToken: string,
    query: string
  ): Promise<MetaTargetingSuggestion[]> {
    if (!query.trim()) return [];
    const params = new URLSearchParams({
      type: "adinterest",
      q: query.trim(),
      limit: "20",
      access_token: accessToken,
    });
    const data = await this.graphFetch<{
      data: Array<{
        id: string;
        name: string;
        audience_size_lower_bound?: number;
        audience_size_upper_bound?: number;
        path?: string[];
      }>;
    }>(`${GRAPH_BASE}/search?${params.toString()}`);
    return data.data.map((d) => ({
      id: d.id,
      name: d.name,
      path: d.path,
      audienceSize:
        d.audience_size_upper_bound ?? d.audience_size_lower_bound ?? null,
    }));
  }

  /**
   * Location search — type-ahead. `types` controls which kinds of places.
   */
  async searchLocations(
    accessToken: string,
    query: string,
    types: ReadonlyArray<"country" | "region" | "city" | "zip"> = [
      "city",
      "region",
      "country",
    ]
  ): Promise<MetaGeoLocation[]> {
    if (!query.trim()) return [];
    const params = new URLSearchParams({
      type: "adgeolocation",
      q: query.trim(),
      location_types: JSON.stringify(types),
      limit: "20",
      access_token: accessToken,
    });
    const data = await this.graphFetch<{
      data: Array<{
        key: string;
        name: string;
        type: string;
        country_code?: string;
        country_name?: string;
        region?: string;
        region_id?: number;
      }>;
    }>(`${GRAPH_BASE}/search?${params.toString()}`);
    return data.data.map((d) => ({
      key: d.key,
      name: d.name,
      type: d.type as MetaGeoLocation["type"],
      countryCode: d.country_code,
      countryName: d.country_name,
      region: d.region,
    }));
  }

  /* ───────────────────────────────── */
  /* Phase 1A — Asset management        */
  /* ───────────────────────────────── */

  /**
   * Upload by URL. Meta downloads from the URL and stores it. Best for
   * "pick from Creatives library" — our Creative rows already have a hosted
   * image URL we can hand over.
   *
   * Returns `image_hash` keyed by the (only) image. The Graph API responds
   * with `{ images: { <filename>: { hash, url } } }` — we flatten.
   */
  async uploadImageFromUrl(
    accessToken: string,
    adAccountId: string,
    imageUrl: string
  ): Promise<{ hash: string; url: string }> {
    // Fetch the bytes ourselves rather than passing `url` to /adimages.
    //
    // Meta documents a `url` parameter on /adimages, but gates it behind an app
    // capability that ordinary apps don't hold: it fails with a bare
    // "(#3) Application does not have the capability to make this API call",
    // which is indistinguishable from a permissions/access-tier problem and
    // cost us two rounds of misdiagnosis. Downloading and posting the bytes
    // uses the same multipart path as a device upload — no special capability,
    // and real error messages when something is genuinely wrong.
    const { buffer, mimeType, filename } = await this.fetchRemoteImage(imageUrl);
    return this.uploadImageFromBytes(
      accessToken,
      adAccountId,
      buffer,
      filename,
      mimeType
    );
  }

  /**
   * Download a remote image for re-upload to Meta.
   *
   * Guards, in order of how likely they are to save us:
   *  - http/https only (no file:, data:, gopher: …)
   *  - the host must not resolve to a private/loopback/link-local address —
   *    this endpoint fetches a user-supplied URL from our server, so without
   *    it we'd be an SSRF gadget pointed at the Railway network
   *  - 15s timeout and a 10MB cap (matching the multer limit on the device
   *    upload route) so a slow or enormous asset can't wedge the request
   *  - the response must actually be an image
   *
   * Known residual risk: redirects are followed by fetch, and we only vet the
   * initial host, so a redirect to an internal address isn't caught. Meta's own
   * CDN is blocked earlier in the publish route, which is the case that
   * actually bit us.
   */
  private async fetchRemoteImage(imageUrl: string): Promise<{
    buffer: Buffer;
    mimeType: string;
    filename: string;
  }> {
    let parsed: URL;
    try {
      parsed = new URL(imageUrl);
    } catch {
      throw new Error("The image URL isn't a valid web address.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("The image URL must start with http:// or https://");
    }

    const { lookup } = await import("node:dns/promises");
    try {
      const { address } = await lookup(parsed.hostname);
      if (isPrivateAddress(address)) {
        throw new Error("That image URL points to a private network address.");
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("That image URL")) {
        throw err;
      }
      throw new Error(`Couldn't resolve the image host "${parsed.hostname}".`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try {
      res = await fetch(parsed.toString(), {
        signal: controller.signal,
        // Some CDNs 403 an unknown agent; present as a normal browser.
        headers: {
          accept: "image/*,*/*;q=0.8",
          "user-agent":
            "Mozilla/5.0 (compatible; Advertix/1.0; +https://advertix.io)",
        },
      });
    } catch (err) {
      const reason =
        err instanceof Error && err.name === "AbortError"
          ? "it took too long to respond"
          : "we couldn't reach it";
      throw new Error(`Couldn't download that image — ${reason}.`);
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      throw new Error(
        `Couldn't download that image — the server returned HTTP ${res.status}.`
      );
    }

    const declared = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    const size = Number(res.headers.get("content-length") ?? 0);
    if (size > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error("That image is larger than 10MB — use a smaller one.");
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.byteLength === 0) {
      throw new Error("That image URL returned an empty file.");
    }
    if (buffer.byteLength > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error("That image is larger than 10MB — use a smaller one.");
    }

    // Trust the magic bytes over the header: image hosts (Google's thumbnail
    // proxy among them) often serve a generic or missing content-type.
    const sniffed = sniffImageMime(buffer);
    const mimeType = sniffed ?? (declared.startsWith("image/") ? declared : null) ?? "";
    if (!mimeType) {
      throw new Error(
        "That URL doesn't point to an image file. Use a direct link to a .jpg or .png."
      );
    }

    const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "jpg";
    return { buffer, mimeType, filename: `remote-${Date.now()}.${ext}` };
  }

  /**
   * Upload by raw bytes. Used when the user uploads a fresh image from
   * their machine in the wizard. Multipart form-data POST.
   */
  async uploadImageFromBytes(
    accessToken: string,
    adAccountId: string,
    fileBuffer: Buffer,
    filename: string,
    mimeType: string
  ): Promise<{ hash: string; url: string }> {
    const accountPath = this.accountPath(adAccountId);
    const form = new FormData();
    const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeType });
    form.append("source", blob, filename);
    form.append("access_token", accessToken);
    const data = await this.graphFetch<{
      images?: Record<string, { hash: string; url: string }>;
    }>(`${GRAPH_BASE}/${accountPath}/adimages`, {
      method: "POST",
      body: form,
    });
    const entry = Object.values(data.images ?? {})[0];
    if (!entry) {
      throw new Error("Meta API: adimages response had no image entry");
    }
    return { hash: entry.hash, url: entry.url };
  }

  /**
   * Is this image in the ad account's library? Meta keeps images per ad
   * account: a hash uploaded to one account doesn't exist in another, and an
   * ad that uses it fails with "image not found".
   */
  async hasImage(accessToken: string, adAccountId: string, hash: string): Promise<boolean> {
    const params = new URLSearchParams({ hashes: JSON.stringify([hash]), fields: "hash", access_token: accessToken });
    const data = await this.graphFetch<{ data?: Array<{ hash?: string }> }>(`${GRAPH_BASE}/${this.accountPath(adAccountId)}/adimages?${params.toString()}`);
    return (data.data ?? []).some((i) => i.hash === hash);
  }

  /** Copy an image from another ad account the same login can use (Meta's `copy_from`). */
  async copyImage(accessToken: string, toAdAccountId: string, fromAdAccountId: string, hash: string): Promise<{ hash: string; url: string }> {
    const source = fromAdAccountId.startsWith("act_") ? fromAdAccountId.slice(4) : fromAdAccountId;
    const body = new URLSearchParams({ copy_from: JSON.stringify({ source_account_id: source, hash }), access_token: accessToken });
    const data = await this.graphFetch<{ images?: Record<string, { hash: string; url: string }> }>(`${GRAPH_BASE}/${this.accountPath(toAdAccountId)}/adimages`, { method: "POST", body });
    const entry = Object.values(data.images ?? {})[0];
    if (!entry?.hash) throw new Error("Meta API: image copy returned no image");
    return { hash: entry.hash, url: entry.url };
  }

  /**
   * Where cities and regions are, by key (Meta's adgeolocationmeta): their
   * name, country and (for cities) region. Used to find locations that sit
   * inside another selected location, which Meta rejects as overlapping.
   */
  async getGeoMeta(
    accessToken: string,
    keys: { cities?: string[]; regions?: string[] }
  ): Promise<{ cities: Map<string, { name: string; countryCode: string | null; regionId: string | null; region: string | null }>; regions: Map<string, { name: string; countryCode: string | null }> }> {
    const cities = new Map<string, { name: string; countryCode: string | null; regionId: string | null; region: string | null }>();
    const regions = new Map<string, { name: string; countryCode: string | null }>();
    if (!keys.cities?.length && !keys.regions?.length) return { cities, regions };
    const params = new URLSearchParams({ type: "adgeolocationmeta", access_token: accessToken });
    if (keys.cities?.length) params.set("cities", JSON.stringify(keys.cities));
    if (keys.regions?.length) params.set("regions", JSON.stringify(keys.regions));
    type Row = { key?: string | number; name?: string; country_code?: string; region?: string; region_id?: string | number };
    const data = await this.graphFetch<{ data?: { cities?: Record<string, Row> | Row[]; regions?: Record<string, Row> | Row[] } }>(`${GRAPH_BASE}/search?${params.toString()}`);
    const rows = (v: Record<string, Row> | Row[] | undefined): Array<[string, Row]> =>
      !v ? [] : Array.isArray(v) ? v.filter((r) => r.key !== undefined).map((r) => [String(r.key), r]) : Object.entries(v).map(([k, r]) => [String(r?.key ?? k), r]);
    for (const [k, r] of rows(data.data?.cities))
      cities.set(k, { name: r.name ?? k, countryCode: r.country_code ?? null, regionId: r.region_id !== undefined ? String(r.region_id) : null, region: r.region ?? null });
    for (const [k, r] of rows(data.data?.regions)) regions.set(k, { name: r.name ?? k, countryCode: r.country_code ?? null });
    return { cities, regions };
  }

  /**
   * Upload a video by URL. Meta fetches the asset itself and returns a
   * `video_id` — the handle we pass into the ad creative spec later.
   *
   * Used when a creative already has a hosted asset (URL paste, or a video
   * the user uploaded earlier and now reuses from the library).
   *
   * Note: videos transcode async — call `getVideoStatus(id)` and wait for
   * `video_status === "ready"` before using the id in `createAdCreative`.
   */
  async uploadVideoFromUrl(
    accessToken: string,
    adAccountId: string,
    videoUrl: string
  ): Promise<{ id: string }> {
    const accountPath = this.accountPath(adAccountId);
    const body = new URLSearchParams({
      file_url: videoUrl,
      access_token: accessToken,
    });
    const data = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/advideos`,
      { method: "POST", body }
    );
    return { id: data.id };
  }

  /**
   * Upload a video by raw bytes. Multipart form-data POST to /advideos.
   * Returns a `video_id` — same transcode-and-poll caveat as uploadVideoFromUrl.
   */
  async uploadVideoFromBytes(
    accessToken: string,
    adAccountId: string,
    fileBuffer: Buffer,
    filename: string,
    mimeType: string
  ): Promise<{ id: string }> {
    const accountPath = this.accountPath(adAccountId);
    const form = new FormData();
    const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeType });
    form.append("source", blob, filename);
    form.append("access_token", accessToken);
    const data = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/advideos`,
      { method: "POST", body: form }
    );
    return { id: data.id };
  }

  /**
   * Fetch a streamable MP4 URL for a previously-uploaded video so we can
   * play it back inside our app (not just at Meta ad-delivery time).
   *
   * The `source` field on a Graph video returns a signed URL — rotates
   * every few hours, so callers should NOT cache it; fetch fresh per play
   * session. `permalink_url` is the Facebook viewer URL we keep as a
   * last-resort "open in new tab" fallback.
   *
   * Returns `null` for either field if the video hasn't transcoded yet
   * (Meta omits `source` until status is "ready").
   */
  async getVideoSource(
    accessToken: string,
    videoId: string
  ): Promise<{ source: string | null; permalinkUrl: string | null }> {
    const url = `${GRAPH_BASE}/${videoId}?fields=source,permalink_url&access_token=${encodeURIComponent(accessToken)}`;
    const data = await this.graphFetch<{
      source?: string;
      permalink_url?: string;
    }>(url);
    // Meta often returns the permalink as a path ("/reel/123/"): make it a full link.
    const permalink = data.permalink_url ?? null;
    return {
      source: data.source ?? null,
      permalinkUrl: permalink?.startsWith("/") ? `https://www.facebook.com${permalink}` : permalink,
    };
  }

  /**
   * Where an ad's video lives: its Page, its video id and, for a boosted
   * post, the post. Used to play videos whose file Meta won't share with
   * the ad account (videos on the Page).
   */
  async getAdVideoRef(accessToken: string, adId: string): Promise<{ pageId: string | null; videoId: string | null; postId: string | null }> {
    if (!/^\d+$/.test(adId)) return { pageId: null, videoId: null, postId: null };
    const fields = "creative{video_id,effective_object_story_id,object_story_id,object_story_spec{page_id,video_data{video_id}},asset_feed_spec{videos{video_id}}}";
    const r = await this.graphFetch<{
      creative?: {
        video_id?: string;
        effective_object_story_id?: string;
        object_story_id?: string;
        object_story_spec?: { page_id?: string; video_data?: { video_id?: string } };
        asset_feed_spec?: { videos?: Array<{ video_id?: string }> };
      };
    }>(`${GRAPH_BASE}/${adId}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(accessToken)}`);
    const c = r.creative ?? {};
    const postId = c.effective_object_story_id ?? c.object_story_id ?? null;
    const pageId = c.object_story_spec?.page_id ?? (postId?.includes("_") ? postId.split("_")[0] : null);
    const videoId = c.video_id ?? c.object_story_spec?.video_data?.video_id ?? c.asset_feed_spec?.videos?.find((v) => v.video_id)?.video_id ?? null;
    return { pageId: pageId && /^\d+$/.test(pageId) ? pageId : null, videoId: videoId && /^\d+$/.test(videoId) ? videoId : null, postId };
  }

  /**
   * A Page's token, for one server-side read of the Page's own video. It is
   * never stored, logged or sent to the browser (see getPages' security
   * note); null when the user can't act for the Page.
   */
  async getPageTokenForRead(userToken: string, pageId: string): Promise<string | null> {
    if (!/^\d+$/.test(pageId)) return null;
    const r = await this.graphFetch<{ access_token?: string }>(`${GRAPH_BASE}/${pageId}?fields=access_token&access_token=${encodeURIComponent(userToken)}`);
    return r.access_token ?? null;
  }

  /** The video file of a Page post (a boosted video post), read with the Page's token. */
  async getPostVideo(pageToken: string, postId: string): Promise<{ source: string | null; videoId: string | null }> {
    if (!/^\d+(_\d+)?$/.test(postId)) return { source: null, videoId: null };
    const r = await this.graphFetch<{
      attachments?: { data?: Array<{ media_type?: string; media?: { source?: string }; target?: { id?: string } }> };
    }>(`${GRAPH_BASE}/${postId}?fields=attachments{media_type,media,target}&access_token=${encodeURIComponent(pageToken)}`);
    const a = r.attachments?.data?.find((x) => x.media?.source || /video/i.test(x.media_type ?? "")) ?? null;
    return { source: a?.media?.source ?? null, videoId: a?.target?.id && /^\d+$/.test(a.target.id) ? a.target.id : null };
  }

  /**
   * Meta's own preview of an ad (mobile feed), as the iframe link Meta
   * renders it at. Plays boosted posts and videos whose file Meta won't
   * share. Only an https link on facebook.com is returned.
   */
  async getAdPreviewIframe(accessToken: string, adId: string): Promise<string | null> {
    if (!/^\d+$/.test(adId)) return null;
    const url = `${GRAPH_BASE}/${adId}/previews?ad_format=MOBILE_FEED_STANDARD&access_token=${encodeURIComponent(accessToken)}`;
    const data = await this.graphFetch<{ data?: Array<{ body?: string }> }>(url);
    const body = data.data?.[0]?.body ?? "";
    const m = body.match(/src="([^"]+)"/);
    if (!m) return null;
    const src = m[1].replace(/&amp;/g, "&");
    try {
      const u = new URL(src);
      return u.protocol === "https:" && (u.hostname === "facebook.com" || u.hostname.endsWith(".facebook.com")) ? u.toString() : null;
    } catch {
      return null;
    }
  }

  /**
   * Look up ad images by hash on one ad account. Returns fresh `url`s:
   * Meta's image URLs are signed and expire after a few days, so creatives
   * store the stable `image_hash` and re-resolve the URL from it. Hashes
   * are per ad account, so unknown hashes are simply absent from the map.
   */
  async getAdImagesByHash(
    accessToken: string,
    adAccountId: string,
    hashes: string[]
  ): Promise<Map<string, { url: string | null; permalinkUrl: string | null }>> {
    const out = new Map<string, { url: string | null; permalinkUrl: string | null }>();
    const accountPath = this.accountPath(adAccountId);
    for (let i = 0; i < hashes.length; i += 50) {
      const chunk = hashes.slice(i, i + 50);
      const url =
        `${GRAPH_BASE}/${accountPath}/adimages` +
        `?hashes=${encodeURIComponent(JSON.stringify(chunk))}` +
        `&fields=hash,url,permalink_url` +
        `&access_token=${encodeURIComponent(accessToken)}`;
      const rows = await this.graphFetchAll<{ hash?: string; url?: string; permalink_url?: string }>(url);
      for (const r of rows) {
        if (r.hash) out.set(r.hash, { url: r.url ?? null, permalinkUrl: r.permalink_url ?? null });
      }
    }
    return out;
  }

  /** Page id → name, for ad previews (one request per Page, usually 1–2 per account). Unreadable Pages are left out. */
  async getPageNames(accessToken: string, pageIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    await Promise.all(
      [...new Set(pageIds)].slice(0, 20).map(async (id) => {
        try {
          const p = await this.graphFetch<{ name?: string }>(`${GRAPH_BASE}/${encodeURIComponent(id)}?fields=name&access_token=${encodeURIComponent(accessToken)}`);
          if (p?.name) out.set(id, p.name);
        } catch {
          // best-effort: the preview falls back to the ad account name
        }
      })
    );
    return out;
  }

  /**
   * Fresh poster-image URLs for several videos. Like image URLs, video
   * `picture` URLs expire, so they're re-fetched.
   *
   * One request per video, 5 at a time: Meta stopped accepting the root
   * `GET /?ids=a,b,c` form on every version (Oct 2026). A video that can't be
   * read (deleted, another account's) is just left out of the map.
   */
  async getVideoPictures(accessToken: string, videoIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const ids = [...new Set(videoIds)].slice(0, 200);
    let failures = 0;
    let lastError: unknown = null;
    for (let i = 0; i < ids.length; i += 5) {
      await Promise.all(
        ids.slice(i, i + 5).map(async (id) => {
          try {
            const v = await this.graphFetch<{ picture?: string }>(`${GRAPH_BASE}/${encodeURIComponent(id)}?fields=picture&access_token=${encodeURIComponent(accessToken)}`);
            if (v?.picture) out.set(id, v.picture);
          } catch (err) {
            failures++;
            lastError = err;
          }
        })
      );
    }
    // Every one failed (bad token, rate limit): let the caller log it rather than look like "no pictures".
    if (ids.length && failures === ids.length && lastError) throw lastError;
    return out;
  }

  /**
   * Poll a video's processing status. Meta transcodes uploads asynchronously
   * — values are "processing" | "ready" | "error". Returns `null` if the
   * field isn't present yet (Meta sometimes 200s before the status row exists).
   *
   * Also returns a thumbnail URL when available (Meta auto-generates one we
   * can use as the ad's poster image).
   */
  async getVideoStatus(
    accessToken: string,
    videoId: string
  ): Promise<{
    status: "processing" | "ready" | "error" | null;
    thumbnailUrl: string | null;
  }> {
    const url = `${GRAPH_BASE}/${videoId}?fields=status,picture&access_token=${encodeURIComponent(accessToken)}`;
    const data = await this.graphFetch<{
      status?: { video_status?: string };
      picture?: string;
    }>(url);
    const raw = data.status?.video_status;
    const status =
      raw === "ready" || raw === "processing" || raw === "error" ? raw : null;
    return { status, thumbnailUrl: data.picture ?? null };
  }

  /**
   * A fresh, full-size poster for a video ad (`video_data.image_url`): the
   * thumbnail Meta marks as preferred, else the largest. Best-effort: null on
   * any error, and callers fall back to the video's `picture` (small).
   */
  async getVideoPoster(accessToken: string, videoId: string): Promise<string | null> {
    try {
      const url = `${GRAPH_BASE}/${encodeURIComponent(videoId)}/thumbnails?fields=uri,is_preferred,width&access_token=${encodeURIComponent(accessToken)}`;
      const data = await this.graphFetch<{ data?: { uri?: string; is_preferred?: boolean; width?: number }[] }>(url);
      const list = (data.data ?? []).filter((t) => typeof t.uri === "string" && t.uri);
      if (!list.length) return null;
      const best = list.find((t) => t.is_preferred) ?? [...list].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
      return best.uri ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Create a Lookalike Custom Audience from an existing seed audience.
   * Meta runs this asynchronously — `delivery_status` will show "pending"
   * for several minutes/hours after creation.
   */
  async createLookalikeAudience(
    accessToken: string,
    adAccountId: string,
    params: {
      name: string;
      seedAudienceId: string;
      countryCode: string;
      ratio?: number; // 1-10, percent of country's population
    }
  ): Promise<{ id: string }> {
    const accountPath = this.accountPath(adAccountId);
    const body = new URLSearchParams({
      name: params.name,
      subtype: "LOOKALIKE",
      origin_audience_id: params.seedAudienceId,
      lookalike_spec: JSON.stringify({
        ratio: (params.ratio ?? 1) / 100,
        country: params.countryCode,
      }),
      access_token: accessToken,
    });
    const created = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/customaudiences`,
      { method: "POST", body }
    );
    return { id: created.id };
  }

  /* ───────────────────────────────── */
  /* Phase 1A — Publishing             */
  /* ───────────────────────────────── */

  /**
   * Create an ad set under an existing campaign. `targeting` is Meta's
   * targeting JSON spec — built by `composeTargeting` from our wizard
   * data.
   */
  async createAdSet(
    accessToken: string,
    adAccountId: string,
    params: {
      name: string;
      campaignId: string;
      objective: MetaObjective;
      targeting: MetaTargeting;
      status?: "ACTIVE" | "PAUSED";
      dailyBudget?: number; // in account currency, e.g. 25.00
      lifetimeBudget?: number;
      startTime?: string;
      endTime?: string;
      promotedPageId?: string;
      /** Required for conversion objectives (Sales / Leads). Resolve it with
       *  `getPixels` before calling — Meta rejects OFFSITE_CONVERSIONS without
       *  a promoted_object naming the pixel. */
      promotedPixelId?: string;
      /** Where the ad sends people (default WEBSITE). */
      destination?: MetaDestination;
    }
  ): Promise<{ id: string }> {
    const accountPath = this.accountPath(adAccountId);
    // Each campaign objective constrains the valid optimization_goal +
    // billing_event + promoted_object combo.
    const opt = this.optimizationFor(params.objective, params.destination);

    // Meta rejects any ad set that doesn't state an Advantage+ audience
    // preference ("Advantage Audience Flag Required", code 100). It has to be
    // an explicit 1 or 0 — there is no server-side default. We choose 0 so the
    // audience the user assembled in the wizard is honoured exactly; letting
    // Meta expand past it would quietly make the targeting step decorative.
    const targeting: MetaTargeting = {
      ...placementsFor(params.destination ?? "WEBSITE", withoutRetiredPlacements(params.targeting)),
      targeting_automation: {
        advantage_audience:
          params.targeting.targeting_automation?.advantage_audience ?? 0,
      },
    };

    const body = new URLSearchParams({
      name: params.name,
      campaign_id: params.campaignId,
      status: params.status ?? "PAUSED",
      billing_event: opt.billingEvent,
      optimization_goal: opt.optimizationGoal,
      bid_strategy: "LOWEST_COST_WITHOUT_CAP",
      targeting: JSON.stringify(targeting),
      access_token: accessToken,
    });
    if (params.dailyBudget !== undefined) {
      body.set("daily_budget", String(Math.round(params.dailyBudget * 100)));
    }
    if (params.lifetimeBudget !== undefined) {
      body.set(
        "lifetime_budget",
        String(Math.round(params.lifetimeBudget * 100))
      );
    }
    if (params.startTime) body.set("start_time", params.startTime);
    if (params.endTime) body.set("end_time", params.endTime);
    if (opt.destinationType) body.set("destination_type", opt.destinationType);

    // promoted_object must match the optimization goal EXACTLY. Sending a
    // page_id to a conversion goal — or omitting the pixel from one — is
    // rejected as a bare "Invalid parameter (code 100)". `optimizationFor`
    // is the single source of truth for which shape applies.
    if (opt.promotedObject === "page" && params.promotedPageId) {
      body.set(
        "promoted_object",
        JSON.stringify({ page_id: params.promotedPageId })
      );
    } else if (opt.promotedObject === "pixel") {
      if (!params.promotedPixelId) {
        throw new Error(
          `createAdSet: ${params.objective} optimizes for conversions and requires promotedPixelId`
        );
      }
      body.set(
        "promoted_object",
        JSON.stringify({
          pixel_id: params.promotedPixelId,
          custom_event_type: opt.pixelEvent ?? "PURCHASE",
        })
      );
    }

    const created = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/adsets`,
      { method: "POST", body }
    );
    return { id: created.id };
  }

  /**
   * Create an ad creative (image, video, OR carousel + copy + link, owned
   * by a Page).
   *
   * Three shapes Meta accepts in `object_story_spec`:
   *   - Image:    `link_data` with `image_hash`
   *   - Video:    `video_data` with `video_id` (+ thumbnail)
   *   - Carousel: `link_data` with `child_attachments` (2-10 cards)
   *
   * Caller passes ONE of `imageHash` | `videoId` | `cards`. Carousel cards
   * each carry their own image_hash + name (headline) + description +
   * link; the top-level `message` and `callToAction` apply across all
   * cards.
   *
   * Video ads also need a thumbnail; if `thumbnailUrl` is omitted we fall
   * back to Meta's auto-generated picture (fetch it via `getVideoStatus`
   * and pass it in for predictable results).
   */
  async createAdCreative(
    accessToken: string,
    adAccountId: string,
    params: {
      name: string;
      pageId: string;
      message: string; // body copy (shared across carousel cards)
      headline?: string;
      description?: string;
      linkUrl: string;
      callToAction?: MetaCallToActionType;
      /** Provide ONE of imageHash | videoId | cards. */
      imageHash?: string;
      videoId?: string;
      cards?: Array<{
        imageHash: string;
        headline?: string;
        description?: string;
        link?: string;
      }>;
      /** Video poster — required by Meta for video ads. */
      thumbnailUrl?: string;
      /** Where the ad sends people (default WEBSITE: a link ad). */
      destination?: MetaDestination;
      /** Page likes only: build it as a plain photo / video post with no button
       *  (the fallback when Meta refuses the Like Page button). */
      plain?: boolean;
      /** Call ads: the number the Call now button dials, "+" and country code. */
      phone?: string;
      /** Instagram DM / profile ads: the Page's Instagram account (see getInstagramAccount). */
      instagramUserId?: string;
      instagramUsername?: string | null;
    }
  ): Promise<{ id: string }> {
    const hasCarousel = (params.cards?.length ?? 0) >= 2;
    if (!params.imageHash && !params.videoId && !hasCarousel) {
      throw new Error(
        "createAdCreative: provide imageHash (image), videoId (video), or cards[] (carousel, 2-10)"
      );
    }
    if (params.cards && (params.cards.length < 2 || params.cards.length > 10)) {
      throw new Error("createAdCreative: carousel needs 2-10 cards");
    }

    const accountPath = this.accountPath(adAccountId);
    const callToAction = params.callToAction
      ? {
          type: params.callToAction,
          value: { link: params.linkUrl },
        }
      : undefined;

    let storySpec: Record<string, unknown>;
    const destination = params.destination ?? "WEBSITE";
    if (destination !== "WEBSITE") {
      if (hasCarousel) throw new Error("createAdCreative: carousels need a website link (WEBSITE destination)");
      storySpec = this.noLinkStorySpec(params, destination);
    } else if (hasCarousel) {
      // Carousel: child_attachments at the top of link_data. Each card
      // can override the ad-level link with its own. Meta requires each
      // card to have a link (it falls back to the parent link_data.link
      // when omitted, but we pass it explicitly for clarity).
      const childAttachments = params.cards!.map((c) => {
        const attachment: Record<string, unknown> = {
          image_hash: c.imageHash,
          link: c.link ?? params.linkUrl,
        };
        if (c.headline) attachment.name = c.headline;
        if (c.description) attachment.description = c.description;
        if (callToAction) attachment.call_to_action = callToAction;
        return attachment;
      });
      const linkData: Record<string, unknown> = {
        message: params.message,
        link: params.linkUrl,
        child_attachments: childAttachments,
        // multi_share_optimized=true lets Meta reorder cards by performance
        // — best-practice default. Users who want a fixed order can override
        // with explicit per-card link/headline differences.
        multi_share_optimized: true,
        multi_share_end_card: true,
      };
      if (callToAction) linkData.call_to_action = callToAction;
      storySpec = { page_id: params.pageId, link_data: linkData };
    } else if (params.videoId) {
      // Video ads use `video_data`. `title` maps to the ad's headline,
      // `message` to the body copy. `image_url` is the poster shown before
      // playback starts — Meta rejects video_data without it.
      const videoData: Record<string, unknown> = {
        video_id: params.videoId,
        message: params.message,
        link_description: params.description ?? undefined,
        title: params.headline ?? undefined,
      };
      if (params.thumbnailUrl) videoData.image_url = params.thumbnailUrl;
      // A video ad carries its website link only inside call_to_action
      // (video_data has no `link`), so never drop it: default to Learn more.
      videoData.call_to_action = callToAction ?? { type: "LEARN_MORE", value: { link: params.linkUrl } };
      storySpec = { page_id: params.pageId, video_data: videoData };
    } else {
      const linkData: Record<string, unknown> = {
        message: params.message,
        link: params.linkUrl,
        image_hash: params.imageHash,
      };
      if (params.headline) linkData.name = params.headline;
      if (params.description) linkData.description = params.description;
      if (callToAction) linkData.call_to_action = callToAction;
      storySpec = { page_id: params.pageId, link_data: linkData };
    }

    const body = new URLSearchParams({
      name: params.name,
      object_story_spec: JSON.stringify(storySpec),
      access_token: accessToken,
    });
    const created = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/adcreatives`,
      { method: "POST", body }
    );
    return { id: created.id };
  }

  /**
   * object_story_spec for an ad with no website link:
   *  - WHATSAPP: a link ad whose link is Meta's WhatsApp send link and whose
   *    button opens a chat (app_destination WHATSAPP); the number is the Page's.
   *  - PAGE_LIKES: a "Like Page" button on the ad (link = the Page), or with
   *    `plain`, a photo / video post with no button.
   *  - ON_POST: a photo / video post (photo_data / video_data), no link.
   *  - MESSENGER: a Send message button that opens a Messenger chat with the Page.
   *  - INSTAGRAM_DIRECT: a Send Instagram message button (instagram_user_id set).
   *  - CALL: a Call now button with the business's number (tel: link).
   *  - INSTAGRAM_PROFILE: a View Instagram profile button to the account's profile.
   */
  private noLinkStorySpec(
    params: {
      pageId: string;
      message: string;
      headline?: string;
      description?: string;
      imageHash?: string;
      videoId?: string;
      thumbnailUrl?: string;
      plain?: boolean;
      phone?: string;
      instagramUserId?: string;
      instagramUsername?: string | null;
    },
    destination: Exclude<MetaDestination, "WEBSITE">
  ): Record<string, unknown> {
    const profile = params.instagramUsername ? `https://www.instagram.com/${params.instagramUsername}` : null;
    let button: Record<string, unknown> | null = null;
    // The link_data link (the ad's tap target besides the button); none for Instagram Direct.
    let link: string | null = `https://www.facebook.com/${params.pageId}`;
    switch (destination) {
      case "WHATSAPP":
        button = { type: "WHATSAPP_MESSAGE", value: { app_destination: "WHATSAPP" } };
        link = WHATSAPP_SEND_LINK;
        break;
      case "MESSENGER":
        button = { type: "MESSAGE_PAGE", value: { app_destination: "MESSENGER" } };
        link = MESSENGER_LINK;
        break;
      case "INSTAGRAM_DIRECT":
        button = { type: "INSTAGRAM_MESSAGE", value: { app_destination: "INSTAGRAM_DIRECT" } };
        link = null;
        break;
      case "CALL":
        if (!params.phone) throw new Error("createAdCreative: a call ad needs a phone number");
        button = { type: "CALL_NOW", value: { link: `tel:${params.phone}` } };
        break;
      case "INSTAGRAM_PROFILE":
        if (!profile) throw new Error("createAdCreative: an Instagram profile ad needs the account's username");
        button = { type: "VIEW_INSTAGRAM_PROFILE", value: { link: profile } };
        link = profile;
        break;
      case "PAGE_LIKES":
        if (!params.plain) button = { type: "LIKE_PAGE", value: { page: params.pageId } };
        break;
      case "ON_POST":
        break;
    }
    if (needsInstagram(destination) && !params.instagramUserId) {
      throw new Error("createAdCreative: this ad runs from an Instagram account; pass instagramUserId");
    }
    const owner: Record<string, unknown> = { page_id: params.pageId };
    if (needsInstagram(destination)) owner.instagram_user_id = params.instagramUserId;

    if (params.videoId) {
      const videoData: Record<string, unknown> = { video_id: params.videoId, message: params.message };
      if (params.headline) videoData.title = params.headline;
      if (params.description && button) videoData.link_description = params.description;
      if (params.thumbnailUrl) videoData.image_url = params.thumbnailUrl;
      if (button) videoData.call_to_action = button;
      return { ...owner, video_data: videoData };
    }
    if (!button) {
      // A photo post: Meta shows it like any Page post, with likes, comments and shares.
      return { ...owner, photo_data: { image_hash: params.imageHash, caption: params.message } };
    }
    const linkData: Record<string, unknown> = {
      message: params.message,
      image_hash: params.imageHash,
      call_to_action: button,
    };
    if (link) linkData.link = link;
    if (params.headline) linkData.name = params.headline;
    if (params.description) linkData.description = params.description;
    return { ...owner, link_data: linkData };
  }

  /**
   * The Instagram account ads from this Page run as (Instagram DM and profile
   * ads need one): the Page's linked business account, else one the ad
   * account can use. Null when there's none (or Meta won't say). Each lookup
   * is tried on its own, so a field this token can't read doesn't hide the rest.
   */
  async getInstagramAccount(accessToken: string, adAccountId: string, pageId: string): Promise<{ id: string; username: string | null } | null> {
    type Ig = { id?: string; username?: string };
    const q = (o: Record<string, string>) => new URLSearchParams({ ...o, access_token: accessToken }).toString();
    for (const field of ["instagram_business_account", "connected_instagram_account"]) {
      try {
        const page = await this.graphFetch<Record<string, Ig | undefined>>(`${GRAPH_BASE}/${encodeURIComponent(pageId)}?${q({ fields: `${field}{id,username}` })}`);
        const ig = page[field];
        if (ig?.id) return { id: ig.id, username: ig.username ?? null };
      } catch {
        /* not readable with this token: try the next */
      }
    }
    try {
      const list = await this.graphFetch<{ data?: Ig[] }>(`${GRAPH_BASE}/${this.accountPath(adAccountId)}/instagram_accounts?${q({ fields: "id,username" })}`);
      const ig = list.data?.find((a) => a.id);
      if (ig?.id) return { id: ig.id, username: ig.username ?? null };
    } catch {
      /* none */
    }
    return null;
  }

  /**
   * Create the ad itself — binds an ad set to an ad creative.
   * Defaults to PAUSED so the user reviews before flipping ACTIVE.
   */
  async createAd(
    accessToken: string,
    adAccountId: string,
    params: {
      name: string;
      adSetId: string;
      creativeId: string;
      status?: "ACTIVE" | "PAUSED";
    }
  ): Promise<{ id: string }> {
    const accountPath = this.accountPath(adAccountId);
    const body = new URLSearchParams({
      name: params.name,
      adset_id: params.adSetId,
      creative: JSON.stringify({ creative_id: params.creativeId }),
      status: params.status ?? "PAUSED",
      access_token: accessToken,
    });
    const created = await this.graphFetch<{ id: string }>(
      `${GRAPH_BASE}/${accountPath}/ads`,
      { method: "POST", body }
    );
    return { id: created.id };
  }

  /* ───────────────────────────────── */
  /* Objective + optimization mapping  */
  /* ───────────────────────────────── */

  /**
   * Map our internal objective string to Meta's new `OUTCOME_*` enum.
   * Meta deprecated their old objective values (CONVERSIONS, BRAND_AWARENESS,
   * etc.) in mid-2023; OUTCOME_* is the only accepted set on Marketing API
   * v18+ for new campaigns.
   */
  mapObjectiveToMeta(objective: string): MetaObjective {
    // Campaigns imported by sync already carry Meta's own enum. Pass those
    // straight through — normalizing them alongside our display labels used to
    // send every one of them to OUTCOME_TRAFFIC.
    const upper = objective.trim().toUpperCase();
    if (
      upper === "OUTCOME_SALES" ||
      upper === "OUTCOME_AWARENESS" ||
      upper === "OUTCOME_TRAFFIC" ||
      upper === "OUTCOME_LEADS" ||
      upper === "OUTCOME_ENGAGEMENT" ||
      upper === "OUTCOME_APP_PROMOTION"
    ) {
      return upper as MetaObjective;
    }

    const k = objective.toLowerCase().replace(/[^a-z]/g, "");
    switch (k) {
      case "conversions":
      case "sales":
      case "catalogsales":
        return "OUTCOME_SALES";
      case "awareness":
      case "brandawareness":
      case "reach":
        return "OUTCOME_AWARENESS";
      case "traffic":
        return "OUTCOME_TRAFFIC";
      case "leads":
      case "leadgeneration":
        return "OUTCOME_LEADS";
      case "engagement":
      case "videoviews":
      case "messages":
        return "OUTCOME_ENGAGEMENT";
      case "apppromotion":
      case "appinstalls":
        return "OUTCOME_APP_PROMOTION";
      default:
        return "OUTCOME_TRAFFIC";
    }
  }

  /**
   * Pick the optimization_goal + billing_event + promoted_object shape for an
   * objective. Every combination here is from Meta's valid-pairs matrix.
   *
   * Two mappings are deliberately NOT the "obvious" ones:
   *
   *   - OUTCOME_LEADS → OFFSITE_CONVERSIONS (not LEAD_GENERATION). Meta only
   *     accepts LEAD_GENERATION when the ad points at an on-Meta Instant Form,
   *     which we don't create. Every lead ad we publish sends traffic to the
   *     advertiser's own site, so the correct pairing is a pixel-optimized
   *     conversion ad with custom_event_type LEAD.
   *   - OUTCOME_APP_PROMOTION → APP_INSTALLS needs a registered app object we
   *     have no way to collect, so `publishable: false` marks it unsupported
   *     (see `isPublishableObjective`) and the UI never offers it.
   */
  optimizationFor(objective: MetaObjective, destination: MetaDestination = "WEBSITE"): MetaOptimizationSpec {
    // Not a website: the destination decides (checked on the test account,
    // Dec 2026: Meta accepts these ad sets under Engagement, and WhatsApp under
    // Sales too, once the Page has a WhatsApp Business account linked).
    if (destination === "WHATSAPP") {
      return { optimizationGoal: "CONVERSATIONS", billingEvent: "IMPRESSIONS", promotedObject: "page", destinationType: "WHATSAPP" };
    }
    if (destination === "PAGE_LIKES") {
      return { optimizationGoal: "PAGE_LIKES", billingEvent: "IMPRESSIONS", promotedObject: "page", destinationType: "ON_PAGE" };
    }
    if (destination === "ON_POST") {
      return { optimizationGoal: "POST_ENGAGEMENT", billingEvent: "IMPRESSIONS", promotedObject: "page", destinationType: "ON_POST" };
    }
    if (destination === "MESSENGER") {
      return { optimizationGoal: "CONVERSATIONS", billingEvent: "IMPRESSIONS", promotedObject: "page", destinationType: "MESSENGER" };
    }
    if (destination === "INSTAGRAM_DIRECT") {
      return { optimizationGoal: "CONVERSATIONS", billingEvent: "IMPRESSIONS", promotedObject: "page", destinationType: "INSTAGRAM_DIRECT" };
    }
    if (destination === "CALL") {
      return { optimizationGoal: "QUALITY_CALL", billingEvent: "IMPRESSIONS", promotedObject: "page", destinationType: "PHONE_CALL" };
    }
    if (destination === "INSTAGRAM_PROFILE") {
      return {
        optimizationGoal: objective === "OUTCOME_ENGAGEMENT" ? "PROFILE_AND_PAGE_ENGAGEMENT" : "PROFILE_VISIT",
        billingEvent: "IMPRESSIONS",
        promotedObject: "page",
        destinationType: "INSTAGRAM_PROFILE",
      };
    }
    switch (objective) {
      case "OUTCOME_SALES":
        return {
          optimizationGoal: "OFFSITE_CONVERSIONS",
          billingEvent: "IMPRESSIONS",
          promotedObject: "pixel",
          pixelEvent: "PURCHASE",
        };
      case "OUTCOME_LEADS":
        return {
          optimizationGoal: "OFFSITE_CONVERSIONS",
          billingEvent: "IMPRESSIONS",
          promotedObject: "pixel",
          pixelEvent: "LEAD",
        };
      case "OUTCOME_AWARENESS":
        return {
          optimizationGoal: "REACH",
          billingEvent: "IMPRESSIONS",
          promotedObject: "none",
        };
      case "OUTCOME_TRAFFIC":
        return {
          optimizationGoal: "LINK_CLICKS",
          billingEvent: "IMPRESSIONS",
          promotedObject: "none",
        };
      case "OUTCOME_ENGAGEMENT":
        return {
          optimizationGoal: "POST_ENGAGEMENT",
          billingEvent: "IMPRESSIONS",
          promotedObject: "page",
        };
      case "OUTCOME_APP_PROMOTION":
        return {
          optimizationGoal: "APP_INSTALLS",
          billingEvent: "IMPRESSIONS",
          promotedObject: "none",
        };
    }
  }

  /**
   * Objectives we can actually publish end-to-end today. App Promotion needs a
   * registered app + store URL that the wizard has no way to collect, so we
   * exclude it rather than let a user reach the last step and fail.
   */
  isPublishableObjective(objective: MetaObjective): boolean {
    return objective !== "OUTCOME_APP_PROMOTION";
  }

  /* ───────────────────────────────── */
  /* Encryption — delegated to shared  */
  /* lib/crypto so Google reuses it.   */
  /* ───────────────────────────────── */

  encryptToken(token: string): string {
    return encryptToken(token);
  }

  decryptToken(encrypted: string): string {
    return decryptToken(encrypted);
  }

  /* ───────────────────────────────── */
  /* Internals                         */
  /* ───────────────────────────────── */

  /**
   * Meta's REST conventions accept either `act_123` or `123` depending on the
   * endpoint; we always normalize to `act_<digits>` for sub-resource calls.
   */
  private accountPath(adAccountId: string): string {
    return adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`;
  }

  /**
   * Single fetch + error-handling wrapper. Throws
   * `Error("Meta API: <message> (code: <code>)")` on any Graph-side problem.
   */
  /**
   * Fetch every page of a Graph API edge, following `paging.next` cursors and
   * concatenating the `data` arrays. Meta caps each page (default 25), so any
   * single-page fetch silently truncates large result sets. Hard cap of 50
   * pages is a runaway guard.
   */
  private async graphFetchAll<TItem>(url: string): Promise<TItem[]> {
    type Page = { data?: TItem[]; paging?: { next?: string } };
    const items: TItem[] = [];
    let next: string | undefined = url;
    let pages = 0;
    while (next && pages < 50) {
      const page: Page = await this.graphFetch<Page>(next);
      if (Array.isArray(page.data)) items.push(...page.data);
      next = page.paging?.next;
      pages++;
    }
    return items;
  }

  private async graphFetch<T>(rawUrl: string, init?: RequestInit): Promise<T> {
    const url = withAppSecretProof(rawUrl, init);
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          accept: "application/json",
          ...(init?.headers ?? {}),
        },
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "network error";
      throw new Error(`Meta API: ${reason} (code: NETWORK)`);
    }

    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(
        `Meta API: invalid JSON response (status: ${res.status})`
      );
    }

    const errResp = parsed as MetaErrorResponse;
    if (errResp.error) {
      const e = errResp.error;
      const code = e.code ?? "unknown";
      // Prefer Meta's human-readable specifics. For code 100 ("Invalid
      // parameter") the bare message is useless — `error_user_msg` names the
      // actual field/reason (e.g. "Your daily budget is too low"). Build the
      // richest message we have so publish failures are debuggable.
      const detail = [e.error_user_title, e.error_user_msg]
        .filter(Boolean)
        .join(": ");
      const base = detail || e.message || "Unknown error";
      const subcode = e.error_subcode ? `/${e.error_subcode}` : "";
      // Carry structured fields so callers can map to a friendly message
      // (see lib/meta-errors.ts) instead of parsing this string.
      const error = new Error(
        `Meta API: ${base} (code: ${code}${subcode})`
      ) as Error & {
        metaCode?: number;
        metaSubcode?: number;
        metaUserMessage?: string;
      };
      if (typeof e.code === "number") error.metaCode = e.code;
      if (typeof e.error_subcode === "number") error.metaSubcode = e.error_subcode;
      error.metaUserMessage = base;
      throw error;
    }
    if (!res.ok) {
      throw new Error(`Meta API: HTTP ${res.status}`);
    }

    return parsed as T;
  }
}

export const metaService = new MetaAdsService();
