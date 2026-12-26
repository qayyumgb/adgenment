/**
 * A library creative as a new ad in a live Meta ad set, with the same text,
 * link, button and Page as an ad already there. Used by A/B tests (C9b) and
 * by "add this creative to the campaign" (Command V2, POST /campaigns/:id/ads),
 * which also takes carousels: each card keeps its image, headline and link.
 */

import type { Ad, Creative } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { metaService, type MetaCallToActionType } from "./meta.service";
import { assetUrl } from "./assets.service";
import { ActionError, type CampaignWithAccount } from "./campaign-actions.service";
import { ensureImageOnAccount } from "./meta-publish.service";
import { ensureMetaVideo, LibraryVideoError, metaVideoIdOf, onTikTok } from "./library-video.service";

const str = (content: Record<string, unknown>, k: string) => (typeof content[k] === "string" && (content[k] as string).trim() ? (content[k] as string) : null);

/**
 * A public link to a design's image. `base` is the API's public address (from
 * the request, as the wizard gets it); API_PUBLIC_URL wins when set.
 */
function designImageUrl(content: Record<string, unknown>, base?: string | null): string | null {
  const id = str(content, "assetId");
  const root = (process.env.API_PUBLIC_URL || base || "").replace(/\/$/, "");
  return id && root ? assetUrl(root, id) : null;
}

/** Why this creative can't be an ad yet, or null. No Meta calls. */
export function libraryMediaProblem(lib: Pick<Creative, "name" | "type" | "content">, base?: string | null): string | null {
  const content = (lib.content ?? {}) as Record<string, unknown>;
  if (lib.type === "CAROUSEL") {
    const cards = carouselCards(content);
    if (cards.length < 2 || cards.length > 10) return `“${lib.name}” needs 2 to 10 cards.`;
    const blank = cards.findIndex((c) => !c.imageHash && !c.imageUrl);
    return blank >= 0 ? `Card ${blank + 1} of “${lib.name}” has no image. Open it in Creatives and add one.` : null;
  }
  if (lib.type === "VIDEO") {
    // Stored on TikTok: copied to Meta when it's used there.
    return metaVideoIdOf(content) || onTikTok(content) ? null : `“${lib.name}” isn't uploaded yet. Open it in Creatives and upload the video file.`;
  }
  return str(content, "imageHash") || str(content, "imageUrl") || str(content, "url") || designImageUrl(content, base) ? null : `“${lib.name}” has no image. Pick an image or video creative.`;
}

type Card = { imageHash: string | null; imageUrl: string | null; headline: string | null; description: string | null; link: string | null };

/** A library carousel's cards (content.cards), in the shapes the editor and AI save. */
export function carouselCards(content: Record<string, unknown>): Card[] {
  const raw = Array.isArray(content.cards) ? content.cards : [];
  return raw.map((x) => {
    const c = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const link = str(c, "link");
    return {
      imageHash: str(c, "imageHash"),
      imageUrl: str(c, "imageUrl") ?? str(c, "url"),
      headline: str(c, "headline") ?? str(c, "name"),
      description: str(c, "description"),
      link: link && /^https?:\/\//i.test(link) ? link : null,
    };
  });
}

/**
 * The creative's media as POST /campaigns/:id/publish takes it. The library
 * id rides along so publishing links the creative to the campaign.
 */
export function libraryPublishMedia(lib: Pick<Creative, "id" | "name" | "type" | "content">, base?: string | null): { media: Record<string, string>; problem: string | null } {
  const problem = libraryMediaProblem(lib, base);
  const content = (lib.content ?? {}) as Record<string, unknown>;
  const media: Record<string, string> = { libraryCreativeId: lib.id };
  if (problem || lib.type === "CAROUSEL") return { media, problem };
  if (lib.type === "VIDEO") {
    // Without a Meta id (stored on TikTok), publishing copies it by the library id.
    const id = metaVideoIdOf(content);
    if (!id) return { media, problem };
    media.videoId = id;
    const thumb = str(content, "thumbnailUrl");
    if (thumb) media.thumbnailUrl = thumb;
    return { media, problem };
  }
  const hash = str(content, "imageHash");
  const url = str(content, "imageUrl") ?? str(content, "url") ?? designImageUrl(content, base);
  if (hash) media.imageHash = hash;
  if (url) media.imageUrl = url;
  return { media, problem };
}

