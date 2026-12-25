/**
 * Publish a TikTok draft (phase 3): one campaign, one ad group and one ad,
 * the way the wizard builds it. The ad is either
 *   - a Spark Ad: an existing TikTok post its owner allowed for ads (an ad
 *     authorization code), or
 *   - an uploaded video: a video in the advertiser's asset library, shown
 *     with a name and logo (a custom identity), for advertisers without a
 *     TikTok profile. The wizard uploads the video and its cover first.
 *
 * Everything is created with the campaign switched off; Launch (or "Publish
 * and start") switches the campaign on. Any failure deletes what was created,
 * so nothing is left half-built on TikTok.
 *
 * Budgets live on the ad group (TikTok's ad group minimum is lower than its
 * campaign minimum); the campaign keeps BUDGET_MODE_INFINITE and our row
 * stores the ad group as `externalAdSetId`, so budget changes go there.
 *
 * Goals in v1: Traffic, Awareness (REACH) and Video views. Sales and Leads
 * need Smart+ on TikTok from 2027 and come later.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { decryptToken } from "../lib/crypto";
import { tiktokSchedule } from "../lib/schedule-time";
import { tiktokLocationIds } from "../lib/tiktok-geo";
import { tiktokService } from "./tiktok.service";
import type { CampaignWithAccount } from "./campaign-actions.service";

export interface TikTokPublishPayload {
  /** ISO country codes. */
  countries?: unknown;
  /** AGE_18_24 … AGE_55_100; empty = everyone 18+. */
  ages?: unknown;
  gender?: unknown;
  post?: {
    itemId?: unknown;
    identityId?: unknown;
    identityType?: unknown;
    text?: unknown;
    posterUrl?: unknown;
    accountName?: unknown;
  };
  /** "video": an uploaded video with a name and logo; otherwise a post. */
  kind?: unknown;
  video?: {
    videoId?: unknown;
    /** The cover image TikTok asks for with a video. */
    coverImageId?: unknown;
    coverUrl?: unknown;
    name?: unknown;
  };
  identity?: { identityId?: unknown; displayName?: unknown; avatarUrl?: unknown };
  /** The ad's text for an uploaded video (a post shows its own caption). */
  adText?: unknown;
  callToAction?: unknown;
  landingUrl?: unknown;
}

/** TikTok's longest ad text. */
export const TIKTOK_AD_TEXT_MAX = 100;

/** A refusal before or during publishing, in plain words. */
export class TikTokPublishError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The wizard step where it gets fixed. */
    public fixStep: "audience" | "ads" | "budget" | "goal" | null = null,
    public detail?: string,
    /** Which call failed. */
    public step?: string,
    /** A short heading (the wizard says "TikTok error" without one). */
    public title?: string,
    /** Where it gets fixed outside Advertix, e.g. TikTok's payment page. */
    public action?: { label: string; url: string }
  ) {
    super(message);
    this.name = "TikTokPublishError";
  }
}

export const TIKTOK_AGES = ["AGE_18_24", "AGE_25_34", "AGE_35_44", "AGE_45_54", "AGE_55_100"] as const;
export const TIKTOK_CTAS = ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "CONTACT_US", "ORDER_NOW", "BOOK_NOW", "DOWNLOAD", "APPLY_NOW", "GET_QUOTE", "SUBSCRIBE", "WATCH_NOW", "VISIT_STORE"] as const;

type Objective = "TRAFFIC" | "REACH" | "VIDEO_VIEWS";
/** Our goal (the wizard's words, or TikTok's) → TikTok's objective. */
export function tiktokObjective(goal: string): Objective | null {
  const g = goal.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (g === "traffic") return "TRAFFIC";
  if (g === "awareness" || g === "reach") return "REACH";
  if (g === "video views" || g === "video view" || g === "video") return "VIDEO_VIEWS";
  return null;
}

/**
 * What the ad group is optimized and charged for, best first. TikTok has
 * changed these over time, so a refusal naming the goal or billing moves to
 * the next pair.
 */
const GOAL_PAIRS: Record<Objective, Array<{ optimization_goal: string; billing_event: string }>> = {
  REACH: [{ optimization_goal: "REACH", billing_event: "CPM" }],
  TRAFFIC: [
    { optimization_goal: "CLICK", billing_event: "CPC" },
    { optimization_goal: "TRAFFIC_LANDING_PAGE_VIEW", billing_event: "OCPM" },
  ],
  VIDEO_VIEWS: [
    { optimization_goal: "ENGAGED_VIEW", billing_event: "CPV" },
    { optimization_goal: "VIDEO_VIEW", billing_event: "CPV" },
  ],
};

