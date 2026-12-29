import { prisma } from "../lib/prisma";
import { decryptToken } from "../lib/crypto";
import { metaService } from "./meta.service";
import { tiktokService, type TikTokAd } from "./tiktok.service";
import { metaVideoIdOf, pastedVideoLink, tiktokVideosOf } from "./library-video.service";

/**
 * A playable form of a video creative or ad, found fresh for each play
 * (Meta's and TikTok's file links are signed and expire):
 *  - source: the video file, played in a <video>;
 *  - iframeUrl: the platform's own player, when the file isn't shared:
 *    Meta's ad preview (iframeKind "meta") or TikTok's post player ("tiktok");
 *  - permalinkUrl: where to watch it on Facebook, the last resort;
 *  - reason: why it can't play, when none of the above.
 */
export type Playable = {
  source: string | null;
  iframeUrl: string | null;
  iframeKind: "meta" | "tiktok" | null;
  permalinkUrl: string | null;
  reason: string | null;
};

export class PlayError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const none = (reason: string): Playable => ({ source: null, iframeUrl: null, iframeKind: null, permalinkUrl: null, reason });
const file = (source: string, permalinkUrl: string | null = null): Playable => ({ source, iframeUrl: null, iframeKind: null, permalinkUrl, reason: null });
const httpsOnly = (u: string | null | undefined) => (u && /^https:\/\/\S+$/i.test(u) ? u : null);

/** Meta's file link for a video, trying each token until one can see it. */
async function metaSource(tokens: string[], videoId: string): Promise<{ source: string | null; permalinkUrl: string | null }> {
  let permalinkUrl: string | null = null;
  for (const token of tokens) {
    const r = await metaService.getVideoSource(token, videoId).catch(() => null);
    if (!r) continue;
    permalinkUrl = permalinkUrl ?? r.permalinkUrl;
    if (r.source) return { source: httpsOnly(r.source), permalinkUrl };
  }
  return { source: null, permalinkUrl };
}

async function tiktokSource(token: string, advertiserId: string, videoId: string): Promise<string | null> {
  const v = (await tiktokService.getVideos(token, advertiserId, [videoId]).catch(() => []))[0];
  return httpsOnly(v?.previewUrl);
}

/**
 * A Meta ad's video. The ad account's token gets the file of videos in the
 * ad account; videos on the Page (boosted posts, click-to-WhatsApp ads made
 * from a Page video) need the Page's token, used for this one read only.
 * Meta's own ad preview is the fallback.
 */
async function playMetaAd(token: string, externalAdId: string, storedVideoId: string | null): Promise<Playable> {
  let permalinkUrl: string | null = null;
  const tried = new Set<string>();
  if (storedVideoId && /^\d+$/.test(storedVideoId)) {
    tried.add(storedVideoId);
    const r = await metaSource([token], storedVideoId);
    if (r.source) return file(r.source, r.permalinkUrl);
    permalinkUrl = r.permalinkUrl;
  }

  const ref = await metaService.getAdVideoRef(token, externalAdId).catch(() => null);
  if (ref?.videoId && !tried.has(ref.videoId)) {
    tried.add(ref.videoId);
    const r = await metaSource([token], ref.videoId);
    if (r.source) return file(r.source, r.permalinkUrl ?? permalinkUrl);
    permalinkUrl = permalinkUrl ?? r.permalinkUrl;
  }
  if (ref?.pageId) {
    const pageToken = await metaService.getPageTokenForRead(token, ref.pageId).catch(() => null);
    if (pageToken) {
      const videoId = ref.videoId ?? storedVideoId;
      if (videoId) {
        const r = await metaSource([pageToken], videoId);
        if (r.source) return file(r.source, r.permalinkUrl ?? permalinkUrl);
        permalinkUrl = permalinkUrl ?? r.permalinkUrl;
      }
      if (ref.postId) {
        const post = await metaService.getPostVideo(pageToken, ref.postId).catch(() => null);
        const src = httpsOnly(post?.source);
        if (src) return file(src, permalinkUrl);
        if (post?.videoId && !tried.has(post.videoId)) {
          const r = await metaSource([pageToken], post.videoId);
          if (r.source) return file(r.source, r.permalinkUrl ?? permalinkUrl);
        }
      }
    }
  }

  const iframeUrl = await metaService.getAdPreviewIframe(token, externalAdId).catch(() => null);
  if (iframeUrl) return { source: null, iframeUrl, iframeKind: "meta", permalinkUrl, reason: null };
  if (permalinkUrl) return { source: null, iframeUrl: null, iframeKind: null, permalinkUrl, reason: null };
  return none("Meta didn't return a playable preview for this ad.");
}

/** TikTok's own player for a post (Spark Ads); TikTok needs at least 325×578 to draw it. */
const tiktokPlayer = (itemId: string) => `https://www.tiktok.com/player/v1/${encodeURIComponent(itemId)}?autoplay=1&rel=0&music_info=0&description=0`;

/**
 * A TikTok ad's video: the file of an uploaded video, or a Spark Ad's post
 * (its file when TikTok shares it, else TikTok's player). Smart+ ads are
 * listed apart from the others.
 */
