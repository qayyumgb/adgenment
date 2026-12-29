import { prisma } from "../lib/prisma";
import { decryptToken } from "../lib/crypto";
import { metaService } from "./meta.service";
import { tiktokService } from "./tiktok.service";
import { metaVideoIdOf, pastedVideoLink, tiktokVideosOf } from "./library-video.service";

/**
 * A playable form of a video creative or ad, found fresh for each play
 * (Meta's and TikTok's file links are signed and expire):
 *  - source: the video file, played in a <video>;
 *  - iframeUrl: Meta's own ad preview (boosted posts and videos Meta won't share the file of);
 *  - permalinkUrl: where to watch it on Facebook, the last resort;
 *  - reason: why it can't play, when none of the above.
 */
export type Playable = {
  source: string | null;
  iframeUrl: string | null;
  permalinkUrl: string | null;
  reason: string | null;
};

export class PlayError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const none = (reason: string): Playable => ({ source: null, iframeUrl: null, permalinkUrl: null, reason });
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
    if (r.source) return { source: r.source, iframeUrl: null, permalinkUrl: r.permalinkUrl, reason: null };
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
      if (source) return { source, iframeUrl: null, permalinkUrl, reason: null };
    }
  }

  const pasted = pastedVideoLink(c.content);
  if (pasted) return { source: pasted, iframeUrl: null, permalinkUrl, reason: null };
  if (permalinkUrl) return { source: null, iframeUrl: null, permalinkUrl, reason: null };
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
      campaign: { select: { adAccount: { select: { platform: true, accountId: true, accessToken: true } } } },
    },
  });
  if (!ad) throw new PlayError(404, "Ad not found.");
  if (ad.format !== "VIDEO") return none("This ad isn't a video.");
  const acct = ad.campaign.adAccount;
  const token = decryptToken(acct.accessToken);

  if (acct.platform === "META") {
    let permalinkUrl: string | null = null;
    if (ad.videoId && /^\d+$/.test(ad.videoId)) {
      const r = await metaSource([token], ad.videoId);
      if (r.source) return { source: r.source, iframeUrl: null, permalinkUrl: r.permalinkUrl, reason: null };
      permalinkUrl = r.permalinkUrl;
    }
    // Boosted posts and videos Meta won't share the file of: Meta's own preview plays them.
    const iframeUrl = await metaService.getAdPreviewIframe(token, ad.externalId).catch(() => null);
    if (iframeUrl || permalinkUrl) return { source: null, iframeUrl, permalinkUrl, reason: null };
    return none("Meta didn't return a playable preview for this ad.");
  }

  if (acct.platform === "TIKTOK") {
    const ads = await tiktokService.getAdsOfAdGroup(token, acct.accountId, ad.adSet.externalId).catch(() => []);
    const videoId = ads.find((a) => a.ad_id === ad.externalId)?.video_id;
    if (videoId) {
      const source = await tiktokSource(token, acct.accountId, videoId);
      if (source) return { source, iframeUrl: null, permalinkUrl: null, reason: null };
      return none("TikTok is still processing this video.");
    }
    return none("This ad runs a TikTok post, which plays on TikTok only.");
  }

  return none("Playing videos from this platform isn't supported yet.");
}
