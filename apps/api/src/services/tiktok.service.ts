/**
 * TikTok API for Business (Marketing API v1.3) wrapper.
 *
 * Every response is wrapped in `{ code, message, data, request_id }`; any
 * `code !== 0` is a failure. GET endpoints take arrays and objects as JSON
 * strings in the query. The token goes in the `Access-Token` header.
 *
 * Field names follow TikTok's official SDK spec (tiktok/tiktok-business-api-sdk,
 * Feb 2026). Reads are defensive: TikTok adds and renames fields, so anything
 * missing falls back instead of failing the sync.
 */

import { createHash } from "crypto";
import { createOAuthState } from "../lib/oauth-state";

const API = "https://business-api.tiktok.com/open_api/v1.3";
/** Advertiser authorization (TikTok for Business), not the consumer Login Kit. */
const AUTH_URL = "https://business-api.tiktok.com/portal/auth";
const PAGE_SIZE = 1000;
const MAX_PAGES = 50;

export interface TikTokAdvertiser {
  id: string;
  name: string;
  currency: string;
  status: string;
  timezone?: string;
}

/** A campaign from /campaign/get/. */
export interface TikTokCampaign {
  campaign_id: string;
  campaign_name?: string;
  objective_type?: string;
  /** ENABLE | DISABLE: the switch. */
  operation_status?: string;
  /** Delivery state, e.g. CAMPAIGN_STATUS_ENABLE, CAMPAIGN_STATUS_DISABLE, CAMPAIGN_STATUS_DELETE, CAMPAIGN_STATUS_BUDGET_EXCEED. */
  secondary_status?: string;
  budget?: number;
  /** BUDGET_MODE_DAY | BUDGET_MODE_TOTAL | BUDGET_MODE_INFINITE (budget on the ad groups) | BUDGET_MODE_DYNAMIC_DAILY_BUDGET. */
  budget_mode?: string;
  create_time?: string;
  /** Older v1.3 responses. */
  status?: string;
}

/** Which kind of object a change is for. */
export type TikTokLevel = "campaign" | "adgroup" | "ad";

/** An ad group from /adgroup/get/ (or /smart_plus/adgroup/get/). */
export interface TikTokAdGroup {
  adgroup_id: string;
  campaign_id: string;
  adgroup_name?: string;
  operation_status?: string;
  secondary_status?: string;
  budget?: number;
  budget_mode?: string;
  optimization_goal?: string;
  /** Delivery hours: 336 characters, half-hours from Monday 00:00, "1" = runs. Missing = around the clock. */
  dayparting?: string;
  /** "YYYY-MM-DD HH:MM:SS", UTC. */
  schedule_start_time?: string;
  schedule_end_time?: string;
  /** SCHEDULE_START_END | SCHEDULE_FROM_NOW (no end). */
  schedule_type?: string;
  /** Who it reaches: location ids (GeoNames for countries), age groups, GENDER_*. */
  location_ids?: string[];
  age_groups?: string[];
  gender?: string;
}

/** An ad, flattened from /ad/get/ or /smart_plus/ad/get/. */
export interface TikTokAd {
  ad_id: string;
  adgroup_id: string;
  campaign_id: string;
  ad_name?: string;
  operation_status?: string;
  secondary_status?: string;
  /** SINGLE_VIDEO | SINGLE_IMAGE | CAROUSEL_ADS | … */
  ad_format?: string;
  ad_text?: string;
  call_to_action?: string;
  landing_page_url?: string;
  display_name?: string;
  video_id?: string;
  image_ids?: string[];
  /** The name and logo it runs as: CUSTOMIZED_USER, or a TikTok account for a post (Spark Ad). */
  identity_id?: string;
  identity_type?: string;
  /** The post a Spark Ad runs. */
  tiktok_item_id?: string;
}

/** A TikTok post the advertiser may run as a Spark Ad. */
export interface TikTokPost {
  /** The post's id: the ad's tiktok_item_id. */
  itemId: string;
  /** The TikTok account the ad runs as. */
  identityId: string | null;
  /** AUTH_CODE (added with a code), TT_USER or BC_AUTH_TT. */
  identityType: string | null;
  /** The account's @name. */
  accountName: string | null;
  text: string | null;
  /** VIDEO | CAROUSEL. */
  itemType: string;
  authCode: string | null;
  /** Cover image; TikTok's link lasts about an hour. */
  posterUrl: string | null;
  /** The video file, when TikTok shares it; the link expires. */
  videoUrl: string | null;
  authStatus: string | null;
  /** "YYYY-MM-DD HH:MM:SS" UTC: when the ad permission ends. */
  authEnd: string | null;
}

/** A video in the advertiser's TikTok asset library (for ads that don't need a TikTok profile). */
export interface TikTokVideo {
  videoId: string;
  /** TikTok's cover frame; the link lasts a few hours. */
  coverUrl: string | null;
  width: number | null;
  height: number | null;
  /** Seconds. */
  duration: number | null;
  name: string | null;
  /** A link to the video file itself (lasts a few hours): how another ad account or Meta can fetch it. */
  previewUrl?: string | null;
}

/** A TikTok pixel on the advertiser's website (Sales and Leads campaigns learn from it). */
export interface TikTokPixel {
  pixelId: string;
  /** The code in the website's snippet. */
  code: string | null;
  name: string;
  /** The events it's set up to record, as TikTok's optimization events (SHOPPING, FORM…). Empty when TikTok didn't say. */
  events: string[];
}