/** The carousel's cards with each image in the ad account (copied or uploaded there when it isn't). */
async function carouselMedia(token: string, c: CampaignWithAccount, lib: Creative) {
  const out: { imageHash: string; headline?: string; description?: string; link?: string }[] = [];
  // One at a time: Meta rate-limits parallel uploads to one ad account.
  for (const [i, card] of carouselCards((lib.content ?? {}) as Record<string, unknown>).entries()) {
    let hash: string | null = null;
    if (card.imageHash) hash = await ensureImageOnAccount(token, c.workspaceId, c.adAccount.accountId, card.imageHash, card.imageUrl);
    else if (card.imageUrl) hash = (await metaService.uploadImageFromUrl(token, c.adAccount.accountId, card.imageUrl)).hash;
    if (!hash) throw new ActionError(409, `Card ${i + 1} of “${lib.name}” isn't in this ad account and couldn't be copied there. Re-save the carousel from Creatives and try again.`);
    out.push({ imageHash: hash, ...(card.headline ? { headline: card.headline } : {}), ...(card.description ? { description: card.description } : {}), ...(card.link ? { link: card.link } : {}) });
  }
  return out;
}

/** The image hash or video id Meta needs for this creative (uploads an image URL to the account). */
export async function libraryMedia(token: string, accountId: string, lib: Creative, base?: string | null): Promise<{ imageHash?: string; videoId?: string; thumbnailUrl?: string }> {
  const problem = lib.type === "CAROUSEL" ? `“${lib.name}” is a carousel. Pick an image or video creative.` : libraryMediaProblem(lib, base);
  if (problem) throw new ActionError(409, problem);
  const content = (lib.content ?? {}) as Record<string, unknown>;
  if (lib.type === "VIDEO") {
    // Stored on TikTok: copied to this Meta account once, then remembered.
    const copy = await ensureMetaVideo(token, accountId, lib, { wait: true }).catch((err) => {
      throw err instanceof LibraryVideoError ? new ActionError(err.status === 400 ? 409 : err.status, err.message) : err;
    });
    const poster = copy.copied ? await metaService.getVideoPoster(token, copy.videoId).catch(() => null) : null;
    return { videoId: copy.videoId, thumbnailUrl: poster ?? str(content, "thumbnailUrl") ?? undefined };
  }
  let imageHash = str(content, "imageHash") ?? undefined;
  const url = str(content, "imageUrl") ?? str(content, "url") ?? designImageUrl(content, base);
  if (!imageHash && url) imageHash = (await metaService.uploadImageFromUrl(token, accountId, url)).hash;
  if (!imageHash) throw new ActionError(409, `“${lib.name}” has no image. Pick an image or video creative.`);
  return { imageHash };
}

const META_STATE: Record<string, string> = {
  PENDING_REVIEW: "in review",
  IN_PROCESS: "being processed",
  WITH_ISSUES: "has issues",
  DISAPPROVED: "was rejected",
  PREAPPROVED: "is pre-approved",
  PENDING_BILLING_INFO: "is waiting for billing details",
};

/**
 * The ad a new ad copies its text, link, button and Page from, and the ad set
 * it goes in. Active and paused ads come first; one in review or with issues
 * still has the text and link, so it counts too. When the ad set on record
 * has no ads left but one other ad set has, that's where the ads are now.
 * Otherwise a problem that names the cause.
 */
