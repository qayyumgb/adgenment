/**
 * Meta publish helpers shared by the pre-publish check (Review step) and the
 * publish itself, so the Review step shows exactly what publishing would hit,
 * with the step to fix it, before anything is created on Meta.
 *
 *  - Overlapping locations: Meta rejects a city inside a country (or a region)
 *    that is also selected. Selected locations add up, so dropping the inner
 *    one reaches exactly the same people: it's merged, never an error.
 *  - Images live in one ad account: an image uploaded to (or saved in the
 *    library from) another account is copied into the one being published to.
 *  - Pages, custom / saved audiences: they have to be usable by the account
 *    the campaign runs on.
 *  - A pixel, for objectives that optimize for conversions.
 */

import { prisma } from "../lib/prisma";
import { META_DESTINATIONS, destinationsFor, metaService, needsInstagram, normalizePhone, type MetaDestination, type MetaTargeting } from "./meta.service";

/** A destination from a request body (WEBSITE when missing or unknown). */
export const parseDestination = (v: unknown): MetaDestination => (META_DESTINATIONS.includes(v as MetaDestination) ? (v as MetaDestination) : "WEBSITE");

export type PublishStep = "goal" | "audience" | "ads";
export type PreflightIssue = { step: PublishStep; message: string };

let regionNames: Intl.DisplayNames | null = null;
/** "PK" → "Pakistan" (the code when unknown). */
function countryName(code: string): string {
  try {
    regionNames ??= new Intl.DisplayNames(["en"], { type: "region" });
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Drop cities and regions that sit inside another selected location (a city
 * in a selected country or region, a region in a selected country). Who the ad
 * reaches doesn't change. `merged` names what was folded in, for the UI. On a
 * lookup failure the targeting is returned as it was.
 */
export async function resolveGeoOverlaps(token: string, targeting: MetaTargeting): Promise<{ targeting: MetaTargeting; merged: string[] }> {
  const geo = targeting.geo_locations;
  const cities = geo?.cities ?? [];
  const regions = geo?.regions ?? [];
  const countries = new Set(geo?.countries ?? []);
  if (!geo || (!cities.length && !regions.length) || (!countries.size && !regions.length)) return { targeting, merged: [] };
  let meta: Awaited<ReturnType<typeof metaService.getGeoMeta>>;
  try {
    meta = await metaService.getGeoMeta(token, { cities: cities.map((c) => String(c.key)), regions: regions.map((r) => String(r.key)) });
  } catch {
    return { targeting, merged: [] };
  }
  const regionKeys = new Set(regions.map((r) => String(r.key)));
  const merged: string[] = [];
  const keptRegions = regions.filter((r) => {
    const m = meta.regions.get(String(r.key));
    if (m?.countryCode && countries.has(m.countryCode)) {
      merged.push(`${m.name} (inside ${countryName(m.countryCode)})`);
      return false;
    }
    return true;
  });
  const keptRegionKeys = new Set(keptRegions.map((r) => String(r.key)));
  const keptCities = cities.filter((c) => {
    const m = meta.cities.get(String(c.key));
    if (!m) return true;
    if (m.countryCode && countries.has(m.countryCode)) {
      merged.push(`${m.name} (inside ${countryName(m.countryCode)})`);
      return false;
    }
    if (m.regionId && regionKeys.has(m.regionId) && keptRegionKeys.has(m.regionId)) {
      merged.push(`${m.name} (inside ${m.region ?? "its region"})`);
      return false;
    }
    return true;
  });
  if (!merged.length) return { targeting, merged };
  const { cities: _c, regions: _r, ...rest } = geo;
  return {
    targeting: { ...targeting, geo_locations: { ...rest, ...(keptCities.length ? { cities: keptCities } : {}), ...(keptRegions.length ? { regions: keptRegions } : {}) } },
    merged,
  };
}

/**
 * Make sure an image hash exists in the ad account being published to. If it
 * was uploaded to another of the workspace's Meta accounts, copy it over; if
 * that's not possible, upload it again from its URL. Null when neither works.
 * A failed lookup counts as present (publishing then reports Meta's answer).
 */
export async function ensureImageOnAccount(token: string, workspaceId: string, adAccountId: string, hash: string, fallbackUrl?: string | null): Promise<string | null> {
  const present = await metaService.hasImage(token, adAccountId, hash).catch(() => true);
  if (present) return hash;
  for (const o of await otherAccounts(workspaceId, adAccountId)) {
    // Same Facebook login on both accounts: Meta copies it directly.
    try {
      return (await metaService.copyImage(token, adAccountId, o.accountId, hash)).hash;
    } catch {
      // this login can't read the other account, or the image isn't there
    }
    // Connected by another login: read the image through that account's own
    // token, then upload the bytes here.
    try {
      const url = (await metaService.getAdImagesByHash(metaService.decryptToken(o.accessToken), o.accountId, [hash])).get(hash)?.url;
      if (url) return (await metaService.uploadImageFromUrl(token, adAccountId, url)).hash;
    } catch {
      // token revoked, or the image isn't in that account either
    }
  }
  if (fallbackUrl && /^https?:\/\//i.test(fallbackUrl)) {
    try {
      return (await metaService.uploadImageFromUrl(token, adAccountId, fallbackUrl)).hash;
    } catch {
      // expired or unreachable link
    }
  }
  return null;
}

/** The workspace's other Meta ad accounts, newest first. */
function otherAccounts(workspaceId: string, adAccountId: string) {
  return prisma.adAccount.findMany({
    where: { workspaceId, platform: "META", accountId: { not: adAccountId } },
    select: { accountId: true, accessToken: true },
    orderBy: { createdAt: "desc" },
  });
}

/** Can the image be used on this account (present, copyable or re-uploadable)? Read-only. */
async function imageUsable(token: string, workspaceId: string, adAccountId: string, hash: string, fallbackUrl?: string | null): Promise<boolean> {
  if (await metaService.hasImage(token, adAccountId, hash).catch(() => true)) return true;
  if (fallbackUrl && /^https?:\/\//i.test(fallbackUrl)) return true;
  for (const o of await otherAccounts(workspaceId, adAccountId)) {
    if (await metaService.hasImage(token, o.accountId, hash).catch(() => false)) return true;
    let own: string;
    try {
      own = metaService.decryptToken(o.accessToken);
    } catch {
      continue;
    }
    if (await metaService.hasImage(own, o.accountId, hash).catch(() => false)) return true;
  }
  return false;
}

type CreativeInput = {
  imageHash?: string;
  imageUrl?: string;
  videoId?: string;
  videoUrl?: string;
  cards?: Array<{ imageHash?: string; imageUrl?: string }>;
  libraryCreativeId?: string;
  phone?: string;
};

/**
 * Everything Meta would refuse, checked without creating anything. Each issue
 * names the wizard step that fixes it. Meta calls that fail for other reasons
 * (network, rate limits) are skipped: publishing still checks for real.
 */
export async function metaPublishPreflight(opts: {
  workspaceId: string;
  token: string;
  adAccountId: string;
  accountName: string;
  objective: string | null;
  /** Where the ad sends people (WEBSITE when missing). */
  destination?: MetaDestination;
  pageId: string;
  targeting: MetaTargeting;
  creative: CreativeInput;
}): Promise<{ issues: PreflightIssue[]; merged: string[] }> {
  const { token, adAccountId, accountName, targeting, creative } = opts;
  const issues: PreflightIssue[] = [];
  const geo = targeting.geo_locations;
  const hasGeo = (geo?.countries?.length ?? 0) + (geo?.cities?.length ?? 0) + (geo?.regions?.length ?? 0) + (geo?.zips?.length ?? 0) > 0;
  if (!hasGeo && !(targeting.custom_audiences?.length ?? 0) && !(targeting.saved_audiences?.length ?? 0)) {
    issues.push({ step: "audience", message: "Add a country or city, or a custom audience, so Meta knows where to show the ad." });
  }

  const customIds = [...(targeting.custom_audiences ?? []), ...(targeting.excluded_custom_audiences ?? [])].map((a) => a.id);
  const savedIds = (targeting.saved_audiences ?? []).map((a) => a.id);
  const objective = opts.objective ? metaService.mapObjectiveToMeta(opts.objective) : null;
  const destination = opts.destination ?? "WEBSITE";
  // WhatsApp, Page likes and post engagement don't optimize against a pixel.
  const needsPixel = objective ? metaService.optimizationFor(objective, destination).promotedObject === "pixel" : false;
  if (objective && !destinationsFor(objective).includes(destination))
    issues.push({ step: "goal", message: "This goal can't send people there. Pick another goal, or send people to a website." });
  if (destination !== "WEBSITE" && (creative.cards?.length ?? 0) >= 2)
    issues.push({ step: "ads", message: "A carousel needs a website link for its cards. Pick an image or video for this ad." });
  if (destination === "CALL" && !normalizePhone(creative.phone))
    issues.push({ step: "ads", message: "Add the phone number people should call, starting with + and the country code." });

  const [geoResult, pages, customs, saved, pixels] = await Promise.all([
    resolveGeoOverlaps(token, targeting),
    opts.pageId ? metaService.getPages(token).catch(() => null) : Promise.resolve(null),
    customIds.length ? metaService.getCustomAudiences(token, adAccountId).catch(() => null) : Promise.resolve(null),
    savedIds.length ? metaService.getSavedAudiences(token, adAccountId).catch(() => null) : Promise.resolve(null),
    needsPixel ? metaService.getPixels(token, adAccountId).catch(() => null) : Promise.resolve(null),
  ]);
  if (needsInstagram(destination) && opts.pageId) {
    const ig = await metaService.getInstagramAccount(token, adAccountId, opts.pageId).catch(() => null);
    if (!ig || (destination === "INSTAGRAM_PROFILE" && !ig.username))
      issues.push({ step: "goal", message: "Meta didn't return an Instagram account linked to this Facebook Page. Link one in Business Suite (Settings → Instagram accounts), or pick another destination." });
  }

  if (!opts.pageId) issues.push({ step: "ads", message: "Pick the Facebook Page the ad runs from." });
  else if (pages && !pages.some((p) => p.id === opts.pageId))
    issues.push({ step: "ads", message: `The selected Facebook Page can't run ads from ${accountName}. Pick one of the Pages listed in the Ads step.` });

  if (customs) {
    const known = new Set(customs.map((a) => a.id));
    const missing = customIds.filter((id) => !known.has(id)).length;
    if (missing) issues.push({ step: "audience", message: `${missing === 1 ? "A custom audience isn't" : `${missing} custom audiences aren't`} in ${accountName}. Remove ${missing === 1 ? "it" : "them"} or pick audiences from this account.` });
  }
  if (saved) {
    const known = new Set(saved.map((a) => a.id));
    const missing = savedIds.filter((id) => !known.has(id)).length;
    if (missing) issues.push({ step: "audience", message: `${missing === 1 ? "A saved audience isn't" : `${missing} saved audiences aren't`} in ${accountName}. Remove ${missing === 1 ? "it" : "them"} or pick one from this account.` });
  }
  if (pixels && pixels.length === 0)
    issues.push({ step: "goal", message: `This goal optimizes for conversions, which needs a Meta Pixel on ${accountName}. Install one in Meta Events Manager, or choose the Website visits goal.` });

  // The asset: present in this account, or one Advertix can bring over at publish.
  const hasAsset = Boolean(creative.imageHash || creative.imageUrl || creative.videoId || creative.videoUrl || (creative.cards?.length ?? 0) >= 2 || creative.libraryCreativeId);
  if (!hasAsset) issues.push({ step: "ads", message: "Add an image or video for the ad." });
  else if (creative.imageHash && !creative.videoId && !(creative.cards?.length ?? 0)) {
    if (!(await imageUsable(token, opts.workspaceId, adAccountId, creative.imageHash, creative.imageUrl)))
      issues.push({ step: "ads", message: `The ad image isn't in ${accountName} and can't be copied there. Upload the image again in the Ads step.` });
  } else if ((creative.cards?.length ?? 0) >= 2) {
    for (const c of creative.cards!) {
      if (c.imageHash && !(await imageUsable(token, opts.workspaceId, adAccountId, c.imageHash, c.imageUrl))) {
        issues.push({ step: "ads", message: `A carousel image isn't in ${accountName} and can't be copied there. Re-save the carousel from Creatives, then pick it again.` });
        break;
      }
    }
  }

  return { issues, merged: geoResult.merged };
}
