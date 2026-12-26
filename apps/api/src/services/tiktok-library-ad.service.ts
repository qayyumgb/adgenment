/**
 * A library video as a new ad in a live TikTok ad group ("add @video to
 * /campaign" in Command, POST /campaigns/:id/ads). The new ad copies the
 * text, button, link and name/logo of an ad already there, like on Meta.
 */

import type { Ad, Creative } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { decryptToken } from "../lib/crypto";
import { tiktokService, type TikTokAd } from "./tiktok.service";
import { ActionError, tiktokError, type CampaignWithAccount } from "./campaign-actions.service";
import { ensureTikTokVideo, LibraryVideoError, metaVideoIdOf, onTikTok, pastedVideoLink } from "./library-video.service";

const KIND: Record<string, string> = { IMAGE: "an image", CAROUSEL: "a carousel", TEXT: "text only" };

/** Why this creative can't be a TikTok ad, or null. No TikTok calls. */
export function tiktokCreativeProblem(lib: Pick<Creative, "name" | "type" | "content">): string | null {
  if (lib.type !== "VIDEO") return `TikTok runs video ads, and “${lib.name}” is ${KIND[lib.type] ?? "not a video"}. Pick a video creative.`;
  const c = lib.content;
  return metaVideoIdOf(c) || onTikTok(c) || pastedVideoLink(c) ? null : `“${lib.name}” has no video file yet. Open it in Creatives and upload it.`;
}

/**
 * The ad (Advertix's copy) a new ad takes its text and link from: running
 * first, then paused, then any other that isn't deleted.
 */
export async function tiktokBaseAd(campaignId: string, adGroupId: string): Promise<{ ad: Ad } | { problem: string }> {
  const ads = await prisma.ad.findMany({ where: { campaignId, adSet: { externalId: adGroupId } }, orderBy: { createdAt: "asc" } });
  if (!ads.length) return { problem: "Advertix hasn't loaded this campaign's ads yet. Sync the account (Connections → Sync now) and try again." };
  const alive = ads.filter((a) => a.status !== "ENDED" && a.effectiveStatus !== "DELETED");
  if (!alive.length) return { problem: "This campaign's ads were deleted on TikTok. Add an ad to it in TikTok Ads Manager first." };
  const rank = (a: Ad) => (a.status === "ACTIVE" ? 0 : a.status === "PAUSED" ? 1 : 2);
  return { ad: [...alive].sort((x, y) => rank(x) - rank(y))[0] };
}

/** Create the ad (on when the copied ad is on) and Advertix's copy of it. */
export async function createTikTokLibraryAd(
  c: CampaignWithAccount,
  opts: { adGroupId: string; base: Pick<Ad, "externalId">; lib: Creative; adName: string }
): Promise<{ adId: string; ad: Ad | null; notes: string[] }> {
  const token = decryptToken(c.adAccount.accessToken);
  const adv = c.adAccount.accountId;
  const notes: string[] = [];

  // Advertix doesn't keep which name and logo an ad runs as: read the ad on TikTok.
  let live: TikTokAd[];
  try {
    live = await tiktokService.getAdsOfAdGroup(token, adv, opts.adGroupId);
  } catch (err) {
    throw tiktokError(err);
  }
  const base = live.find((a) => a.ad_id === opts.base.externalId) ?? live.find((a) => a.operation_status === "ENABLE") ?? live[0];
  if (!base) throw new ActionError(409, "TikTok didn't list this campaign's ads. Sync the account (Connections → Sync now) and try again.");

  let identityId = base.identity_type === "CUSTOMIZED_USER" ? base.identity_id : undefined;
  if (!identityId) {
    // A Spark Ad runs a TikTok account's post; a video ad needs a name and logo instead.
    const ids = await tiktokService.listIdentities(token, adv).catch(() => []);
    if (!ids.length) throw new ActionError(409, "The current ad runs a TikTok post, so there's no name and logo to copy. Make one in the campaign wizard (TikTok, Ad step), then try again.");
    identityId = ids[0].identityId;
    notes.push(`It runs as “${ids[0].displayName}”, the account's name and logo for ads, because the current ad runs a TikTok post.`);
  }

  let video;
  try {
    video = await ensureTikTokVideo(token, adv, opts.lib);
  } catch (err) {
    if (err instanceof LibraryVideoError) throw new ActionError(err.status === 400 ? 409 : err.status, err.message.replace(/ Upload the video file here instead\.$/, " Upload the video file in the campaign wizard instead."));
    throw tiktokError(err);
  }
  let cover: { imageId: string; url: string | null };
  try {
    cover = await tiktokService.videoCoverImage(token, adv, video);
  } catch (err) {
    if (/\(code: NO_COVER\)/.test(err instanceof Error ? err.message : "")) throw new ActionError(502, "TikTok is still processing the video. Nothing was changed. Try again in a minute.");
    throw tiktokError(err);
  }

  const on = base.operation_status === "ENABLE";
  const text = (base.ad_text ?? opts.lib.name).slice(0, 100);
  if (!base.ad_text) notes.push(`The current ad has no text of its own (a TikTok post), so the new ad says “${text}”.`);
  const creative: Record<string, unknown> = {
    ad_name: opts.adName.slice(0, 512),
    identity_type: "CUSTOMIZED_USER",
    identity_id: identityId,
    ad_format: "SINGLE_VIDEO",
    video_id: video.videoId,
    image_ids: [cover.imageId],
    ad_text: text,
    ...(base.landing_page_url ? { landing_page_url: base.landing_page_url, call_to_action: base.call_to_action ?? "LEARN_MORE" } : {}),
    operation_status: on ? "ENABLE" : "DISABLE",
  };
  let adId: string;
  try {
    adId = await tiktokService.createAd(token, { advertiser_id: adv, adgroup_id: opts.adGroupId, creatives: [creative] });
  } catch (err) {
    throw tiktokError(err);
  }

  // Advertix's copy now, so the Ads tab and Undo see it; the next sync fills in the rest.
  const set = await prisma.adSet.findFirst({ where: { campaignId: c.id, externalId: opts.adGroupId }, select: { id: true } });
  const data = {
    campaignId: c.id,
    name: opts.adName.slice(0, 512),
    status: on ? ("ACTIVE" as const) : ("PAUSED" as const),
    effectiveStatus: on ? "PENDING_REVIEW" : "PAUSED",
    format: "VIDEO",
    imageUrl: cover.url ?? video.coverUrl ?? null,
    body: text,
    callToAction: base.landing_page_url ? base.call_to_action ?? "LEARN_MORE" : null,
    linkUrl: base.landing_page_url ?? null,
    pageName: base.identity_type === "CUSTOMIZED_USER" ? base.display_name ?? null : null,
  };
  const ad = set
    ? await prisma.ad.upsert({ where: { adSetId_externalId: { adSetId: set.id, externalId: adId } }, create: { adSetId: set.id, externalId: adId, ...data }, update: data })
    : null;
  return { adId, ad, notes };
}