export async function baseAdFor(campaignId: string, adSetId: string): Promise<{ ad: Ad; adSetId: string } | { problem: string }> {
  const ads = await prisma.ad.findMany({ where: { campaignId }, include: { adSet: { select: { externalId: true, status: true } } }, orderBy: { createdAt: "asc" } });
  if (!ads.length) return { problem: "Advertix hasn't loaded this campaign's ads yet. Sync the account (Connections → Sync now) and try again." };
  const alive = ads.filter((a) => a.status !== "ENDED" && a.adSet.status !== "ENDED" && a.effectiveStatus !== "DELETED" && a.effectiveStatus !== "ARCHIVED");
  if (!alive.length) return { problem: "This campaign's ads were deleted or archived on Meta. Add an ad to it in Meta Ads Manager first." };
  const rank = (a: (typeof alive)[number]) => (a.status === "ACTIVE" ? 0 : a.status === "PAUSED" ? 1 : 2);
  const sets = [...new Set(alive.map((a) => a.adSet.externalId))];
  const here = alive.filter((a) => a.adSet.externalId === adSetId);
  const pool = here.length ? here : sets.length === 1 ? alive : [];
  if (!pool.length) return { problem: "This campaign's ads are in several ad sets. Add the ad to the one you want in Meta Ads Manager." };
  const withLink = pool.filter((a) => a.linkUrl).sort((x, y) => rank(x) - rank(y));
  if (!withLink.length) return { problem: "This campaign's ad doesn't open a website (it promotes a Page post, or sends people to messages or a call), so a new ad can't copy its link. Add the creative to a campaign whose ad opens a website." };
  const ad = withLink[0];
  return { ad, adSetId: ad.adSet.externalId };
}

/** "It's in review on Meta" for an ad that isn't running or paused yet, else null. */
export function baseAdNote(ad: Pick<Ad, "status" | "effectiveStatus">): string | null {
  if (ad.status === "ACTIVE" || ad.status === "PAUSED") return null;
  const state = META_STATE[ad.effectiveStatus ?? ""];
  return state ? `The current ad ${state} on Meta; the new ad copies its text and link anyway.` : null;
}

/**
 * The Page a campaign's ads post as: known when Advertix published it; for
 * synced ones, read from an existing ad's creative and remembered.
 */
export async function campaignPageId(c: CampaignWithAccount, base: Pick<Ad, "creativeExternalId">, token: string): Promise<string | null> {
  if (c.externalPageId) return c.externalPageId;
  if (!base.creativeExternalId) return null;
  const pageId = await metaService.getCreativePageId(token, base.creativeExternalId).catch(() => null);
  if (pageId) await prisma.campaign.update({ where: { id: c.id }, data: { externalPageId: pageId } });
  return pageId;
}

/**
 * Create the ad: a Meta creative with the base ad's copy and this media, then
 * the ad in `adSetId`. Removes the creative if the ad can't be made.
 */
export async function createLibraryAd(
  token: string,
  c: CampaignWithAccount,
  opts: {
    adSetId: string;
    pageId: string;
    base: Pick<Ad, "body" | "headline" | "linkUrl" | "callToAction">;
    lib: Creative;
    creativeName: string;
    adName: string;
    status: "ACTIVE" | "PAUSED";
    apiBase?: string | null;
    /** Take a carousel too (cards without a link open the current ad's link). A/B tests don't. */
    carousel?: boolean;
  }
): Promise<{ adId: string; creativeId: string }> {
  if (!opts.base.linkUrl) throw new ActionError(409, "The current ad has no link, so the new ad can't copy it.");
  let media: { imageHash?: string; videoId?: string; thumbnailUrl?: string; cards?: Awaited<ReturnType<typeof carouselMedia>> };
  if (opts.carousel && opts.lib.type === "CAROUSEL") {
    const problem = libraryMediaProblem(opts.lib, opts.apiBase);
    if (problem) throw new ActionError(409, problem);
    media = { cards: await carouselMedia(token, c, opts.lib) };
  } else media = await libraryMedia(token, c.adAccount.accountId, opts.lib, opts.apiBase);
  const creative = await metaService.createAdCreative(token, c.adAccount.accountId, {
    name: opts.creativeName.slice(0, 200),
    pageId: opts.pageId,
    message: opts.base.body ?? "",
    headline: opts.base.headline ?? undefined,
    linkUrl: opts.base.linkUrl,
    callToAction: (opts.base.callToAction ?? undefined) as MetaCallToActionType | undefined,
    ...media,
  });
  try {
    const ad = await metaService.createAd(token, c.adAccount.accountId, { name: opts.adName.slice(0, 200), adSetId: opts.adSetId, creativeId: creative.id, status: opts.status });
    return { adId: ad.id, creativeId: creative.id };
  } catch (err) {
    await metaService.deleteObject(token, creative.id).catch(() => {});
    throw err;
  }
}
