/**
 * A library creative as a new ad in a live Meta ad set, with the same text,
 * link, button and Page as an ad already there. Used by A/B tests (C9b) and
 * by "add this creative to the campaign" (Command V2, POST /campaigns/:id/ads).
 */

import type { Ad, Creative } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { metaService, type MetaCallToActionType } from "./meta.service";
import { assetUrl } from "./assets.service";
import { ActionError, type CampaignWithAccount } from "./campaign-actions.service";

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
  if (lib.type === "CAROUSEL") return Array.isArray(content.cards) && content.cards.length >= 2 ? null : `“${lib.name}” needs 2 to 10 cards.`;
  if (lib.type === "VIDEO") {
    const id = str(content, "videoId");
    return id && /^\d+$/.test(id) ? null : `“${lib.name}” isn't uploaded to Meta yet. Open it in Creatives and upload it first.`;
  }
  return str(content, "imageHash") || str(content, "imageUrl") || str(content, "url") || designImageUrl(content, base) ? null : `“${lib.name}” has no image. Pick an image or video creative.`;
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
    media.videoId = str(content, "videoId")!;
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

/** The image hash or video id Meta needs for this creative (uploads an image URL to the account). */
export async function libraryMedia(token: string, accountId: string, lib: Creative, base?: string | null): Promise<{ imageHash?: string; videoId?: string; thumbnailUrl?: string }> {
  const problem = lib.type === "CAROUSEL" ? `“${lib.name}” is a carousel. Pick an image or video creative.` : libraryMediaProblem(lib, base);
  if (problem) throw new ActionError(409, problem);
  const content = (lib.content ?? {}) as Record<string, unknown>;
  if (lib.type === "VIDEO") return { videoId: str(content, "videoId")!, thumbnailUrl: str(content, "thumbnailUrl") ?? undefined };
  let imageHash = str(content, "imageHash") ?? undefined;
  const url = str(content, "imageUrl") ?? str(content, "url") ?? designImageUrl(content, base);
  if (!imageHash && url) imageHash = (await metaService.uploadImageFromUrl(token, accountId, url)).hash;
  if (!imageHash) throw new ActionError(409, `“${lib.name}” has no image. Pick an image or video creative.`);
  return { imageHash };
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
  opts: { adSetId: string; pageId: string; base: Pick<Ad, "body" | "headline" | "linkUrl" | "callToAction">; lib: Creative; creativeName: string; adName: string; status: "ACTIVE" | "PAUSED"; apiBase?: string | null }
): Promise<{ adId: string; creativeId: string }> {
  if (!opts.base.linkUrl) throw new ActionError(409, "The current ad has no link, so the new ad can't copy it.");
  const media = await libraryMedia(token, c.adAccount.accountId, opts.lib, opts.apiBase);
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
