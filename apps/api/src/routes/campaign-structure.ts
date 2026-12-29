import { Router, type Request, type Response, type NextFunction } from "express";
import type { Ad, AdSet, Prisma } from "@prisma/client";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { requireWorkspace } from "../lib/workspace";
import { changeLog } from "../services/change-log.service";
import { adResults, zero, type Totals } from "../lib/ad-metrics";
import { audienceLine } from "../lib/targeting";
import { metaService } from "../services/meta.service";
import { friendlyMetaError, isMetaError } from "../lib/meta-errors";
import { noteMetaWrite } from "../services/meta-security.service";
import { syncService } from "../services/sync.service";
import { baseAdFor, campaignPageId, createLibraryAd } from "../services/library-ad.service";
import { apiBase } from "../services/assets.service";
import { PlayError, playAd } from "../services/video-play.service";
import {
  ActionError,
  adSetBudgetBlocker,
  childStatusBlocker,
  datesAdSet,
  isSmartPlus,
  statusBlocker,
  setAdSetDailyBudget,
  setAdSetStatus,
  setAdStatus,
  ownStatus,
  type CampaignWithAccount,
} from "../services/campaign-actions.service";
import { createTikTokLibraryAd, tiktokBaseAd, tiktokCreativeProblem } from "../services/tiktok-library-ad.service";

/**
 * A campaign's ad sets and ads (plan B4, Meta first), mounted under
 * /campaigns. GET returns them with results for the period, a plain audience
 * line per ad set and a fatigue read per ad; the POSTs pause / resume an ad
 * set or ad and change an ad set's daily budget on Meta, each written to the
 * change log (undoable for 7 days).
 */
const router = Router();
router.use(requireAuth);


async function loadCampaign(req: Request): Promise<CampaignWithAccount> {
  const workspace = await requireWorkspace(req.dbUserId!);
  const c = await prisma.campaign.findFirst({ where: { id: req.params.id, workspaceId: workspace.id }, include: { adAccount: true } });
  if (!c) throw new ActionError(404, "Campaign not found.");
  return c;
}




/** GET /campaigns/:id/structure?days=30 */
router.get("/:id/structure", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const c = await loadCampaign(req);
    const days = Math.min(365, Math.max(1, parseInt(String(req.query.days ?? "30"), 10) || 30));
    const [adSets, ads] = await Promise.all([
      prisma.adSet.findMany({ where: { campaignId: c.id }, orderBy: { createdAt: "asc" } }),
      prisma.ad.findMany({ where: { campaignId: c.id }, orderBy: { createdAt: "asc" } }),
    ]);

    const results = await adResults(ads.map((a) => a.id), days);

    const adRows = ads.map((a: Ad) => {
      const totals = results.totals(a.id);
      return {
        id: a.id,
        adSetId: a.adSetId,
        externalId: a.externalId,
        name: a.name,
        status: a.status,
        effectiveStatus: a.effectiveStatus,
        format: a.format,
        imageUrl: a.imageUrl,
        headline: a.headline,
        body: a.body,
        callToAction: a.callToAction,
        linkUrl: a.linkUrl,
        description: a.description,
        videoId: a.videoId,
        pageName: a.pageName ?? c.adAccount.accountName ?? null,
        cards: Array.isArray(a.cards) ? (a.cards as unknown as { imageUrl: string | null; headline: string; description: string; link: string }[]) : null,
        reach30d: a.reach30d,
        frequency30d: a.frequency30d,
        totals,
        fatigue: results.fatigue(a.id, a.frequency30d),
        switchOn: ownStatus(a) === "ACTIVE",
        statusBlocker: childStatusBlocker(c, a),
      };
    });

    const adSetRows = adSets.map((s: AdSet) => {
      const mine = adRows.filter((a) => a.adSetId === s.id);
      const totals = mine.reduce((acc, a) => {
        (Object.keys(acc) as (keyof Totals)[]).forEach((k) => (acc[k] += a.totals[k]));
        return acc;
      }, zero());
      return {
        id: s.id,
        externalId: s.externalId,
        name: s.name,
        status: s.status,
        effectiveStatus: s.effectiveStatus,
        dailyBudget: s.dailyBudget === null ? null : Number(s.dailyBudget),
        lifetimeBudget: s.lifetimeBudget === null ? null : Number(s.lifetimeBudget),
        optimizationGoal: s.optimizationGoal,
        learningStage: s.learningStage,
        audience: audienceLine(s.targeting),
        reach30d: s.reach30d,
        frequency30d: s.frequency30d,
        adCount: mine.length,
        totals,
        switchOn: ownStatus(s) === "ACTIVE",
        budgetBlocker: adSetBudgetBlocker(c, s),
        statusBlocker: childStatusBlocker(c, s),
      };
    });

    res.json({
      platform: c.platform,
      syncedAt: c.adAccount.lastSyncedAt,
      days,
      // One budget for the whole campaign (campaign budget optimisation).
      campaignBudget: !c.externalAdSetId && Number(c.budget) > 0 && adSets.every((s) => s.dailyBudget === null && s.lifetimeBudget === null),
      adSets: adSetRows,
      ads: adRows,
    });
  } catch (err) {
    next(err);
  }
});