async function playTikTokAd(token: string, advertiserId: string, adGroupId: string, campaignExternalId: string, externalAdId: string): Promise<Playable> {
  let found: TikTokAd | undefined = (await tiktokService.getAdsOfAdGroup(token, advertiserId, adGroupId).catch(() => [])).find((a) => a.ad_id === externalAdId);
  if (!found) {
    found = (await tiktokService.getSmartPlusAds(token, advertiserId, [campaignExternalId]).catch(() => [])).find((a) => a.ad_id === externalAdId);
  }
  if (!found) return none("TikTok didn't return this ad. It may have been deleted there.");
  if (found.video_id) {
    const source = await tiktokSource(token, advertiserId, found.video_id);
    if (source) return file(source);
    if (!found.tiktok_item_id) return none("TikTok is still processing this video.");
  }
  const itemId = found.tiktok_item_id;
  if (itemId && /^\d{1,32}$/.test(itemId)) {
    const posts = await tiktokService.listPosts(token, advertiserId).catch(() => []);
    const src = httpsOnly(posts.find((p) => p.itemId === itemId)?.videoUrl);
    if (src) return file(src);
    return { source: null, iframeUrl: tiktokPlayer(itemId), iframeKind: "tiktok", permalinkUrl: null, reason: null };
  }
  return none("TikTok didn't return a video for this ad.");
}

/** A library creative's video. */
export async function playCreative(workspaceId: string, creativeId: string): Promise<Playable> {
  const c = await prisma.creative.findFirst({ where: { id: creativeId, workspaceId }, select: { type: true, content: true, clientId: true } });
  if (!c) throw new PlayError(404, "Creative not found.");
  if (c.type !== "VIDEO") return none("This creative isn't a video.");

  const metaId = metaVideoIdOf(c.content);
  const onTikTok = tiktokVideosOf(c.content);
  let permalinkUrl: string | null = null;

  if (metaId) {
    // The creative's client's accounts first, then the rest of the workspace.
    const accounts = await prisma.adAccount.findMany({
      where: { workspaceId, platform: "META", isActive: true },
      select: { accessToken: true, clientId: true },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    accounts.sort((a, b) => Number(b.clientId === c.clientId) - Number(a.clientId === c.clientId));
    const tokens = [...new Set(accounts.map((a) => a.accessToken))].slice(0, 4).map((t) => decryptToken(t));
    const r = await metaSource(tokens, metaId);
    if (r.source) return file(r.source, r.permalinkUrl);
    permalinkUrl = r.permalinkUrl;
  }

  const advertisers = Object.keys(onTikTok);
  if (advertisers.length) {
    const accounts = await prisma.adAccount.findMany({
      where: { workspaceId, platform: "TIKTOK", isActive: true, accountId: { in: advertisers } },
      select: { accountId: true, accessToken: true },
    });
    for (const a of accounts) {
      const source = await tiktokSource(decryptToken(a.accessToken), a.accountId, onTikTok[a.accountId]);
      if (source) return file(source, permalinkUrl);
    }
  }

  // Saved from a Meta ad: play it the way the ad plays (the Page's video).
  const sourceAdId = (c.content as Record<string, unknown> | null)?.sourceAdId;
  if (typeof sourceAdId === "string") {
    const ad = await prisma.ad.findFirst({ where: { id: sourceAdId, campaign: { workspaceId } }, select: { id: true, campaignId: true } });
    if (ad) {
      const r = await playAd(workspaceId, ad.campaignId, ad.id).catch(() => null);
      if (r && (r.source || r.iframeUrl)) return r;
    }
  }

  const pasted = pastedVideoLink(c.content);
  if (pasted) return file(pasted, permalinkUrl);
  if (permalinkUrl) return { source: null, iframeUrl: null, iframeKind: null, permalinkUrl, reason: null };
  if (metaId || advertisers.length) return none("The video is still processing, or its ad account is no longer connected.");
  return none("This video hasn't been uploaded to Meta or TikTok yet, so there's nothing to play.");
}

/** An ad's video, in one of the workspace's campaigns. */
export async function playAd(workspaceId: string, campaignId: string, adId: string): Promise<Playable> {
  const ad = await prisma.ad.findFirst({
    where: { id: adId, campaignId, campaign: { workspaceId } },
    select: {
      externalId: true,
      format: true,
      videoId: true,
      adSet: { select: { externalId: true } },
      campaign: { select: { externalId: true, adAccount: { select: { platform: true, accountId: true, accessToken: true } } } },
    },
  });
  if (!ad) throw new PlayError(404, "Ad not found.");
  if (ad.format !== "VIDEO") return none("This ad isn't a video.");
  const acct = ad.campaign.adAccount;
  const token = decryptToken(acct.accessToken);

  if (acct.platform === "META") return playMetaAd(token, ad.externalId, ad.videoId);
  if (acct.platform === "TIKTOK") {
    if (!ad.campaign.externalId) return none("This ad isn't on TikTok yet.");
    return playTikTokAd(token, acct.accountId, ad.adSet.externalId, ad.campaign.externalId, ad.externalId);
  }
  return none("Playing videos from this platform isn't supported yet.");
}