/** The smallest daily ad group budget TikTok takes, in US dollars. */
export const TIKTOK_MIN_DAILY_USD = 20;

const text = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function validUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.includes(".") && !u.hostname.endsWith(".");
  } catch {
    return false;
  }
}

/** The reason TikTok gave, without our "TikTok API:" wrapper and code. */
const reasonOf = (raw: string) => raw.replace(/^TikTok API:\s*/, "").replace(/\s*\((code|status): [^)]*\)\s*$/, "").trim().replace(/\.$/, "");

/** Check everything TikTok would refuse, before creating anything. */
export function checkTikTokPublish(c: CampaignWithAccount, p: TikTokPublishPayload) {
  if (c.platform !== "TIKTOK") throw new TikTokPublishError(400, "This isn't a TikTok campaign.");
  if (c.externalId) throw new TikTokPublishError(409, "This campaign is already on TikTok. Use Launch or Pause to control it.");
  if (!c.adAccount.isActive) throw new TikTokPublishError(409, "The TikTok account is disconnected. Reconnect it in Connections.");

  const objective = tiktokObjective(c.objective);
  if (!objective) {
    throw new TikTokPublishError(
      400,
      "TikTok campaigns from Advertix can be Traffic, Awareness or Video views for now. Sales and Leads come later (TikTok runs them as Smart+). Pick one of those goals, or make this campaign in TikTok Ads Manager.",
      "goal"
    );
  }

  const budget = Number(c.budget) || 0;
  if (budget <= 0) throw new TikTokPublishError(400, "This campaign has no budget. Add a daily or total budget and publish again.", "budget");
  if (c.budgetType === "LIFETIME" && !c.endDate) {
    throw new TikTokPublishError(400, "A total budget needs an end date so TikTok knows how to pace it. Add one, or use a daily budget.", "budget");
  }
  if (c.budgetType === "DAILY" && (c.adAccount.currency ?? "USD").toUpperCase() === "USD" && budget < TIKTOK_MIN_DAILY_USD) {
    throw new TikTokPublishError(400, `TikTok's smallest daily budget is $${TIKTOK_MIN_DAILY_USD}. Raise the budget and publish again.`, "budget");
  }

  const countries = Array.isArray(p.countries) ? p.countries.filter((x): x is string => typeof x === "string") : [];
  const locationIds = tiktokLocationIds(countries);
  if (!locationIds.length) throw new TikTokPublishError(400, "Pick at least one country in the Audience step.", "audience");
  const ages = Array.isArray(p.ages) ? [...new Set(p.ages.filter((a): a is string => typeof a === "string" && (TIKTOK_AGES as readonly string[]).includes(a)))] : [];
  const gender = p.gender === "FEMALE" ? "GENDER_FEMALE" : p.gender === "MALE" ? "GENDER_MALE" : "GENDER_UNLIMITED";

  const isVideo = p.kind === "video";
  let post: { itemId: string; identityId: string; identityType: string; text?: string; posterUrl?: string; accountName?: string } | null = null;
  let video: { videoId: string; coverImageId?: string; coverUrl?: string; name?: string; identityId: string; displayName?: string; avatarUrl?: string; adText: string } | null = null;
  if (isVideo) {
    const vid = p.video ?? {};
    const videoId = text(vid.videoId, 128);
    if (!videoId || !/^[A-Za-z0-9_-]+$/.test(videoId)) throw new TikTokPublishError(400, "Upload the video this ad runs in the Ads step.", "ads");
    const ident = p.identity ?? {};
    const identityId = text(ident.identityId, 128);
    if (!identityId) throw new TikTokPublishError(400, "Add the name and logo the ad shows in the Ads step.", "ads");
    const adText = typeof p.adText === "string" ? p.adText.trim().replace(/\s+/g, " ") : "";
    if (!adText) throw new TikTokPublishError(400, "Write the ad's text in the Ads step.", "ads");
    if (adText.length > TIKTOK_AD_TEXT_MAX) throw new TikTokPublishError(400, `The ad's text is over ${TIKTOK_AD_TEXT_MAX} characters. Shorten it in the Ads step.`, "ads");
    const coverImageId = text(vid.coverImageId, 256);
    video = {
      videoId,
      ...(coverImageId ? { coverImageId } : {}),
      coverUrl: text(vid.coverUrl, 2000),
      name: text(vid.name, 200),
      identityId,
      displayName: text(ident.displayName, 100),
      avatarUrl: text(ident.avatarUrl, 2000),
      adText,
    };
  } else {
    const pp = p.post ?? {};
    const itemId = text(pp.itemId, 64);
    const identityId = text(pp.identityId, 128);
    if (!itemId || !identityId || !/^\d+$/.test(itemId)) {
      throw new TikTokPublishError(400, "Pick the TikTok post this ad runs in the Ads step.", "ads");
    }
    const identityType = (["AUTH_CODE", "TT_USER", "BC_AUTH_TT"] as const).find((t) => t === pp.identityType) ?? "AUTH_CODE";
    post = { itemId, identityId, identityType, text: text(pp.text, 2200), posterUrl: text(pp.posterUrl, 2000), accountName: text(pp.accountName, 100) };
  }

  const landingUrl = text(p.landingUrl, 1000);
  if (objective === "TRAFFIC" && !landingUrl) throw new TikTokPublishError(400, "Add the website people go to when they tap the ad.", "ads");
  // An uploaded video has no TikTok profile to send people to, so its button needs a website.
  if (isVideo && !landingUrl) throw new TikTokPublishError(400, "Add the website people go to when they tap the ad's button.", "ads");
  if (landingUrl && !validUrl(landingUrl)) {
    throw new TikTokPublishError(400, "The website address isn't valid. Use a full address starting with https://, for example https://yoursite.com/offer", "ads");
  }
  const callToAction = (TIKTOK_CTAS as readonly string[]).includes(String(p.callToAction)) ? String(p.callToAction) : "LEARN_MORE";

  return {
    objective,
    budget,
    locationIds,
    countries: countries.map((x) => x.toUpperCase()),
    ages,
    gender,
    post,
    video,
    landingUrl,
    callToAction: landingUrl ? callToAction : undefined,
  };
}