/** A name and logo an ad shows instead of a TikTok profile (CUSTOMIZED_USER). */
export interface TikTokIdentity {
  identityId: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface TikTokReportRow {
  dimensions: Record<string, string>;
  metrics: Record<string, string>;
}

interface TikTokEnvelope<T> {
  code: number;
  message?: string;
  request_id?: string;
  data: T;
}
type Paged<T> = { list?: T[]; page_info?: { page?: number; total_page?: number; total_number?: number } };

/**
 * Whether Advertix should sync an advertiser. Only a disabled or closed one is
 * off: a new advertiser still in setup or review (business info, payment,
 * STATUS_PENDING_*) reads fine and simply has no campaigns yet.
 */
export function tiktokAdvertiserActive(status: string | undefined): boolean {
  return !/^STATUS_(DISABLE|CONFIRM_FAIL_END)$/.test(status ?? "");
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined);
const first = <T>(v: unknown): T | undefined => (Array.isArray(v) && v.length ? (v[0] as T) : undefined);

class TikTokAdsService {
  private get appId(): string {
    const v = process.env.TIKTOK_APP_ID;
    if (!v) throw new Error("TIKTOK_APP_ID is not configured");
    return v;
  }

  private get appSecret(): string {
    const v = process.env.TIKTOK_APP_SECRET;
    if (!v) throw new Error("TIKTOK_APP_SECRET is not configured");
    return v;
  }

  private get redirectUri(): string {
    const v = process.env.TIKTOK_REDIRECT_URI;
    if (!v) throw new Error("TIKTOK_REDIRECT_URI is not configured");
    return v;
  }

  /* ───────────────────────────────── */
  /* OAuth (advertiser authorization)  */
  /* ───────────────────────────────── */

  /** The advertiser picks the ad accounts to share; permissions are set on the app, not in the URL. */
  getOAuthUrl(userId: string): string {
    const params = new URLSearchParams({
      app_id: this.appId,
      state: createOAuthState(userId, "TIKTOK"),
      redirect_uri: this.redirectUri,
    });
    return `${AUTH_URL}?${params.toString()}`;
  }