const parseStatus = (v: unknown) => (v === "ACTIVE" || v === "PAUSED" ? v : null);

/** POST /campaigns/:id/adsets/:adSetId/status { status: "ACTIVE" | "PAUSED" } */
router.post("/:id/adsets/:adSetId/status", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const c = await loadCampaign(req);
    const status = parseStatus(req.body?.status);
    if (!status) return res.status(400).json({ error: "status must be ACTIVE or PAUSED." });
    const s = await prisma.adSet.findFirst({ where: { id: req.params.adSetId, campaignId: c.id } });
    if (!s) return res.status(404).json({ error: "Ad set not found." });
    const was = ownStatus(s);
    if (was === status) return res.json({ ok: true });
    await setAdSetStatus(c, s, status);
    await changeLog.record({
      workspaceId: c.workspaceId,
      campaignId: c.id,
      campaignName: c.name,
      clientId: c.adAccount.clientId,
      actorType: "USER",
      userId: req.dbUserId,
      action: "adset.status",
      before: { adSetId: s.id, name: s.name, status: was },
      after: { adSetId: s.id, name: s.name, status },
      platformPushed: true,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** POST /campaigns/:id/adsets/:adSetId/budget { dailyBudget: number } */
router.post("/:id/adsets/:adSetId/budget", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const c = await loadCampaign(req);
    const amount = Number(req.body?.dailyBudget);
    const s = await prisma.adSet.findFirst({ where: { id: req.params.adSetId, campaignId: c.id } });
    if (!s) return res.status(404).json({ error: "Ad set not found." });
    const before = Number(s.dailyBudget);
    if (Math.abs(before - amount) < 0.01) return res.json({ ok: true });
    await setAdSetDailyBudget(c, s, amount);
    await changeLog.record({
      workspaceId: c.workspaceId,
      campaignId: c.id,
      campaignName: c.name,
      clientId: c.adAccount.clientId,
      currency: c.adAccount.currency,
      actorType: "USER",
      userId: req.dbUserId,
      action: "adset.budget",
      before: { adSetId: s.id, name: s.name, dailyBudget: before },
      after: { adSetId: s.id, name: s.name, dailyBudget: amount },
      platformPushed: true,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** GET /campaigns/:id/ads/:adId/play — a fresh playable link for a video ad (Meta or TikTok). */
router.get("/:id/ads/:adId/play", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const c = await loadCampaign(req);
    res.set("Cache-Control", "no-store");
    res.json(await playAd(c.workspaceId, c.id, req.params.adId));
  } catch (err) {
    if (err instanceof PlayError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/** POST /campaigns/:id/ads/:adId/status { status: "ACTIVE" | "PAUSED" } */
router.post("/:id/ads/:adId/status", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const c = await loadCampaign(req);
    const status = parseStatus(req.body?.status);
    if (!status) return res.status(400).json({ error: "status must be ACTIVE or PAUSED." });
    const ad = await prisma.ad.findFirst({ where: { id: req.params.adId, campaignId: c.id } });
    if (!ad) return res.status(404).json({ error: "Ad not found." });
    const was = ownStatus(ad);
    if (was === status) return res.json({ ok: true });
    await setAdStatus(c, ad, status);
    await changeLog.record({
      workspaceId: c.workspaceId,
      campaignId: c.id,
      campaignName: c.name,
      clientId: c.adAccount.clientId,
      actorType: "USER",
      userId: req.dbUserId,
      action: "ad.status",
      before: { adId: ad.id, name: ad.name, status: was },
      after: { adId: ad.id, name: ad.name, status },
      platformPushed: true,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /campaigns/:id/ads { creativeId } — add a library creative to the
 * campaign. Live on Meta: a new ad in its ad set, with the same text, link,
 * button and Page as the ad already there (as A/B tests do). Live on TikTok:
 * a library video as a new ad in its ad group, with the text, link, button
 * and name/logo of the ad there. A Meta draft: the creative is linked to it,
 * to be used when it's published.
 */
router.post("/:id/ads", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const c = await loadCampaign(req);
    const creativeId = typeof req.body?.creativeId === "string" ? req.body.creativeId : "";
    const accountClient = c.adAccount.clientId;
    const lib = creativeId
      ? await prisma.creative.findFirst({ where: { id: creativeId, workspaceId: c.workspaceId, ...(accountClient ? { OR: [{ clientId: null }, { clientId: accountClient }] } : {}) } })
      : null;
    if (!lib) return res.status(404).json({ error: "Creative not found." });
    if (c.platform !== "META" && c.platform !== "TIKTOK") return res.status(409).json({ error: "Advertix can add ads on Meta and TikTok only for now." });
    const entry = { workspaceId: c.workspaceId, campaignId: c.id, campaignName: c.name, clientId: accountClient, actorType: "USER" as const, userId: req.dbUserId };

    if (c.platform === "TIKTOK") {
      const problem = tiktokCreativeProblem(lib);
      if (problem) return res.status(409).json({ error: problem });
      if (!c.externalId) return res.status(409).json({ error: "For a TikTok draft, pick the video in the campaign wizard when you publish it." });
      if (isSmartPlus(c)) return res.status(409).json({ error: "Smart+ campaigns pick their own creatives. Add videos in TikTok Ads Manager." });
      const blocked = statusBlocker(c);
      if (blocked) return res.status(409).json({ error: blocked });
      const group = await datesAdSet(c, "ads");
      if ("blocker" in group) return res.status(409).json({ error: group.blocker });
      const found = await tiktokBaseAd(c.id, group.adSetId);
      if ("problem" in found) return res.status(409).json({ error: found.problem });
      const made = await createTikTokLibraryAd(c, { adGroupId: group.adSetId, base: found.ad, lib, adName: `${c.name} — ${lib.name}` });
      await prisma.creative.update({ where: { id: lib.id }, data: { campaignId: c.id, status: "APPROVED" } });
      await changeLog.record({ ...entry, action: "ad.create", after: { adId: made.adId, creative: lib.name }, platformPushed: true });
      return res.status(201).json({ ok: true, adId: made.adId, notes: made.notes });
    }

    if (!c.externalId) {
      // A draft publishes one ad: this creative replaces any other linked to it.
      await prisma.$transaction([
        prisma.creative.updateMany({ where: { campaignId: c.id, id: { not: lib.id } }, data: { campaignId: null } }),
        prisma.creative.update({ where: { id: lib.id }, data: { campaignId: c.id } }),
      ]);
      await changeLog.record({ ...entry, action: "campaign.creative", after: { creativeId: lib.id, creative: lib.name } });
      return res.json({ ok: true, draft: true });
    }

    const blocker = statusBlocker(c);
    if (blocker) return res.status(409).json({ error: blocker });
    const set = await datesAdSet(c, "ads");
    if ("blocker" in set) return res.status(409).json({ error: set.blocker });
    const found = await baseAdFor(c.id, set.adSetId);
    if ("problem" in found) return res.status(409).json({ error: found.problem });
    const base = found.ad;

    const token = metaService.decryptToken(c.adAccount.accessToken);
    let made: { adId: string };
    try {
      const pageId = await campaignPageId(c, base, token);
      if (!pageId) return res.status(409).json({ error: "Advertix couldn't find which Facebook Page this campaign's ad uses. Sync the account (Connections → Sync now) and try again." });
      const name = `${c.name} — ${lib.name}`;
      made = await createLibraryAd(token, c, { adSetId: found.adSetId, pageId, base, lib, creativeName: name, adName: name, status: base.status === "ACTIVE" ? "ACTIVE" : "PAUSED", apiBase: apiBase(req), carousel: true });
    } catch (err) {
      if (err instanceof ActionError) throw err;
      await noteMetaWrite(c.adAccount, err);
      const f = isMetaError(err) ? friendlyMetaError(err) : { status: 502, message: "Couldn't add the ad on Meta. Nothing was changed.", detail: err instanceof Error ? err.message : String(err) };
      console.error(`[campaigns/ads] add ad to ${c.id} failed: ${f.detail}`);
      return res.status(f.status).json({ error: f.message });
    }
    await noteMetaWrite(c.adAccount, null);
    await prisma.creative.update({ where: { id: lib.id }, data: { campaignId: c.id, status: "APPROVED" } });
    await changeLog.record({ ...entry, action: "ad.create", after: { adId: made.adId, creative: lib.name }, platformPushed: true });
    void syncService.syncMetaCampaignStructure(c.id).catch((err) => console.error(`[campaigns/ads] refresh ${c.id}:`, err instanceof Error ? err.message : err));
    res.status(201).json({ ok: true, adId: made.adId });
  } catch (err) {
    next(err);
  }
});

export default router;