const STEP_WORDS: Record<string, string> = {
  "prepare video": "getting the video's cover ready",
  "create campaign": "creating the campaign",
  "create ad group": "creating the ad group",
  "create ad": "creating the ad",
};

/** Publish the draft. Returns the TikTok ids; throws TikTokPublishError. */
export async function publishToTikTok(c: CampaignWithAccount, payload: TikTokPublishPayload, now = new Date()) {
  const v = checkTikTokPublish(c, payload);
  const token = decryptToken(c.adAccount.accessToken);
  const adv = c.adAccount.accountId;
  let step = "prepare video";
  let campaignId: string | null = null;

  try {
    // TikTok asks for a cover image with a video; the wizard normally made it when uploading.
    if (v.video && !v.video.coverImageId) {
      const cover = await tiktokService.videoCoverImage(token, adv, { videoId: v.video.videoId, coverUrl: null });
      v.video.coverImageId = cover.imageId;
      v.video.coverUrl = v.video.coverUrl ?? cover.url ?? undefined;
    }

    step = "create campaign";
    campaignId = await tiktokService.createCampaign(token, {
      advertiser_id: adv,
      campaign_name: c.name.slice(0, 512),
      objective_type: v.objective,
      budget_mode: "BUDGET_MODE_INFINITE",
      operation_status: "DISABLE",
    });

    step = "create ad group";
    let schedule = tiktokSchedule(c.startDate, c.endDate, c.adAccount.timezone, now);
    // An exact start time that has passed: start soon instead (TikTok refuses a past start).
    if (new Date(`${schedule.start.replace(" ", "T")}Z`).getTime() < now.getTime()) schedule = tiktokSchedule(null, c.endDate, c.adAccount.timezone, now);
    const base: Record<string, unknown> = {
      advertiser_id: adv,
      campaign_id: campaignId,
      adgroup_name: `${c.name} — Ad group`.slice(0, 512),
      placement_type: "PLACEMENT_TYPE_NORMAL",
      placements: ["PLACEMENT_TIKTOK"],
      location_ids: v.locationIds,
      ...(v.ages.length && v.ages.length < TIKTOK_AGES.length ? { age_groups: v.ages } : {}),
      gender: v.gender,
      budget_mode: c.budgetType === "LIFETIME" ? "BUDGET_MODE_TOTAL" : "BUDGET_MODE_DAY",
      budget: v.budget,
      ...(schedule.end
        ? { schedule_type: "SCHEDULE_START_END", schedule_start_time: schedule.start, schedule_end_time: schedule.end }
        : { schedule_type: "SCHEDULE_FROM_NOW", schedule_start_time: schedule.start }),
      bid_type: "BID_TYPE_NO_BID",
      pacing: "PACING_MODE_SMOOTH",
      ...(v.objective === "TRAFFIC" ? { promotion_type: "WEBSITE" } : {}),
      operation_status: "ENABLE",
    };
    const adGroup = await createAdGroupWithFallbacks(token, base, v.objective);

    step = "create ad";
    const creative: Record<string, unknown> = v.video
      ? {
          ad_name: `${c.name} — Ad`.slice(0, 512),
          identity_type: "CUSTOMIZED_USER",
          identity_id: v.video.identityId,
          ad_format: "SINGLE_VIDEO",
          video_id: v.video.videoId,
          image_ids: [v.video.coverImageId],
          ad_text: v.video.adText,
          ...(v.landingUrl ? { landing_page_url: v.landingUrl, call_to_action: v.callToAction } : {}),
          operation_status: "ENABLE",
        }
      : {
          ad_name: `${c.name} — Ad`.slice(0, 512),
          identity_type: v.post!.identityType,
          identity_id: v.post!.identityId,
          tiktok_item_id: v.post!.itemId,
          ad_format: "SINGLE_VIDEO",
          ...(v.landingUrl ? { landing_page_url: v.landingUrl, call_to_action: v.callToAction } : {}),
          operation_status: "ENABLE",
        };
    let adId: string;
    try {
      adId = await tiktokService.createAd(token, { advertiser_id: adv, adgroup_id: adGroup.id, creatives: [creative] });
    } catch (err) {
      // A Spark Ad shows the post's own caption; some accounts still want ad_text.
      const said = err instanceof Error ? err.message : "";
      if (v.video || !/ad_?text/i.test(said)) throw err;
      const caption = (v.post!.text ?? c.name).slice(0, 100);
      adId = await tiktokService.createAd(token, { advertiser_id: adv, adgroup_id: adGroup.id, creatives: [{ ...creative, ad_text: caption }] });
    }

    return { campaignId, adGroupId: adGroup.id, adId, optimizationGoal: adGroup.goal, schedule, v };
  } catch (err) {
    if (campaignId) {
      // Deleting the campaign takes its ad group and ad with it.
      await tiktokService.setStatus(token, adv, "campaign", campaignId, "DELETE").catch((e) => {
        console.error(`[tiktok-publish] rollback of campaign ${campaignId} failed: ${e instanceof Error ? e.message : e}`);
      });
    }
    throw publishError(err, step, Boolean(campaignId), adv);
  }
}

