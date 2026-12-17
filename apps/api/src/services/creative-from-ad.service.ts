/**
 * Reuse an ad synced from Meta as a library creative: the publish wizard's
 * "From your Meta ads" section and the Creatives drawer's "Save to library".
 *
 * Synced ads keep a preview URL, and Meta's CDN URLs expire after a few days.
 * So saving also stores the stable handle: the image hash (read from the ad's
 * creative on Meta, or made by uploading the image to the ad's own account
 * when Meta has none), the video id, or each carousel card's hash. The
 * library's media refresh and the publish flow (which copies images across ad
 * accounts) both work from those.
 *
 * A saved creative records `sourceAdId`, so saving twice returns the same
 * creative, the ad stops being offered, and the Creatives board shows the ad's
 * results on the library item instead of listing it twice.
 */

import { Prisma, type Creative, type CreativeType } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { campaignClientWhere } from "../lib/clients";
import { metaService } from "./meta.service";

export class LibraryError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
type Card = { imageHash: string | null; imageUrl: string | null; headline: string; description: string; link: string };

function cardsOf(raw: Prisma.JsonValue | null): Card[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is Prisma.JsonObject => !!c && typeof c === "object" && !Array.isArray(c))
    .map((c) => ({ imageHash: str(c.imageHash), imageUrl: str(c.imageUrl), headline: str(c.headline) ?? "", description: str(c.description) ?? "", link: str(c.link) ?? "" }))
    .filter((c) => c.imageHash || c.imageUrl);
}

/** Ad ids already saved to this workspace's library. */
async function savedAdIds(workspaceId: string): Promise<Set<string>> {
  const rows = await prisma.creative.findMany({ where: { workspaceId, content: { path: ["source"], equals: "meta_ad" } }, select: { content: true } });
  return new Set(rows.map((r) => str((r.content as Prisma.JsonObject | null)?.sourceAdId)).filter((id): id is string => !!id));
}

export type ReusableAd = {
  adId: string;
  name: string;
  format: "IMAGE" | "VIDEO" | "CAROUSEL";
  imageUrl: string | null;
  headline: string | null;
  body: string | null;
  cardCount: number;
  campaignName: string;
  accountName: string;
  createdAt: string;
};

/** Meta ads with media that aren't in the library yet, newest first, one per creative. */
export async function reusableMetaAds(workspaceId: string, clientId: string | null, limit = 40): Promise<ReusableAd[]> {
  const [ads, saved] = await Promise.all([
    prisma.ad.findMany({
      where: { campaign: { workspaceId, platform: "META", ...campaignClientWhere(clientId) } },
      select: {
        id: true, name: true, format: true, imageUrl: true, videoId: true, headline: true, body: true, cards: true, creativeExternalId: true, createdAt: true,
        campaign: { select: { name: true, adAccount: { select: { accountName: true } } } },
      },
      orderBy: { createdAt: "desc" },
      take: 400,
    }),
    savedAdIds(workspaceId),
  ]);
  const seen = new Set<string>();
  const out: ReusableAd[] = [];
  for (const ad of ads) {
    if (saved.has(ad.id)) continue;
    // The same creative runs in many ads (one per ad set): offer it once.
    const key = ad.creativeExternalId ?? ad.id;
    if (seen.has(key)) continue;
    const cards = cardsOf(ad.cards);
    const format = cards.length >= 2 ? "CAROUSEL" : ad.format === "VIDEO" || ad.videoId ? "VIDEO" : "IMAGE";
    if (format === "IMAGE" && !ad.imageUrl) continue;
    seen.add(key);
    out.push({
      adId: ad.id,
      name: ad.headline ?? ad.name,
      format,
      imageUrl: ad.imageUrl ?? cards[0]?.imageUrl ?? null,
      headline: ad.headline,
      body: ad.body,
      cardCount: cards.length,
      campaignName: ad.campaign.name,
      accountName: ad.campaign.adAccount.accountName,
      createdAt: ad.createdAt.toISOString(),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Save a synced Meta ad to the library (or return the creative it was saved as). */
export async function saveAdToLibrary(workspaceId: string, clientId: string | null, adId: string): Promise<{ creative: Creative; created: boolean }> {
  const ad = await prisma.ad.findFirst({
    where: { id: adId, campaign: { workspaceId, platform: "META", ...campaignClientWhere(clientId) } },
    include: { campaign: { select: { adAccount: { select: { accountId: true, accessToken: true, clientId: true } } } } },
  });
  if (!ad) throw new LibraryError(404, "That ad isn't in this workspace.");
  const existing = await prisma.creative.findFirst({ where: { workspaceId, content: { path: ["sourceAdId"], equals: ad.id } } });
  if (existing) return { creative: existing, created: false };

  const account = ad.campaign.adAccount;
  const token = metaService.decryptToken(account.accessToken);
  let media: { imageHash: string | null; videoId: string | null } = { imageHash: null, videoId: null };
  if (ad.creativeExternalId) {
    try {
      media = await metaService.getCreativeMedia(token, ad.creativeExternalId);
    } catch (err) {
      console.warn("[creative-from-ad] creative lookup failed:", err instanceof Error ? err.message : err);
    }
  }

  const cards = cardsOf(ad.cards);
  let type: CreativeType;
  let asset: Prisma.JsonObject;
  if (cards.length >= 2) {
    type = "CAROUSEL";
    asset = { cards: cards.map((c) => ({ ...c, url: c.imageUrl })), url: cards[0].imageUrl };
  } else if (ad.format === "VIDEO" || ad.videoId || media.videoId) {
    const videoId = ad.videoId ?? media.videoId;
    if (!videoId) throw new LibraryError(422, "Meta didn't share this ad's video, so it can't be reused. Upload the video instead.");
    type = "VIDEO";
    asset = { videoId, thumbnailUrl: ad.imageUrl, url: ad.imageUrl };
  } else {
    let hash = media.imageHash;
    let url = ad.imageUrl;
    if (!hash && url) {
      // No hash from Meta: put the image on the ad's own account to get one.
      try {
        const up = await metaService.uploadImageFromUrl(token, account.accountId, url);
        hash = up.hash;
        url = up.url || url;
      } catch (err) {
        console.warn("[creative-from-ad] re-upload failed:", err instanceof Error ? err.message : err);
      }
    }
    if (!hash && !url) throw new LibraryError(422, "This ad has no image Advertix can reuse. Upload the image instead.");
    type = "IMAGE";
    asset = { imageHash: hash, imageUrl: url, url };
  }

  const headline = str(ad.headline);
  const body = str(ad.body);
  const description = str(ad.description);
  const content: Prisma.JsonObject = {
    ...asset,
    // Exact copy as it ran (the wizard fills these as-is), plus the list shape
    // the rest of the library reads.
    headline,
    body,
    description,
    callToAction: str(ad.callToAction),
    linkUrl: str(ad.linkUrl),
    headlines: headline ? [headline] : [],
    primary_texts: body ? [body] : [],
    descriptions: description ? [description] : [],
    source: "meta_ad",
    sourceAdId: ad.id,
    sourceAdAccountId: account.accountId,
  };
  const creative = await prisma.creative.create({
    data: {
      workspaceId,
      name: (headline ?? ad.name).slice(0, 120),
      type,
      content,
      campaignId: ad.campaignId,
      status: "APPROVED",
      aiGenerated: false,
      clientId: account.clientId,
    },
  });
  return { creative, created: true };
}