  /**
   * The callback's `auth_code` → a token for the advertisers they shared.
   * Advertiser tokens usually don't expire; when TikTok sends an expiry, it's kept.
   */
  async exchangeCodeForToken(authCode: string): Promise<{
    access_token: string;
    refresh_token: string | null;
    advertiser_ids: string[];
    expires_in: number;
  }> {
    const res = await this.tiktokFetch<TikTokEnvelope<Record<string, unknown>>>(`${API}/oauth2/access_token/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, secret: this.appSecret, auth_code: authCode }),
    });
    const d = res.data ?? {};
    const ids = Array.isArray(d.advertiser_ids) ? d.advertiser_ids.map(String).filter(Boolean) : [];
    return {
      access_token: str(d.access_token) ?? "",
      refresh_token: str(d.refresh_token) ?? null,
      advertiser_ids: ids,
      expires_in: num(d.access_token_expire_in) ?? num(d.expires_in) ?? 0,
    };
  }

  /** Every advertiser this token can manage (when the token answer leaves the list out). */
  async getAuthorizedAdvertisers(accessToken: string): Promise<string[]> {
    const params = new URLSearchParams({ app_id: this.appId, secret: this.appSecret });
    const res = await this.tiktokFetch<TikTokEnvelope<{ list?: Array<{ advertiser_id?: unknown }> }>>(`${API}/oauth2/advertiser/get/?${params}`, {
      method: "GET",
      headers: { "Access-Token": accessToken },
    });
    return (res.data?.list ?? []).map((a) => str(a.advertiser_id)).filter((x): x is string => Boolean(x));
  }

  /* ───────────────────────────────── */
  /* Advertisers                       */
  /* ───────────────────────────────── */

  async getAdvertiserInfo(accessToken: string, advertiserIds: string[]): Promise<TikTokAdvertiser[]> {
    const out: TikTokAdvertiser[] = [];
    // TikTok takes up to 100 advertisers a call.
    for (let i = 0; i < advertiserIds.length; i += 100) {
      const params = new URLSearchParams({ advertiser_ids: JSON.stringify(advertiserIds.slice(i, i + 100)) });
      const res = await this.tiktokFetch<TikTokEnvelope<{ list?: Array<Record<string, unknown>> }>>(`${API}/advertiser/info/?${params}`, {
        method: "GET",
        headers: { "Access-Token": accessToken },
      });
      for (const a of res.data?.list ?? []) {
        out.push({
          id: str(a.advertiser_id) ?? str(a.id) ?? "",
          name: str(a.name) ?? "",
          currency: str(a.currency) ?? "USD",
          status: str(a.status) ?? "STATUS_UNKNOWN",
          timezone: str(a.timezone) ?? str(a.display_timezone),
        });
      }
    }
    return out.filter((a) => a.id);
  }

  /* ───────────────────────────────── */
  /* Campaigns, ad groups, ads         */
  /* ───────────────────────────────── */

  async getCampaigns(accessToken: string, advertiserId: string): Promise<TikTokCampaign[]> {
    const rows = await this.getAll<Record<string, unknown>>("/campaign/get/", { advertiser_id: advertiserId }, accessToken);
    return rows
      .map((c) => ({
        campaign_id: str(c.campaign_id) ?? "",
        campaign_name: str(c.campaign_name),
        objective_type: str(c.objective_type),
        operation_status: str(c.operation_status),
        secondary_status: str(c.secondary_status),
        budget: num(c.budget),
        budget_mode: str(c.budget_mode),
        create_time: str(c.create_time),
        status: str(c.status),
      }))
      .filter((c) => c.campaign_id);
  }

  async getAdGroups(accessToken: string, advertiserId: string): Promise<TikTokAdGroup[]> {
    const rows = await this.getAll<Record<string, unknown>>("/adgroup/get/", { advertiser_id: advertiserId }, accessToken);
    return rows.map(adGroupOf).filter((g): g is TikTokAdGroup => g !== null);
  }

  async getAds(accessToken: string, advertiserId: string): Promise<TikTokAd[]> {
    const rows = await this.getAll<Record<string, unknown>>("/ad/get/", { advertiser_id: advertiserId }, accessToken);
    return rows.map(adOf).filter((a): a is TikTokAd => a !== null);
  }

  /** The ads in one ad group, with the name and logo (identity) each runs as. */
  async getAdsOfAdGroup(accessToken: string, advertiserId: string, adgroupId: string): Promise<TikTokAd[]> {
    const rows = await this.getAll<Record<string, unknown>>("/ad/get/", { advertiser_id: advertiserId, filtering: JSON.stringify({ adgroup_ids: [adgroupId] }) }, accessToken);
    return rows.map(adOf).filter((a): a is TikTokAd => a !== null && a.adgroup_id === adgroupId);
  }

  /** Upgraded Smart+ campaigns keep their ad groups and ads behind /smart_plus/ (same ids, nested ad fields). */
  async getSmartPlusAdGroups(accessToken: string, advertiserId: string, campaignIds: string[]): Promise<TikTokAdGroup[]> {
    const out: TikTokAdGroup[] = [];
    for (let i = 0; i < campaignIds.length; i += 100) {
      const rows = await this.getAll<Record<string, unknown>>(
        "/smart_plus/adgroup/get/",
        { advertiser_id: advertiserId, filtering: JSON.stringify({ campaign_ids: campaignIds.slice(i, i + 100) }) },
        accessToken,
        100
      );
      out.push(...rows.map(adGroupOf).filter((g): g is TikTokAdGroup => g !== null));
    }
    return out;
  }

  async getSmartPlusAds(accessToken: string, advertiserId: string, campaignIds: string[]): Promise<TikTokAd[]> {
    const out: TikTokAd[] = [];
    for (let i = 0; i < campaignIds.length; i += 100) {
      const rows = await this.getAll<Record<string, unknown>>(
        "/smart_plus/ad/get/",
        { advertiser_id: advertiserId, filtering: JSON.stringify({ campaign_ids: campaignIds.slice(i, i + 100) }) },
        accessToken,
        100
      );
      for (const a of rows) {
        const ad_id = str(a.smart_plus_ad_id) ?? str(a.ad_id);
        const adgroup_id = str(a.adgroup_id);
        const campaign_id = str(a.campaign_id);
        if (!ad_id || !adgroup_id || !campaign_id) continue;
        // One ad holds several creatives and texts; the first stands for it in previews.
        const creative = first<Record<string, unknown>>(a.creative_list);
        const info = (creative?.creative_info ?? {}) as Record<string, unknown>;
        const video = (info.video_info ?? {}) as Record<string, unknown>;
        const image = first<Record<string, unknown>>(info.image_info);
        out.push({
          ad_id,
          adgroup_id,
          campaign_id,
          ad_name: str(a.ad_name),
          operation_status: str(a.operation_status),
          secondary_status: str(a.secondary_status),
          ad_format: str(info.ad_format),
          ad_text: str(first<Record<string, unknown>>(a.ad_text_list)?.ad_text),
          call_to_action: str(first<Record<string, unknown>>(a.call_to_action_list)?.call_to_action),
          landing_page_url: str(first<Record<string, unknown>>(a.landing_page_url_list)?.landing_page_url),
          video_id: str(video.video_id),
          image_ids: image && str(image.web_uri) ? [str(image.web_uri)!] : [],
          tiktok_item_id: str(info.tiktok_item_id),
        });
      }
    }
    return out;
  }

  /** Cover images for videos (ad previews). Up to 60 ids a call. */
  async getVideoCovers(accessToken: string, advertiserId: string, videoIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < videoIds.length; i += 60) {
      const params = new URLSearchParams({ advertiser_id: advertiserId, video_ids: JSON.stringify(videoIds.slice(i, i + 60)) });
      const res = await this.tiktokFetch<TikTokEnvelope<{ list?: Array<Record<string, unknown>> }>>(`${API}/file/video/ad/info/?${params}`, {
        method: "GET",
        headers: { "Access-Token": accessToken },
      });
      for (const v of res.data?.list ?? []) {
        const id = str(v.video_id);
        const cover = str(v.video_cover_url) ?? str(v.poster_url);
        if (id && cover) out.set(id, cover);
      }
    }
    return out;
  }

  /** Image URLs for image ids (ad previews). Up to 100 ids a call. */
  async getImageUrls(accessToken: string, advertiserId: string, imageIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < imageIds.length; i += 100) {
      const params = new URLSearchParams({ advertiser_id: advertiserId, image_ids: JSON.stringify(imageIds.slice(i, i + 100)) });
      const res = await this.tiktokFetch<TikTokEnvelope<{ list?: Array<Record<string, unknown>> }>>(`${API}/file/image/ad/info/?${params}`, {
        method: "GET",
        headers: { "Access-Token": accessToken },
      });
      for (const v of res.data?.list ?? []) {
        const id = str(v.image_id);
        const url = str(v.image_url);
        if (id && url) out.set(id, url);
      }
    }
    return out;
  }

  /* ───────────────────────────────── */
  /* Reports                           */
  /* ───────────────────────────────── */

  /**
   * The synchronous report (/report/integrated/get/), every page. Days are in
   * the advertiser's time zone. A daily report spans at most 30 days.
   */
  async getReport(
    accessToken: string,
    advertiserId: string,
    q: { level: "AUCTION_CAMPAIGN" | "AUCTION_ADGROUP" | "AUCTION_AD"; dimensions: string[]; metrics: string[]; start: string; end: string }
  ): Promise<TikTokReportRow[]> {
    const rows = await this.getAll<{ dimensions?: Record<string, unknown>; metrics?: Record<string, unknown> }>(
      "/report/integrated/get/",
      {
        advertiser_id: advertiserId,
        report_type: "BASIC",
        data_level: q.level,
        dimensions: JSON.stringify(q.dimensions),
        metrics: JSON.stringify(q.metrics),
        start_date: q.start,
        end_date: q.end,
      },
      accessToken
    );
    const flat = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v)]));
    return rows.map((r) => ({ dimensions: flat(r.dimensions), metrics: flat(r.metrics) }));
  }

  /**
   * Hour-by-hour results per campaign for one day (smart hours, C7). TikTok
   * only allows hourly reports a day at a time; `stat_time_hour` is
   * "YYYY-MM-DD HH:00:00" in the advertiser's time zone.
   */
  async getHourlyMetrics(accessToken: string, advertiserId: string, day: string) {
    const rows = await this.getReport(accessToken, advertiserId, {
      level: "AUCTION_CAMPAIGN",
      dimensions: ["campaign_id", "stat_time_hour"],
      metrics: ["impressions", "clicks", "spend", "conversion"],
      start: day,
      end: day,
    });
    return rows
      .map((row) => {
        const t = row.dimensions.stat_time_hour ?? "";
        return {
          campaignId: row.dimensions.campaign_id ?? "",
          date: t.slice(0, 10),
          hour: Number(t.slice(11, 13)),
          spend: Number(row.metrics.spend || 0),
          impressions: Number(row.metrics.impressions || 0),
          clicks: Number(row.metrics.clicks || 0),
          conversions: Number(row.metrics.conversion || 0),
        };
      })
      .filter((r) => r.campaignId && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.hour >= 0 && r.hour < 24);
  }

  /* ───────────────────────────────── */
  /* Changes (phase 2: manage)         */
  /* ───────────────────────────────── */

  /**
   * Switch a campaign, ad group or ad on (ENABLE) or off (DISABLE), or delete it.
   * Upgraded Smart+ campaigns take the same change on their /smart_plus/ twins.
   */
  async setStatus(
    accessToken: string,
    advertiserId: string,
    level: TikTokLevel,
    id: string,
    status: "ENABLE" | "DISABLE" | "DELETE",
    smartPlus = false
  ): Promise<void> {
    const key = level === "campaign" ? "campaign_ids" : level === "adgroup" ? "adgroup_ids" : smartPlus ? "smart_plus_ad_ids" : "ad_ids";
    await this.post(`${smartPlus ? "/smart_plus" : ""}/${level}/status/update/`, accessToken, { advertiser_id: advertiserId, [key]: [id], operation_status: status });
  }

  /** A campaign's budget (its daily or total amount, in the advertiser's currency) or name. */
  async updateCampaign(accessToken: string, advertiserId: string, campaignId: string, change: { budget?: number; name?: string }, smartPlus = false): Promise<void> {
    await this.post(`${smartPlus ? "/smart_plus" : ""}/campaign/update/`, accessToken, {
      advertiser_id: advertiserId,
      campaign_id: campaignId,
      ...(change.budget !== undefined ? { budget: change.budget } : {}),
      ...(change.name !== undefined ? { campaign_name: change.name } : {}),
    });
  }

  /** One ad group, fresh from TikTok (null if TikTok doesn't have it). */
  async getAdGroup(accessToken: string, advertiserId: string, adgroupId: string, smartPlus = false): Promise<TikTokAdGroup | null> {
    const params = new URLSearchParams({ advertiser_id: advertiserId, filtering: JSON.stringify({ adgroup_ids: [adgroupId] }), page: "1", page_size: "10" });
    const res = await this.tiktokFetch<TikTokEnvelope<Paged<Record<string, unknown>>>>(`${API}${smartPlus ? "/smart_plus" : ""}/adgroup/get/?${params}`, {
      method: "GET",
      headers: { "Access-Token": accessToken },
    });
    const row = (res.data?.list ?? []).find((g) => str(g.adgroup_id) === adgroupId);
    return row ? adGroupOf(row) : null;
  }

  /** Who an ad group reaches (a saved audience, or Undo): locations, age groups and gender. */
  async setAdGroupTargeting(
    accessToken: string,
    advertiserId: string,
    adgroupId: string,
    t: { location_ids: string[]; age_groups: string[]; gender: string },
    smartPlus = false
  ): Promise<void> {
    // Smart+ ad groups keep who they reach in targeting_spec.
    await this.post(`${smartPlus ? "/smart_plus" : ""}/adgroup/update/`, accessToken, { advertiser_id: advertiserId, adgroup_id: adgroupId, ...(smartPlus ? { targeting_spec: t } : t) });
  }

  /** An ad group's delivery hours (smart hours): the 336-character dayparting string. */
  async setAdGroupDayparting(accessToken: string, advertiserId: string, adgroupId: string, dayparting: string, smartPlus = false): Promise<void> {
    await this.post(`${smartPlus ? "/smart_plus" : ""}/adgroup/update/`, accessToken, { advertiser_id: advertiserId, adgroup_id: adgroupId, dayparting });
  }

  /**
   * An ad group's budget or schedule. Times are "YYYY-MM-DD HH:MM:SS" (UTC).
   * No end time → runs from its start with no end (SCHEDULE_FROM_NOW).
   */
  async updateAdGroup(
    accessToken: string,
    advertiserId: string,
    adgroupId: string,
    change: { budget?: number; schedule?: { start: string; end: string | null } },
    smartPlus = false
  ): Promise<void> {
    const s = change.schedule;
    await this.post(`${smartPlus ? "/smart_plus" : ""}/adgroup/update/`, accessToken, {
      advertiser_id: advertiserId,
      adgroup_id: adgroupId,
      ...(change.budget !== undefined ? { budget: change.budget } : {}),
      ...(s
        ? s.end
          ? { schedule_type: "SCHEDULE_START_END", schedule_start_time: s.start, schedule_end_time: s.end }
          : { schedule_type: "SCHEDULE_FROM_NOW", schedule_start_time: s.start }
        : {}),
    });
  }

  /* ───────────────────────────────── */
  /* Spark Ads posts (phase 3)         */
  /* ───────────────────────────────── */

  /**
   * Add a post to the advertiser with the ad authorization code its owner made
   * in the TikTok app. TikTok may take a moment before the post is usable.
   */
  async authorizePost(accessToken: string, advertiserId: string, authCode: string): Promise<void> {
    await this.post("/tt_video/authorize/", accessToken, { advertiser_id: advertiserId, auth_code: authCode });
  }

  /** The post an authorization code is for (also works once it's been added). */
  async getPostByCode(accessToken: string, advertiserId: string, authCode: string): Promise<TikTokPost | null> {
    const params = new URLSearchParams({ advertiser_id: advertiserId, auth_code: authCode });
    const res = await this.tiktokFetch<TikTokEnvelope<Record<string, unknown>>>(`${API}/tt_video/info/?${params}`, {
      method: "GET",
      headers: { "Access-Token": accessToken },
    });
    const d = res.data ?? {};
    // Usually the post itself; some answers wrap it in a list.
    return postOf(first<Record<string, unknown>>(d.list) ?? d);
  }

  /** Posts already authorized for this advertiser, newest first as TikTok lists them. */
  async listPosts(accessToken: string, advertiserId: string): Promise<TikTokPost[]> {
    const rows = await this.getAll<Record<string, unknown>>("/tt_video/list/", { advertiser_id: advertiserId }, accessToken, 50, 4);
    return rows.map(postOf).filter((p): p is TikTokPost => p !== null);
  }

  /* ───────────────────────────────── */
  /* Uploaded videos (no TikTok profile) */
  /* ───────────────────────────────── */

  /** Upload a video file to the advertiser's asset library. */
  async uploadVideoFile(accessToken: string, advertiserId: string, bytes: Buffer, fileName: string, mime: string): Promise<TikTokVideo> {
    const form = new FormData();
    form.append("advertiser_id", advertiserId);
    form.append("upload_type", "UPLOAD_BY_FILE");
    form.append("file_name", uniqueName(fileName, "video"));
    form.append("video_signature", createHash("md5").update(bytes).digest("hex"));
    form.append("video_file", new Blob([new Uint8Array(bytes)], { type: mime || "video/mp4" }), fileName || "video.mp4");
    return this.videoFrom(await this.postForm("/file/video/ad/upload/", accessToken, form), accessToken, advertiserId);
  }

  /** Have TikTok download a video from a public link into the asset library. */
  async uploadVideoByUrl(accessToken: string, advertiserId: string, url: string, fileName: string): Promise<TikTokVideo> {
    const d = await this.postData("/file/video/ad/upload/", accessToken, {
      advertiser_id: advertiserId,
      upload_type: "UPLOAD_BY_URL",
      video_url: url,
      file_name: uniqueName(fileName, "video"),
    }, 300_000);
    return this.videoFrom(d, accessToken, advertiserId);
  }

  /** Videos in the asset library, by id. */
  async getVideos(accessToken: string, advertiserId: string, videoIds: string[]): Promise<TikTokVideo[]> {
    if (!videoIds.length) return [];
    const params = new URLSearchParams({ advertiser_id: advertiserId, video_ids: JSON.stringify(videoIds.slice(0, 60)) });
    const res = await this.tiktokFetch<TikTokEnvelope<{ list?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>>(`${API}/file/video/ad/info/?${params}`, {
      method: "GET",
      headers: { "Access-Token": accessToken },
    });
    const rows = Array.isArray(res.data) ? res.data : res.data?.list ?? [];
    return rows.map(videoOf).filter((v): v is TikTokVideo => v !== null);
  }

  /** Upload an image file (a logo or a cover). */
  async uploadImageFile(accessToken: string, advertiserId: string, bytes: Buffer, fileName: string, mime: string): Promise<{ imageId: string; url: string | null }> {
    const form = new FormData();
    form.append("advertiser_id", advertiserId);
    form.append("upload_type", "UPLOAD_BY_FILE");
    form.append("file_name", uniqueName(fileName, "image"));
    form.append("image_signature", createHash("md5").update(bytes).digest("hex"));
    form.append("image_file", new Blob([new Uint8Array(bytes)], { type: mime || "image/png" }), fileName || "image.png");
    return imageOf(await this.postForm("/file/image/ad/upload/", accessToken, form));
  }

  /** Have TikTok download an image from a link (a video's cover frame). */
  async uploadImageByUrl(accessToken: string, advertiserId: string, url: string, fileName: string): Promise<{ imageId: string; url: string | null }> {
    return imageOf(
      await this.postData("/file/image/ad/upload/", accessToken, {
        advertiser_id: advertiserId,
        upload_type: "UPLOAD_BY_URL",
        image_url: url,
        file_name: uniqueName(fileName, "image"),
      })
    );
  }

  /**
   * A cover image id for a video ad (TikTok asks for one): the video's own
   * cover frame, saved as an image.
   */
  async videoCoverImage(accessToken: string, advertiserId: string, video: Pick<TikTokVideo, "videoId" | "coverUrl">): Promise<{ imageId: string; url: string | null }> {
    let cover = video.coverUrl;
    // A video still processing has no cover yet: ask again for up to ~20 seconds.
    for (let i = 0; !cover && i < 5; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, coverWaitMs));
      cover = (await this.getVideos(accessToken, advertiserId, [video.videoId]))[0]?.coverUrl ?? null;
    }
    if (!cover) throw new Error("TikTok API: the video is still processing, so it has no cover yet (code: NO_COVER)");
    return this.uploadImageByUrl(accessToken, advertiserId, cover, `cover-${video.videoId}`);
  }

  /** The names and logos made for this advertiser (custom identities). */
  async listIdentities(accessToken: string, advertiserId: string): Promise<TikTokIdentity[]> {
    const out: TikTokIdentity[] = [];
    for (let page = 1; page <= 5; page++) {
      const qs = new URLSearchParams({ advertiser_id: advertiserId, identity_type: "CUSTOMIZED_USER", page: String(page), page_size: "100" });
      const res = await this.tiktokFetch<TikTokEnvelope<{ identity_list?: Array<Record<string, unknown>>; list?: Array<Record<string, unknown>>; page_info?: { total_page?: number } }>>(
        `${API}/identity/get/?${qs}`,
        { method: "GET", headers: { "Access-Token": accessToken } }
      );
      for (const r of res.data?.identity_list ?? res.data?.list ?? []) {
        const id = str(r.identity_id);
        const type = str(r.identity_type);
        if (!id || (type && type !== "CUSTOMIZED_USER")) continue;
        out.push({ identityId: id, displayName: str(r.display_name) ?? "Unnamed", avatarUrl: str(r.profile_image) ?? str(r.avatar_icon_url) ?? null });
      }
      if (page >= (res.data?.page_info?.total_page ?? 1)) break;
    }
    return out;
  }

  /** Make a name and logo for ads (the logo is an uploaded square image's id). */
  async createIdentity(accessToken: string, advertiserId: string, displayName: string, imageId: string): Promise<string> {
    const d = await this.postData("/identity/create/", accessToken, { advertiser_id: advertiserId, display_name: displayName, image_uri: imageId });
    const id = str(d.identity_id);
    if (!id) throw new Error("TikTok API: no identity id came back (code: NO_ID)");
    return id;
  }

  /** An upload answer: the video itself, or a list with it. Fills in the cover when the answer had none. */
  private async videoFrom(d: Record<string, unknown> | Array<Record<string, unknown>>, accessToken: string, advertiserId: string): Promise<TikTokVideo> {
    const row = Array.isArray(d) ? d[0] : first<Record<string, unknown>>(d.list) ?? d;
    const v = videoOf(row);
    if (!v) throw new Error("TikTok API: no video id came back (code: NO_ID)");
    if (!v.coverUrl) {
      const again = (await this.getVideos(accessToken, advertiserId, [v.videoId]).catch(() => []))[0];
      if (again) return { ...again, name: again.name ?? v.name };
    }
    return v;
  }

  /* ───────────────────────────────── */
  /* Create (phase 3: publish)         */
  /* ───────────────────────────────── */

  async createCampaign(accessToken: string, body: Record<string, unknown>): Promise<string> {
    const d = await this.postData("/campaign/create/", accessToken, body);
    const id = str(d.campaign_id) ?? str(first(d.campaign_ids));
    if (!id) throw new Error("TikTok API: no campaign id came back (code: NO_ID)");
    return id;
  }

  async createAdGroup(accessToken: string, body: Record<string, unknown>): Promise<string> {
    const d = await this.postData("/adgroup/create/", accessToken, body);
    const id = str(d.adgroup_id) ?? str(first(d.adgroup_ids));
    if (!id) throw new Error("TikTok API: no ad group id came back (code: NO_ID)");
    return id;
  }

  async createAd(accessToken: string, body: Record<string, unknown>): Promise<string> {
    const d = await this.postData("/ad/create/", accessToken, body);
    const id = str(first(d.ad_ids)) ?? str(d.ad_id) ?? str(first<Record<string, unknown>>(d.creatives)?.ad_id);
    if (!id) throw new Error("TikTok API: no ad id came back (code: NO_ID)");
    return id;
  }

  /*
   * Upgraded Smart+ (Sales and Leads from 2027): the same three levels under
   * /smart_plus/. The campaign and ad group take a request_id, which TikTok
   * uses to spot a repeated create.
   */

  async createSmartPlusCampaign(accessToken: string, body: Record<string, unknown>): Promise<string> {
    const d = await this.postData("/smart_plus/campaign/create/", accessToken, { request_id: requestId(), ...body });
    const id = str(d.campaign_id);
    if (!id) throw new Error("TikTok API: no campaign id came back (code: NO_ID)");
    return id;
  }

  async createSmartPlusAdGroup(accessToken: string, body: Record<string, unknown>): Promise<string> {
    const d = await this.postData("/smart_plus/adgroup/create/", accessToken, { request_id: requestId(), ...body });
    const id = str(d.adgroup_id);
    if (!id) throw new Error("TikTok API: no ad group id came back (code: NO_ID)");
    return id;
  }

  async createSmartPlusAd(accessToken: string, body: Record<string, unknown>): Promise<string> {
    const d = await this.postData("/smart_plus/ad/create/", accessToken, body);
    const id = str(d.smart_plus_ad_id) ?? str(d.ad_id);
    if (!id) throw new Error("TikTok API: no ad id came back (code: NO_ID)");
    return id;
  }

  /** The advertiser's pixels and the events each records (first 100). */
  async listPixels(accessToken: string, advertiserId: string): Promise<TikTokPixel[]> {
    const qs = new URLSearchParams({ advertiser_id: advertiserId, page: "1", page_size: "20" });
    const out: TikTokPixel[] = [];
    for (let page = 1; page <= 5; page++) {
      qs.set("page", String(page));
      const res = await this.tiktokFetch<TikTokEnvelope<{ pixels?: Array<Record<string, unknown>>; list?: Array<Record<string, unknown>>; page_info?: { total_page?: number } }>>(
        `${API}/pixel/list/?${qs}`,
        { method: "GET", headers: { "Access-Token": accessToken } }
      );
      for (const p of res.data?.pixels ?? res.data?.list ?? []) {
        const pixelId = str(p.pixel_id);
        if (!pixelId) continue;
        const events = Array.isArray(p.events) ? (p.events as Array<Record<string, unknown>>) : [];
        out.push({
          pixelId,
          code: str(p.pixel_code) ?? null,
          name: str(p.pixel_name) ?? str(p.name) ?? `Pixel ${pixelId}`,
          events: [...new Set(events.map((e) => str(e.optimization_event) ?? str(e.event_type) ?? str(e.type)).filter((e): e is string => !!e))],
        });
      }
      if (page >= (res.data?.page_info?.total_page ?? 1)) break;
    }
    return out;
  }

  private async post(path: string, accessToken: string, body: Record<string, unknown>): Promise<void> {
    await this.postData(path, accessToken, body);
  }

  private async postData(path: string, accessToken: string, body: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    const res = await this.tiktokFetch<TikTokEnvelope<Record<string, unknown> | null>>(
      `${API}${path}`,
      {
        method: "POST",
        headers: { "Access-Token": accessToken, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      timeoutMs
    );
    return res.data && typeof res.data === "object" ? res.data : {};
  }

  /** A multipart upload (the browser-picked file goes on to TikTok). Big files get 10 minutes. */
  private async postForm(path: string, accessToken: string, form: FormData): Promise<Record<string, unknown>> {
    const res = await this.tiktokFetch<TikTokEnvelope<Record<string, unknown> | null>>(`${API}${path}`, { method: "POST", headers: { "Access-Token": accessToken }, body: form }, 600_000);
    return res.data && typeof res.data === "object" ? res.data : {};
  }

  /* ───────────────────────────────── */
  /* Internals                         */
  /* ───────────────────────────────── */

  /** Every page of a list endpoint (`data.list` + `data.page_info.total_page`). */
  private async getAll<T>(path: string, params: Record<string, string>, accessToken: string, pageSize = PAGE_SIZE, maxPages = MAX_PAGES): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const qs = new URLSearchParams({ ...params, page: String(page), page_size: String(pageSize) });
      const res = await this.tiktokFetch<TikTokEnvelope<Paged<T>>>(`${API}${path}?${qs}`, { method: "GET", headers: { "Access-Token": accessToken } });
      out.push(...(res.data?.list ?? []));
      const total = res.data?.page_info?.total_page ?? 1;
      if (page >= total) break;
    }
    return out;
  }

  private async tiktokFetch<T extends TikTokEnvelope<unknown>>(url: string, init: RequestInit, timeoutMs = 60_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "network error";
      throw new Error(`TikTok API: ${reason} (code: NETWORK)`);
    }

    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`TikTok API: invalid JSON response (status: ${res.status})`);
    }

    const env = parsed as TikTokEnvelope<unknown>;
    if (env.code !== 0) {
      const err = new Error(`TikTok API: ${env.message ?? "Unknown error"} (code: ${env.code ?? res.status})`) as Error & { httpStatus?: number; tiktokCode?: number };
      err.httpStatus = res.status;
      err.tiktokCode = env.code;
      throw err;
    }
    if (!res.ok) throw new Error(`TikTok API: HTTP ${res.status}`);
    return parsed as T;
  }
}

/** A post from /tt_video/info/ or /tt_video/list/ (item_info, user_info, video_info, auth_info). */
function postOf(p: Record<string, unknown> | undefined): TikTokPost | null {
  if (!p) return null;
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const item = obj(p.item_info);
  const user = obj(p.user_info);
  const video = obj(p.video_info);
  const auth = obj(p.auth_info);
  const itemId = str(item.item_id) ?? str(p.item_id);
  if (!itemId) return null;
  return {
    itemId,
    identityId: str(user.identity_id) ?? str(p.identity_id) ?? null,
    identityType: str(user.identity_type) ?? str(p.identity_type) ?? null,
    accountName: str(user.tiktok_name) ?? str(user.display_name) ?? null,
    text: str(item.text) ?? null,
    itemType: str(item.item_type) ?? "VIDEO",
    authCode: str(item.auth_code) ?? null,
    posterUrl: str(video.poster_url) ?? str(video.video_cover_url) ?? null,
    videoUrl: str(video.preview_url) ?? str(video.url) ?? null,
    authStatus: str(auth.ad_auth_status) ?? null,
    authEnd: str(auth.auth_end_time) ?? null,
  };
}

/** Pause between cover checks while a video processes (tests set it to 0). */
let coverWaitMs = 4000;
export function setCoverWaitMs(ms: number) {
  coverWaitMs = ms;
}

/**
 * TikTok wants a file name that isn't already in the asset library, at most
 * 100 characters: the name picked, plus a time stamp.
 */
function uniqueName(name: string, fallback: string): string {
  const base = (name || fallback).replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[^\p{L}\p{N} ._-]+/gu, " ").trim().slice(0, 70) || fallback;
  return `${base} ${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** A numeric id for one create call (Smart+ wants one so a repeated call isn't made twice). */
function requestId(): string {
  return `${Date.now()}${Math.floor(Math.random() * 10_000)
    .toString()
    .padStart(4, "0")}`;
}

/** An ad row from /ad/get/. */
function adOf(a: Record<string, unknown>): TikTokAd | null {
  const ad_id = str(a.ad_id);
  const adgroup_id = str(a.adgroup_id);
  const campaign_id = str(a.campaign_id);
  if (!ad_id || !adgroup_id || !campaign_id) return null;
  return {
    ad_id,
    adgroup_id,
    campaign_id,
    ad_name: str(a.ad_name),
    operation_status: str(a.operation_status),
    secondary_status: str(a.secondary_status),
    ad_format: str(a.ad_format),
    ad_text: str(a.ad_text),
    call_to_action: str(a.call_to_action),
    landing_page_url: str(a.landing_page_url),
    display_name: str(a.display_name),
    video_id: str(a.video_id),
    image_ids: Array.isArray(a.image_ids) ? a.image_ids.map(String).filter(Boolean) : [],
    identity_id: str(a.identity_id),
    identity_type: str(a.identity_type),
    tiktok_item_id: str(a.tiktok_item_id),
  };
}

/** A video row from an upload or /file/video/ad/info/. */
function videoOf(v: Record<string, unknown> | undefined): TikTokVideo | null {
  const id = v ? str(v.video_id) : undefined;
  if (!v || !id) return null;
  return {
    videoId: id,
    coverUrl: str(v.video_cover_url) ?? str(v.poster_url) ?? null,
    width: num(v.width) ?? null,
    height: num(v.height) ?? null,
    duration: num(v.duration) ?? null,
    name: str(v.file_name) ?? null,
    previewUrl: str(v.preview_url) ?? null,
  };
}

function imageOf(d: Record<string, unknown> | Array<Record<string, unknown>>): { imageId: string; url: string | null } {
  const row = Array.isArray(d) ? d[0] : first<Record<string, unknown>>(d.list) ?? d;
  const imageId = row ? str(row.image_id) ?? str(row.id) : undefined;
  if (!imageId) throw new Error("TikTok API: no image id came back (code: NO_ID)");
  return { imageId, url: str(row!.image_url) ?? null };
}

function adGroupOf(g: Record<string, unknown>): TikTokAdGroup | null {
  const adgroup_id = str(g.adgroup_id);
  const campaign_id = str(g.campaign_id);
  if (!adgroup_id || !campaign_id) return null;
  // Smart+ ad groups keep who they reach in targeting_spec.
  const spec = g.targeting_spec && typeof g.targeting_spec === "object" ? (g.targeting_spec as Record<string, unknown>) : null;
  if (spec) g = { ...g, location_ids: g.location_ids ?? spec.location_ids, age_groups: g.age_groups ?? spec.age_groups, gender: g.gender ?? spec.gender };
  return {
    adgroup_id,
    campaign_id,
    adgroup_name: str(g.adgroup_name),
    operation_status: str(g.operation_status),
    secondary_status: str(g.secondary_status),
    budget: num(g.budget),
    budget_mode: str(g.budget_mode),
    optimization_goal: str(g.optimization_goal),
    dayparting: str(g.dayparting),
    schedule_start_time: str(g.schedule_start_time),
    schedule_end_time: str(g.schedule_end_time),
    schedule_type: str(g.schedule_type),
    location_ids: Array.isArray(g.location_ids) ? g.location_ids.map((x) => String(x)) : undefined,
    age_groups: Array.isArray(g.age_groups) ? g.age_groups.filter((x): x is string => typeof x === "string") : undefined,
    gender: str(g.gender),
  };
}

export const tiktokService = new TikTokAdsService();