/** Try the goal/billing pairs in order; also adds what TikTok says is missing (frequency cap, promotion type). */
async function createAdGroupWithFallbacks(token: string, base: Record<string, unknown>, objective: Objective): Promise<{ id: string; goal: string }> {
  const pairs = GOAL_PAIRS[objective];
  let body = { ...base };
  let i = 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const pair = pairs[Math.min(i, pairs.length - 1)];
    try {
      const id = await tiktokService.createAdGroup(token, { ...body, ...pair });
      return { id, goal: pair.optimization_goal };
    } catch (err) {
      lastErr = err;
      const said = err instanceof Error ? err.message : "";
      if (/\(code: NETWORK\)/.test(said)) throw err;
      if (/frequency/i.test(said) && body.frequency === undefined) {
        body = { ...body, frequency: 3, frequency_schedule: 7 };
        continue;
      }
      if (/promotion.?type/i.test(said) && body.promotion_type === undefined) {
        body = { ...body, promotion_type: "WEBSITE" };
        continue;
      }
      if (/optimi[sz]ation|billing|bid/i.test(said) && i < pairs.length - 1) {
        i++;
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function publishError(err: unknown, step: string, createdSomething: boolean, advertiserId: string): TikTokPublishError {
  if (err instanceof TikTokPublishError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const doing = STEP_WORDS[step] ?? "publishing";
  const left = createdSomething ? "What was made on TikTok was removed" : "Nothing was made on TikTok";
  if (/\(code: NO_COVER\)/.test(raw)) return new TikTokPublishError(502, `TikTok is still processing the video. ${left}. Try again in a minute.`, null, raw, step);
  if (/\(code: NETWORK\)/.test(raw)) return new TikTokPublishError(502, `TikTok didn't respond while Advertix was ${doing}. ${left}, so it's safe to try again.`, null, raw, step);
  const said = reasonOf(raw);
  // No payment method, or an unpaid balance: fixed in TikTok Ads Manager, not in Advertix.
  if (/payment|billing|balance|insufficient|top.?up|prepaid/i.test(said)) {
    return new TikTokPublishError(
      409,
      `TikTok won't create campaigns on this ad account until its billing is set up: "${said}". Add a payment method (or pay the outstanding balance) in TikTok Ads Manager, under Payment, then publish again. ${left}.`,
      null,
      raw,
      step,
      "Set up billing on TikTok",
      { label: "Open TikTok billing", url: `https://ads.tiktok.com/i18n/account/payment?aadvid=${encodeURIComponent(advertiserId)}` }
    );
  }
  if (/access.?token|no permission|not authori[sz]ed/i.test(said)) {
    return new TikTokPublishError(409, `Advertix lost access to this TikTok account. Reconnect it in Connections and publish again. ${left}.`, null, raw, step);
  }
  if (/too many|too frequent|rate.?limit|\bqps\b/i.test(said)) return new TikTokPublishError(502, `TikTok is busy right now. ${left}. Try again in a minute.`, null, raw, step);
  const lower = said.toLowerCase();
  const fixStep = /\b(locations?|countr(y|ies)|ages?|age_groups|genders?|audiences?|targeting)\b/.test(lower)
    ? "audience"
    : /\b(budget|schedule|start time|end time|bid)\b/.test(lower)
      ? "budget"
      : step === "create ad" || step === "prepare video" || /\b(post|video|item|identity|landing|url|call.?to.?action|auth|ad.?text|image)/.test(lower)
        ? "ads"
        : null;
  return new TikTokPublishError(400, `TikTok didn't accept this campaign while Advertix was ${doing}: ${said || "it gave no reason"}. ${left}.`, fixStep, raw, step);
}

/** Save what was published: our campaign, ad set and ad rows. */
export async function saveTikTokPublish(c: CampaignWithAccount, r: Awaited<ReturnType<typeof publishToTikTok>>) {
  const at = (s: string) => new Date(`${s.replace(" ", "T")}Z`);
  const amount = new Prisma.Decimal(r.v.budget.toFixed(2));
  const targeting = { countries: r.v.countries, ages: r.v.ages, gender: r.v.gender, locationIds: r.v.locationIds } as Prisma.InputJsonValue;
  return prisma.$transaction(async (tx) => {
    const updated = await tx.campaign.update({
      where: { id: c.id },
      data: {
        status: "PAUSED",
        externalId: r.campaignId,
        externalAdSetId: r.adGroupId,
        externalAdId: r.adId,
        publishedAt: new Date(),
        publishError: null,
        targeting,
      },
    });
    const adSet = await tx.adSet.upsert({
      where: { campaignId_externalId: { campaignId: c.id, externalId: r.adGroupId } },
      create: {
        campaignId: c.id,
        externalId: r.adGroupId,
        name: `${c.name} — Ad group`,
        status: "PAUSED",
        effectiveStatus: "CAMPAIGN_PAUSED",
        dailyBudget: c.budgetType === "DAILY" ? amount : null,
        lifetimeBudget: c.budgetType === "LIFETIME" ? amount : null,
        optimizationGoal: r.optimizationGoal,
        targeting,
        startTime: at(r.schedule.start),
        endTime: r.schedule.end ? at(r.schedule.end) : null,
      },
      update: {},
    });
    await tx.ad.upsert({
      where: { adSetId_externalId: { adSetId: adSet.id, externalId: r.adId } },
      create: {
        campaignId: c.id,
        adSetId: adSet.id,
        externalId: r.adId,
        name: `${c.name} — Ad`,
        status: "PAUSED",
        effectiveStatus: "CAMPAIGN_PAUSED",
        format: "VIDEO",
        imageUrl: (r.v.video ? r.v.video.coverUrl : r.v.post?.posterUrl) ?? null,
        body: (r.v.video ? r.v.video.adText : r.v.post?.text) ?? null,
        callToAction: r.v.callToAction ?? null,
        linkUrl: r.v.landingUrl ?? null,
        pageName: (r.v.video ? r.v.video.displayName : r.v.post?.accountName) ?? null,
      },
      update: {},
    });
    return updated;
  });
}
