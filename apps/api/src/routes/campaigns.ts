import { Router, type Request, type Response, type NextFunction } from "express";
import {
  Prisma,
  type Platform,
  type CampaignStatus,
  type BudgetType,
} from "@prisma/client";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { requireWorkspace } from "../lib/workspace";
import { campaignClientWhere, parseClientScope } from "../lib/clients";
import { META_DESTINATIONS, destinationsFor, metaService, needsInstagram, normalizePhone, type MetaDestination, type MetaTargeting } from "../services/meta.service";
import { ensureImageOnAccount, resolveGeoOverlaps } from "../services/meta-publish.service";
import { isMetaError, isNetworkError, friendlyMetaError } from "../lib/meta-errors";
import { changeLog } from "../services/change-log.service";
import { noteMetaWrite } from "../services/meta-security.service";
import { syncService } from "../services/sync.service";
import { metaEndTime, metaStartTime, tiktokSchedule } from "../lib/schedule-time";
import { checkTikTokPublish, libraryVideoForPublish, publishToTikTok, saveTikTokPublish, tiktokBudgetFloor, TikTokPublishError, type TikTokPublishPayload } from "../services/tiktok-publish.service";
import { tiktokFromAudience } from "../lib/tiktok-audience";
import { ensureMetaVideo, LibraryVideoError, onTikTok as libraryVideoOnTikTok } from "../services/library-video.service";
import { ActionError, type CampaignWithAccount, canChange, datesAdSet, deleteOnTikTok, editOnTikTok, platformName, setTikTokAudience, setTikTokCampaignStatus, statusBlocker, tiktokAudienceTarget } from "../services/campaign-actions.service";

/** Pull a just-published / launched campaign's ad sets and ads (B4). Never blocks the response. */
function refreshStructure(campaignId: string) {
  void syncService.syncMetaCampaignStructure(campaignId).catch((err) => {
    console.error(`[campaigns] ad set refresh for ${campaignId} failed (non-fatal):`, err instanceof Error ? err.message : err);
  });
}

const router = Router();
router.use(requireAuth);

const PLATFORMS: ReadonlyArray<Platform> = [
  "META",
  "GOOGLE",
  "TIKTOK",
  "LINKEDIN",
  "YOUTUBE",
  "SNAPCHAT",
  "PINTEREST",
  "X",
];
const STATUSES: ReadonlyArray<CampaignStatus> = [
  "DRAFT",
  "ACTIVE",
  "PAUSED",
  "ENDED",
];
const BUDGET_TYPES: ReadonlyArray<BudgetType> = ["DAILY", "LIFETIME"];

function isPlatform(v: unknown): v is Platform {
  return typeof v === "string" && PLATFORMS.includes(v as Platform);
}
function isStatus(v: unknown): v is CampaignStatus {
  return typeof v === "string" && STATUSES.includes(v as CampaignStatus);
}
function isBudgetType(v: unknown): v is BudgetType {
  return typeof v === "string" && BUDGET_TYPES.includes(v as BudgetType);
}

function parseDate(value: unknown): Date | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Is this a destination Meta will accept? Meta rejects anything that isn't
 * http(s) with a hostname, and answers with a generic code-100 that gives the
 * user no idea the URL was the problem — so we check it ourselves first.
 */
function isValidDestinationUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  // Reject "https://" with nothing after it, and bare hostnames with no dot
  // ("https://localhost" can't be crawled by Meta's link checker).
  return url.hostname.includes(".") && !url.hostname.endsWith(".");
}

/**
 * POST /campaigns/:id/publish for TikTok (phase 3): a campaign, ad group and
 * Spark Ad, all switched off until Launch. Same answer shape as Meta's, so
 * the wizard and campaign page handle both.
 */
async function publishTikTok(req: Request, res: Response, workspaceId: string, campaign: CampaignWithAccount) {
  try {
    const payload = { ...((req.body ?? {}) as TikTokPublishPayload) };
    // A library video (Command): everything else checked first, then the video copied into this advertiser.
    const v = payload.kind === "video" && payload.video && typeof payload.video === "object" ? payload.video : null;
    if (v && !v.videoId && typeof v.libraryCreativeId === "string" && v.libraryCreativeId) {
      checkTikTokPublish(campaign, { ...payload, video: { ...v, videoId: "pending" } });
      payload.video = { ...v, ...(await libraryVideoForPublish(campaign, v.libraryCreativeId)) };
    }
    const r = await publishToTikTok(campaign, payload);
    const updated = await saveTikTokPublish(campaign, r);
    await changeLog.record({
      workspaceId,
      campaignId: campaign.id,
      campaignName: updated.name,
      clientId: campaign.adAccount.clientId,
      actorType: "USER",
      userId: req.dbUserId,
      action: "campaign.publish",
      after: { externalId: r.campaignId, status: "PAUSED" },
      platformPushed: true,
    });
    return res.status(201).json({ success: true, campaign: updated, tiktok: { campaignId: r.campaignId, adGroupId: r.adGroupId, adId: r.adId } });
  } catch (err) {
    if (!(err instanceof TikTokPublishError)) throw err;
    // Keep what was picked on the draft, so a retry (any browser, or Command) starts from it.
    const kept = tiktokDraftOf(req.body);
    // Checks before anything was sent (no `step`) aren't a failed publish.
    if (err.step || kept) {
      await prisma.campaign
        .update({ where: { id: campaign.id }, data: { ...(err.step ? { publishError: err.message } : {}), ...(kept && !campaign.externalId ? { targeting: kept } : {}) } })
        .catch(() => undefined);
    }
    if (err.step) console.error(`[campaigns/publish] TikTok FAILED at "${err.step}": ${err.detail ?? err.message}`);
    return res.status(err.status).json({ error: err.message, title: err.title ?? "TikTok error", ...(err.action ? { action: err.action } : {}), detail: err.detail, step: err.step ?? null, fixStep: err.fixStep });
  }
}

/** Bounded text, or undefined. */
const keepText = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const keepObj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * A TikTok publish body as the draft's targeting: countries, ages and gender
 * in TikTok terms, plus the ad (video or post, name and logo, text, link,
 * pixel) under `publishDraft`. Only known fields, bounded. Null: no countries.
 */
function tiktokDraftOf(body: unknown): Prisma.InputJsonValue | null {
  const b = keepObj(body);
  if (!b) return null;
  const codes = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[A-Z0-9_]{2,16}$/.test(x)).slice(0, 60) : []);
  const countries = codes(b.countries);
  if (!countries.length) return null;
  const gender = b.gender === "FEMALE" || b.gender === "MALE" ? b.gender : "ALL";
  const video = keepObj(b.video);
  const identity = keepObj(b.identity);
  const post = keepObj(b.post);
  const pick = (o: Record<string, unknown> | null, keys: string[]) => (o ? Object.fromEntries(keys.map((k) => [k, keepText(o[k], 1000)]).filter(([, v]) => v !== undefined)) : undefined);
  const publishDraft = {
    kind: b.kind === "post" ? "post" : "video",
    video: pick(video, ["videoId", "coverImageId", "coverUrl", "name", "libraryCreativeId"]),
    identity: pick(identity, ["identityId", "displayName", "avatarUrl"]),
    post: pick(post, ["itemId", "identityId", "identityType", "text", "posterUrl", "accountName"]),
    adText: keepText(b.adText, 200),
    landingUrl: keepText(b.landingUrl, 2000),
    callToAction: keepText(b.callToAction, 40),
    pixelId: keepText(b.pixelId, 40),
    optimizationEvent: keepText(b.optimizationEvent, 40),
  };
  return JSON.parse(JSON.stringify({ countries, ages: codes(b.ages), gender, publishDraft })) as Prisma.InputJsonValue;
}

/**
 * Safe ad-account fields to embed in client-facing campaign responses. NEVER
 * include accessToken/refreshToken — those must not leave the server. Use this
 * everywhere a campaign is returned to the browser with its adAccount.
 */
const AD_ACCOUNT_PUBLIC_SELECT = {
  platform: true,
  accountName: true,
  accountId: true,
  currency: true,
  timezone: true,
  minDailyBudget: true,
  clientId: true,
} as const;

/**
 * The saved audience a campaign's targeting came from (A9). undefined = leave
 * unchanged, null = clear; an id outside the workspace is ignored (null).
 */
async function parseAudienceId(value: unknown, workspaceId: string): Promise<string | null | undefined> {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) return null;
  const found = await prisma.audience.findFirst({ where: { id: value, workspaceId }, select: { id: true } });
  return found?.id ?? null;
}

/**
 * GET /campaigns
 */
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const { platform, status, search } = req.query;
    const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
    // Up to 500 so the Campaigns grid can load a workspace in one request and
    // filter / sort / count client-side.
    const limit = Math.min(
      500,
      Math.max(1, parseInt(String(req.query.limit ?? "12"), 10) || 12)
    );
    // ?days=N → totals cover the last N days instead of the campaign's lifetime.
    const daysRaw = parseInt(String(req.query.days ?? ""), 10);
    const totalsSince =
      Number.isFinite(daysRaw) && daysRaw > 0
        ? new Date(Date.now() - Math.min(365, daysRaw) * 24 * 60 * 60 * 1000)
        : null;

    const clientScope = await parseClientScope(req, workspace.id);
    const where: Prisma.CampaignWhereInput = {
      workspaceId: workspace.id,
      ...campaignClientWhere(clientScope),
    };
    if (isPlatform(platform)) where.platform = platform;
    else if (typeof platform === "string" && platform.includes(",")) {
      // Several platforms: ?platform=META,TIKTOK (unknown ones are ignored).
      const list = platform.split(",").filter(isPlatform);
      if (list.length) where.platform = { in: list };
    }
    if (isStatus(status)) where.status = status;
    if (typeof search === "string" && search.trim() !== "") {
      where.name = { contains: search.trim(), mode: "insensitive" };
    }

    const includeLatestMetrics =
      req.query.includeLatestMetrics === "true";

    const [total, campaigns] = await Promise.all([
      prisma.campaign.count({ where }),
      prisma.campaign.findMany({
        where,
        include: {
          adAccount: { select: AD_ACCOUNT_PUBLIC_SELECT },
          _count: { select: { metrics: true } },
          hoursWindow: { select: { from: true, to: true, pausedAt: true } },
          ...(includeLatestMetrics
            ? {
                metrics: {
                  orderBy: { date: "desc" as const },
                  take: 1,
                },
              }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    // Aggregate lifetime totals (sum of every CampaignMetric row) per
    // campaign so cards/tables show cumulative spend instead of just the
    // last day's. One groupBy keeps it cheap regardless of how many
    // campaigns the page returns.
    let totalsByCampaignId: Record<
      string,
      {
        spend: number;
        impressions: number;
        clicks: number;
        conversions: number;
        revenue: number;
      }
    > = {};
    if (campaigns.length > 0) {
      const agg = await prisma.campaignMetrics.groupBy({
        by: ["campaignId"],
        where: {
          campaignId: { in: campaigns.map((c) => c.id) },
          ...(totalsSince ? { date: { gte: totalsSince } } : {}),
        },
        _sum: {
          spend: true,
          impressions: true,
          clicks: true,
          conversions: true,
          revenue: true,
        },
      });
      totalsByCampaignId = Object.fromEntries(
        agg.map((row) => [
          row.campaignId,
          {
            spend: Number(row._sum.spend ?? 0),
            impressions: row._sum.impressions ?? 0,
            clicks: row._sum.clicks ?? 0,
            conversions: row._sum.conversions ?? 0,
            revenue: Number(row._sum.revenue ?? 0),
          },
        ])
      );
    }

    // Meta learning phase (B4): LEARNING if any active ad set is still
    // learning, LIMITED if one is stuck ("learning limited").
    const learningByCampaign: Record<string, "LEARNING" | "LIMITED"> = {};
    if (campaigns.length > 0) {
      const learningSets = await prisma.adSet.findMany({
        where: { campaignId: { in: campaigns.map((c) => c.id) }, status: "ACTIVE", learningStage: { in: ["LEARNING", "FAIL"] } },
        select: { campaignId: true, learningStage: true },
      });
      for (const s of learningSets) {
        if (s.learningStage === "LEARNING") learningByCampaign[s.campaignId] = "LEARNING";
        else learningByCampaign[s.campaignId] ??= "LIMITED";
      }
    }

    const enriched = campaigns.map(({ hoursWindow, ...c }) => ({
      ...c,
      learning: learningByCampaign[c.id] ?? null,
      hoursOff: hoursOffOf({ status: c.status, hoursWindow }),
      totals: totalsByCampaignId[c.id] ?? {
        spend: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        revenue: 0,
      },
    }));

    res.json({
      campaigns: enriched,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    next(err);
  }
});

/** Switched off right now by smart hours on Autopilot (it switches back on at `to`, account time): { from, to }, else null. */
const hoursOffOf = (c: { status: string; hoursWindow: { from: number; to: number; pausedAt: Date | null } | null }) =>
  c.status === "PAUSED" && c.hoursWindow?.pausedAt ? { from: c.hoursWindow.from, to: c.hoursWindow.to } : null;

/**
 * POST /campaigns
 */
router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const {
      name,
      platform,
      objective,
      budget,
      budgetType,
      startDate,
      endDate,
      adAccountId,
      targeting,
    } = req.body ?? {};

    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "name is required" });
    }
    if (!isPlatform(platform)) {
      return res.status(400).json({ error: "Invalid or missing platform" });
    }
    if (typeof objective !== "string" || !objective.trim()) {
      return res.status(400).json({ error: "objective is required" });
    }
    const budgetNumber = Number(budget);
    if (!Number.isFinite(budgetNumber) || budgetNumber <= 0) {
      return res
        .status(400)
        .json({ error: "budget must be a positive number" });
    }
    if (typeof adAccountId !== "string" || !adAccountId.trim()) {
      return res
        .status(400)
        .json({ error: "adAccountId is required to create a campaign" });
    }
    const bt: BudgetType = isBudgetType(budgetType) ? budgetType : "DAILY";

    const account = await prisma.adAccount.findFirst({
      where: { id: adAccountId, workspaceId: workspace.id },
    });
    if (!account) {
      return res
        .status(404)
        .json({ error: "Ad account not found in this workspace" });
    }
    if (account.platform !== platform) {
      return res
        .status(400)
        .json({ error: "platform does not match the selected ad account" });
    }

    const campaign = await prisma.campaign.create({
      data: {
        workspaceId: workspace.id,
        adAccountId,
        platform,
        name: name.trim(),
        objective: objective.trim(),
        budget: new Prisma.Decimal(budgetNumber.toFixed(2)),
        budgetType: bt,
        startDate: parseDate(startDate),
        endDate: parseDate(endDate),
        // A TikTok draft from the wizard keeps its choices in TikTok terms, bounded (see tiktokDraftOf).
        targeting:
          platform === "TIKTOK" && targeting && typeof targeting === "object" && "kind" in targeting
            ? (tiktokDraftOf(targeting) ?? Prisma.JsonNull)
            : (targeting ?? Prisma.JsonNull),
        status: "DRAFT",
        audienceId: (await parseAudienceId(req.body?.audienceId, workspace.id)) ?? null,
      },
    });

    await changeLog.record({
      workspaceId: workspace.id,
      campaignId: campaign.id,
      campaignName: campaign.name,
      clientId: account.clientId,
      actorType: "USER",
      userId: req.dbUserId,
      action: "campaign.create",
    });
    res.status(201).json(campaign);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /campaigns/:id
 */
router.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const campaign = await prisma.campaign.findFirst({
      where: { id: req.params.id, workspaceId: workspace.id },
      include: {
        // Restricted select — the previous `adAccount: true` leaked the
        // encrypted accessToken/refreshToken to the browser.
        adAccount: { select: AD_ACCOUNT_PUBLIC_SELECT },
        metrics: { orderBy: { date: "desc" }, take: 30 },
        hoursWindow: { select: { from: true, to: true, pausedAt: true } },
        // A draft's saved audience (its targeting is applied at publish), for the details card.
        audience: { select: { id: true, name: true, targeting: true } },
      },
    });
    if (!campaign) {
      return res.status(404).json({ error: "Campaign not found" });
    }
    // Lifetime totals on detail too — convenient for the metric cards.
    const agg = await prisma.campaignMetrics.aggregate({
      where: { campaignId: campaign.id },
      _sum: {
        spend: true,
        impressions: true,
        clicks: true,
        conversions: true,
        revenue: true,
      },
    });
    const { hoursWindow, ...rest } = campaign;
    res.json({
      ...rest,
      hoursOff: hoursOffOf({ status: campaign.status, hoursWindow }),
      // TikTok's smallest daily budget where this campaign's budget sits (ad group ~$20, campaign ~$50).
      ...(campaign.platform === "TIKTOK" ? { tiktokBudgetFloor: await tiktokBudgetFloor(campaign) } : {}),
      totals: {
        spend: Number(agg._sum.spend ?? 0),
        impressions: agg._sum.impressions ?? 0,
        clicks: agg._sum.clicks ?? 0,
        conversions: agg._sum.conversions ?? 0,
        revenue: Number(agg._sum.revenue ?? 0),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /campaigns/:id
 */
router.put("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const existing = await prisma.campaign.findFirst({
      where: { id: req.params.id, workspaceId: workspace.id },
      include: { adAccount: true },
    });
    if (!existing) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    const { name, status, budget, budgetType, startDate, endDate, targeting } =
      req.body ?? {};

    const data: Prisma.CampaignUpdateInput = {};
    if (typeof name === "string" && name.trim()) data.name = name.trim();
    if (isStatus(status)) data.status = status;
    if (budget !== undefined) {
      const n = Number(budget);
      if (!Number.isFinite(n) || n <= 0) {
        return res
          .status(400)
          .json({ error: "budget must be a positive number" });
      }
      data.budget = new Prisma.Decimal(n.toFixed(2));
    }
    if (isBudgetType(budgetType)) data.budgetType = budgetType;
    if (startDate !== undefined) data.startDate = parseDate(startDate);
    if (endDate !== undefined) data.endDate = parseDate(endDate);
    // A lifetime budget is spread over the days to the end date, so it needs one.
    const nextType = isBudgetType(budgetType) ? budgetType : existing.budgetType;
    if (nextType === "LIFETIME" && existing.externalId && (endDate !== undefined ? !parseDate(endDate) : budgetType !== undefined && !existing.endDate)) {
      return res.status(400).json({ error: "A lifetime budget needs an end date. Set one, or switch to a daily budget." });
    }
    const s0 = startDate !== undefined ? parseDate(startDate) : existing.startDate;
    const e0 = endDate !== undefined ? parseDate(endDate) : existing.endDate;
    if ((startDate !== undefined || endDate !== undefined) && s0 && e0 && e0 < s0) {
      return res.status(400).json({ error: "The end date is before the start date." });
    }
    if (targeting !== undefined) {
      // A TikTok campaign keeps TikTok's terms (countries, age groups, gender), also when a saved audience is applied to a draft.
      // An unpublished TikTok draft from the wizard also keeps its ad (video, name and logo, text, link) for the next try.
      const tiktokKept = existing.platform === "TIKTOK" && !existing.externalId && targeting && typeof targeting === "object" && "kind" in targeting ? tiktokDraftOf(targeting) : null;
      data.targeting =
        targeting === null
          ? Prisma.JsonNull
          : existing.platform === "TIKTOK"
            ? (tiktokKept ?? (tiktokFromAudience(targeting).targeting as unknown as Prisma.InputJsonValue))
            : targeting;
    }
    const audienceId = await parseAudienceId(req.body?.audienceId, workspace.id);
    if (audienceId !== undefined) data.audience = audienceId ? { connect: { id: audienceId } } : { disconnect: true };

    // Push the edit to Meta BEFORE committing locally, so a rejection leaves
    // our row matching what Meta actually has. Writing locally first would let
    // the UI report a budget Meta never accepted — the user then believes they
    // changed their spend and they haven't.
    //
    // Which object takes which field matters: name and status live on the
    // campaign, but budget and schedule live on the AD SET, because publish
    // deliberately creates the campaign without a budget.
    if (existing.platform === "META" && existing.externalId) {
      const token = metaService.decryptToken(existing.adAccount.accessToken);
      const nextName = typeof data.name === "string" ? data.name : undefined;
      // DRAFT/ENDED have no Meta equivalent — only ACTIVE/PAUSED map across.
      const nextStatus =
        status === "ACTIVE" || status === "PAUSED"
          ? (status as "ACTIVE" | "PAUSED")
          : undefined;

      const budgetChanged =
        budget !== undefined && Number(budget) !== Number(existing.budget);
      const effectiveBudgetType = isBudgetType(budgetType)
        ? budgetType
        : existing.budgetType;
      const startChanged =
        startDate !== undefined &&
        parseDate(startDate)?.getTime() !== existing.startDate?.getTime();
      const endChanged =
        endDate !== undefined &&
        parseDate(endDate)?.getTime() !== existing.endDate?.getTime();

      // Synced from Ads Manager (no ad set of ours): a campaign budget (CBO)
      // is stored on the campaign, so it's changed there; dates live on the
      // ad sets, so they're changed on its only ad set.
      const campaignBudget = !existing.externalAdSetId && Number(existing.budget) > 0;
      if (budgetChanged && !existing.externalAdSetId && !campaignBudget) {
        return res.status(409).json({
          error: "This campaign's budget is set on its ad sets. Change it per ad set in the Ad sets tab.",
        });
      }
      // A new audience (targeting sent explicitly) replaces the ad set's on
      // Meta. Sending only audienceId keeps its old meaning: a label here.
      const targetingChanged =
        targeting !== undefined &&
        targeting !== null &&
        typeof targeting === "object" &&
        !Array.isArray(targeting) &&
        JSON.stringify(targeting) !== JSON.stringify(existing.targeting ?? null);
      if (targetingChanged) {
        const t = targeting as MetaTargeting;
        const geo = t.geo_locations;
        const hasGeo = (geo?.countries?.length ?? 0) + (geo?.cities?.length ?? 0) + (geo?.regions?.length ?? 0) + (geo?.zips?.length ?? 0) > 0;
        if (!hasGeo && !(t.custom_audiences?.length ?? 0) && !(t.saved_audiences?.length ?? 0)) {
          return res.status(400).json({ error: "This audience has no location or custom audience, so Meta wouldn't know where to show the ads. Add a country or city to it first." });
        }
      }
      let datesSetId: string | null = existing.externalAdSetId;
      if ((startChanged || endChanged || targetingChanged) && !datesSetId) {
        const d = await datesAdSet(existing, startChanged || endChanged ? "dates" : "audience");
        if ("blocker" in d) return res.status(409).json({ error: d.blocker });
        datesSetId = d.adSetId;
      }

      try {
        const n = Number(budget);
        const newTargeting = targetingChanged ? (await resolveGeoOverlaps(token, targeting as MetaTargeting)).targeting : undefined;
        const ownBudget =
          budgetChanged && campaignBudget
            ? effectiveBudgetType === "DAILY"
              ? { dailyBudget: n }
              : { lifetimeBudget: n }
            : {};
        if (nextName || nextStatus || budgetChanged && campaignBudget) {
          await metaService.updateCampaign(token, existing.externalId, {
            name: nextName,
            status: nextStatus,
            ...ownBudget,
          });
        }

        if (existing.externalAdSetId) {
          await metaService.updateAdSet(token, existing.externalAdSetId, {
            name: nextName ? `${nextName} — Ad Set` : undefined,
            status: nextStatus,
            ...(budgetChanged && effectiveBudgetType === "DAILY"
              ? { dailyBudget: n }
              : {}),
            ...(budgetChanged && effectiveBudgetType === "LIFETIME"
              ? { lifetimeBudget: n }
              : {}),
            // Calendar days → 00:00 / 23:59:59 in the ad account's time zone.
            ...(startChanged
              ? { startTime: metaStartTime(parseDate(startDate), existing.adAccount.timezone) }
              : {}),
            ...(endChanged
              ? { endTime: metaEndTime(parseDate(endDate), existing.adAccount.timezone) ?? "0" }
              : {}),
            ...(newTargeting ? { targeting: newTargeting } : {}),
          });
        } else if (datesSetId && (startChanged || endChanged || newTargeting)) {
          await metaService.updateAdSet(token, datesSetId, {
            ...(newTargeting ? { targeting: newTargeting } : {}),
            ...(startChanged
              ? { startTime: metaStartTime(parseDate(startDate), existing.adAccount.timezone) }
              : {}),
            ...(endChanged
              ? { endTime: metaEndTime(parseDate(endDate), existing.adAccount.timezone) ?? "0" }
              : {}),
          });
        }
        // A write that worked clears an earlier Meta security-check flag.
        await noteMetaWrite(existing.adAccount, null);
        if (datesSetId && (startChanged || endChanged || newTargeting)) {
          await prisma.adSet.updateMany({
            where: { campaignId: existing.id, externalId: datesSetId },
            data: {
              ...(startChanged ? { startTime: parseDate(startDate) } : {}),
              ...(endChanged ? { endTime: parseDate(endDate) } : {}),
              ...(newTargeting ? { targeting: newTargeting as unknown as Prisma.InputJsonValue } : {}),
            },
          });
        }
      } catch (err) {
        const friendly = isMetaError(err)
          ? friendlyMetaError(err)
          : {
              status: 502,
              message: "Couldn't save this change on Meta — nothing was changed.",
              detail: err instanceof Error ? err.message : String(err),
            };
        await noteMetaWrite(existing.adAccount, err);
        console.error(`[campaigns/update] Meta update failed: ${friendly.detail}`);
        return res
          .status(friendly.status)
          .json({ error: friendly.message, detail: friendly.detail });
      }
    } else if (existing.platform === "TIKTOK" && existing.externalId) {
      // TikTok (phase 2), pushed first like Meta: name and budget live on the
      // campaign, dates on its ad group, and the switch on the campaign.
      const blocker = statusBlocker(existing);
      if (blocker) return res.status(409).json({ error: blocker });
      const budgetChanged = budget !== undefined && Number(budget) !== Number(existing.budget);
      const startChanged = startDate !== undefined && parseDate(startDate)?.getTime() !== existing.startDate?.getTime();
      const endChanged = endDate !== undefined && parseDate(endDate)?.getTime() !== existing.endDate?.getTime();
      const targetingChanged =
        targeting !== undefined && targeting !== null && JSON.stringify(targeting) !== JSON.stringify(existing.targeting ?? null);
      // An audience: its countries, ages and gender go to the campaign's one ad group.
      let audienceGroup: string | undefined;
      if (targetingChanged) {
        const g = await tiktokAudienceTarget(existing);
        if ("blocker" in g) return res.status(409).json({ error: g.blocker });
        audienceGroup = g.adSetId;
      }
      if (isBudgetType(budgetType) && budgetType !== existing.budgetType) {
        return res.status(409).json({ error: "TikTok can't switch a campaign between a daily and a total budget." });
      }
      if (budgetChanged && !(Number(existing.budget) > 0)) {
        return res.status(409).json({ error: "This campaign's budget is set on its ad groups. Change it per ad group in the Ad sets tab." });
      }
      let schedule: { adGroupId: string; start: string; end: string | null } | undefined;
      if (startChanged || endChanged) {
        const d = await datesAdSet(existing, "dates");
        if ("blocker" in d) return res.status(409).json({ error: d.blocker });
        const group = await prisma.adSet.findFirst({ where: { campaignId: existing.id, externalId: d.adSetId }, select: { startTime: true, endTime: true } });
        // The ad group's own start goes back as it is unless it's the one changing.
        const from = startChanged ? parseDate(startDate) : (group?.startTime ?? existing.startDate);
        const to = endChanged ? parseDate(endDate) : (group?.endTime ?? null);
        schedule = { adGroupId: d.adSetId, ...tiktokSchedule(from, to, existing.adAccount.timezone) };
      }
      try {
        if (audienceGroup) {
          // What it reached before, for the change log and Undo (a synced campaign keeps it on its ad group).
          if (existing.targeting === null) {
            const was = await prisma.adSet.findFirst({ where: { campaignId: existing.id, externalId: audienceGroup }, select: { targeting: true } });
            existing.targeting = was?.targeting ?? null;
          }
          data.targeting = (await setTikTokAudience(existing, audienceGroup, targeting)) as unknown as Prisma.InputJsonValue;
        }
        await editOnTikTok(existing, {
          name: typeof data.name === "string" && data.name !== existing.name ? data.name : undefined,
          budget: budgetChanged ? Number(budget) : undefined,
          status: status === "ACTIVE" || status === "PAUSED" ? status : undefined,
          schedule,
        });
      } catch (err) {
        if (err instanceof ActionError) return res.status(err.status).json({ error: err.message });
        throw err;
      }
      if (schedule) {
        const at = (s: string) => new Date(`${s.replace(" ", "T")}Z`);
        await prisma.adSet.updateMany({
          where: { campaignId: existing.id, externalId: schedule.adGroupId },
          data: { ...(startChanged ? { startTime: at(schedule.start) } : {}), ...(endChanged ? { endTime: schedule.end ? at(schedule.end) : null } : {}) },
        });
      }
    }

    const updated = await prisma.campaign.update({
      where: { id: existing.id },
      data,
    });
    await changeLog.recordCampaignUpdate(
      existing,
      updated,
      { actorType: "USER", userId: req.dbUserId, platformPushed: canChange(existing.platform) && Boolean(existing.externalId) },
      { clientId: existing.adAccount.clientId, currency: existing.adAccount.currency }
    );
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /campaigns/:id/duplicate  { name?, budget?, audienceId?, startDate?, endDate? }
 *
 * Copies a campaign as a local DRAFT in the same ad account — nothing is
 * created on the platform until the copy is published, so a duplicate never
 * spends by surprise. Settings, budget and targeting are copied; schedule
 * dates already in the past are dropped (the platforms reject them).
 * Creatives belong to one campaign each, so they're not carried over.
 */
router.post("/:id/duplicate", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const source = await prisma.campaign.findFirst({
      where: { id: req.params.id, workspaceId: workspace.id },
    });
    if (!source) {
      return res.status(404).json({ error: "Campaign not found" });
    }

    const { name, budget } = (req.body ?? {}) as { name?: unknown; budget?: unknown };
    const copyName =
      typeof name === "string" && name.trim() ? name.trim().slice(0, 200) : `${source.name} (copy)`.slice(0, 200);
    let copyBudget = source.budget;
    if (budget !== undefined && budget !== null && budget !== "") {
      const n = Number(budget);
      if (!Number.isFinite(n) || n <= 0) {
        return res.status(400).json({ error: "budget must be a positive number" });
      }
      copyBudget = new Prisma.Decimal(n.toFixed(2));
    }
    const now = Date.now();
    const keepFuture = (d: Date | null) => (d && d.getTime() > now ? d : null);
    // A saved audience for the copy (its targeting too, as the wizard would).
    const audienceId = await parseAudienceId(req.body?.audienceId, workspace.id);
    const audience = audienceId ? await prisma.audience.findUnique({ where: { id: audienceId }, select: { id: true, targeting: true } }) : null;
    // Synced from Ads Manager: the targeting is on its ad set, not the campaign.
    let targeting = source.targeting;
    if (targeting === null && !audience) {
      const sets = await prisma.adSet.findMany({ where: { campaignId: source.id, targeting: { not: Prisma.AnyNull } }, select: { targeting: true }, take: 2 });
      if (sets.length === 1) targeting = sets[0].targeting;
    }
    if (audience) targeting = audience.targeting;
    const startDate = req.body?.startDate !== undefined ? parseDate(req.body.startDate) : keepFuture(source.startDate);
    const endDate = req.body?.endDate !== undefined ? parseDate(req.body.endDate) : keepFuture(source.endDate);
    if (startDate && endDate && endDate <= startDate) {
      return res.status(400).json({ error: "The end date has to be after the start date." });
    }

    const copy = await prisma.campaign.create({
      data: {
        workspaceId: workspace.id,
        adAccountId: source.adAccountId,
        platform: source.platform,
        name: copyName,
        status: "DRAFT",
        objective: source.objective,
        budget: copyBudget,
        budgetType: source.budgetType,
        startDate,
        endDate,
        targeting: targeting === null ? Prisma.JsonNull : (targeting as Prisma.InputJsonValue),
        ...(audience ? { audienceId: audience.id } : {}),
      },
      include: { adAccount: { select: AD_ACCOUNT_PUBLIC_SELECT } },
    });
    await changeLog.record({
      workspaceId: workspace.id,
      campaignId: copy.id,
      campaignName: copy.name,
      clientId: copy.adAccount.clientId,
      actorType: "USER",
      userId: req.dbUserId,
      action: "campaign.duplicate",
      before: { id: source.id, name: source.name },
    });
    res.status(201).json(copy);
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /campaigns/:id
 */
router.delete(
  "/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const existing = await prisma.campaign.findFirst({
        where: { id: req.params.id, workspaceId: workspace.id },
        include: { adAccount: true },
      });
      if (!existing) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      // Delete on Meta FIRST, then locally.
      //
      // Deleting only our row leaves the campaign live on Meta, still
      // spending, and now invisible in Advertix — so the user can't even pause
      // it. Meta's delete cascades to the ad sets and ads beneath it, so this
      // one call cleans up the whole hierarchy we created at publish.
      if (existing.platform === "META" && existing.externalId) {
        const token = metaService.decryptToken(existing.adAccount.accessToken);
        try {
          await metaService.deleteObject(token, existing.externalId);
        } catch (err) {
          // Already gone on Meta (deleted in Ads Manager, or a half-finished
          // publish) — nothing to orphan, so let the local delete proceed.
          const goneOnMeta =
            isMetaError(err) &&
            (err.metaCode === 803 ||
              /does not exist|cannot be loaded|unsupported get request/i.test(
                err.metaUserMessage ?? ""
              ));
          if (!goneOnMeta) {
            // `?force=true` is the escape hatch for a Meta object that can
            // never be deleted (revoked token, closed account). It removes our
            // row knowingly, leaving the campaign on Meta — the response says
            // so so the caller can warn the user.
            if (req.query.force !== "true") {
              const friendly = isMetaError(err)
                ? friendlyMetaError(err)
                : {
                    status: 502,
                    message:
                      "Couldn't delete this campaign on Meta, so it wasn't deleted here either — it would keep spending with no way to reach it.",
                    detail: err instanceof Error ? err.message : String(err),
                  };
              console.error(
                `[campaigns/delete] Meta delete failed for ${existing.externalId}: ${friendly.detail}`
              );
              return res.status(friendly.status).json({
                error: friendly.message,
                detail: friendly.detail,
                canForce: true,
              });
            }
            console.warn(
              `[campaigns/delete] FORCED local delete of ${existing.id}; Meta campaign ${existing.externalId} still exists`
            );
          }
        }
      } else if (existing.platform === "TIKTOK" && existing.externalId) {
        // Deleted on TikTok first (its ad groups and ads go with it); left there, the next sync would bring it back.
        try {
          await deleteOnTikTok(existing);
        } catch (err) {
          if (req.query.force !== "true") {
            const e = err instanceof ActionError ? err : new ActionError(502, "Couldn't delete this campaign on TikTok, so it wasn't deleted here either.");
            return res.status(e.status).json({ error: e.message, canForce: true });
          }
          console.warn(`[campaigns/delete] FORCED local delete of ${existing.id}; TikTok campaign ${existing.externalId} still exists`);
        }
      }

      await prisma.campaign.delete({ where: { id: existing.id } });
      await changeLog.record({
        workspaceId: workspace.id,
        campaignId: null,
        campaignName: existing.name,
        clientId: existing.adAccount.clientId,
        actorType: "USER",
        userId: req.dbUserId,
        action: "campaign.delete",
        before: { id: existing.id, name: existing.name, platform: existing.platform, externalId: existing.externalId },
        platformPushed: canChange(existing.platform) && Boolean(existing.externalId),
      });
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /campaigns/:id/metrics
 */
router.get(
  "/:id/metrics",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const days = Math.max(
        1,
        Math.min(365, parseInt(String(req.query.days ?? "30"), 10) || 30)
      );
      const campaign = await prisma.campaign.findFirst({
        where: { id: req.params.id, workspaceId: workspace.id },
        select: { id: true },
      });
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      const since = new Date();
      since.setUTCDate(since.getUTCDate() - days);
      const metrics = await prisma.campaignMetrics.findMany({
        where: { campaignId: campaign.id, date: { gte: since } },
        orderBy: { date: "asc" },
      });
      res.json(metrics);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /campaigns/:id/metrics
 */
router.post(
  "/:id/metrics",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const campaign = await prisma.campaign.findFirst({
        where: { id: req.params.id, workspaceId: workspace.id },
        select: { id: true },
      });
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }

      const { date, impressions, clicks, spend, conversions, revenue } =
        req.body ?? {};
      const dateObj = parseDate(date);
      if (!dateObj) {
        return res.status(400).json({ error: "Invalid or missing date" });
      }
      const imp = Number(impressions) || 0;
      const clk = Number(clicks) || 0;
      const spn = Number(spend) || 0;
      const conv = Number(conversions) || 0;
      const rev = Number(revenue) || 0;

      const ctr = imp > 0 ? clk / imp : 0;
      const cpc = clk > 0 ? spn / clk : 0;
      const cpm = imp > 0 ? (spn / imp) * 1000 : 0;
      const roas = spn > 0 ? rev / spn : 0;

      const data = {
        impressions: imp,
        clicks: clk,
        spend: new Prisma.Decimal(spn.toFixed(2)),
        conversions: conv,
        revenue: new Prisma.Decimal(rev.toFixed(2)),
        ctr,
        cpc,
        cpm,
        roas,
      };

      const metric = await prisma.campaignMetrics.upsert({
        where: {
          campaignId_date: { campaignId: campaign.id, date: dateObj },
        },
        create: { campaignId: campaign.id, date: dateObj, ...data },
        update: data,
      });
      res.status(201).json(metric);
    } catch (err) {
      next(err);
    }
  }
);

/* ────────────────────────────────────────── */
/* Phase 1A — Publish to Meta                 */
/* ────────────────────────────────────────── */

/**
 * POST /campaigns/:id/publish
 *
 * Take a local DRAFT Meta campaign + the wizard's targeting/creative/budget
 * payload and create the full hierarchy on Meta:
 *
 *   1. Resolve image → image_hash (upload from URL or pre-uploaded hash)
 *   2. Create Campaign on Meta
 *   3. Create Ad Set
 *   4. Create Ad Creative
 *   5. Create Ad
 *
 * Each step is wrapped so a failure rolls back any prior step that
 * created a Meta-side object — otherwise we'd leak orphan campaigns into
 * the user's ad account.
 *
 * On success: returns the published campaign with its external IDs.
 * On failure: campaign stays DRAFT, `publishError` is populated.
 */
router.post(
  "/:id/publish",
  async (req: Request, res: Response, next: NextFunction) => {
    const workspace = await requireWorkspace(req.dbUserId!);
    const campaign = await prisma.campaign.findFirst({
      where: { id: req.params.id, workspaceId: workspace.id },
      // Full record (incl. encrypted accessToken) needed server-side to call
      // Meta. NEVER return this object to the client — the response uses a
      // separate `updated` query without adAccount.
      include: { adAccount: true },
    });
    if (!campaign) {
      return res.status(404).json({ error: "Campaign not found" });
    }
    if (campaign.platform === "TIKTOK") return publishTikTok(req, res, workspace.id, campaign);
    if (campaign.platform !== "META") {
      return res
        .status(400)
        .json({ error: `Advertix can't publish to ${platformName(campaign.platform)} yet. It's saved here as a draft.` });
    }
    if (campaign.externalId) {
      return res
        .status(409)
        .json({ error: "Campaign already published. Use launch/pause to control status." });
    }

    const {
      pageId,
      targeting,
      creative,
      destination: rawDestination,
    } = (req.body ?? {}) as PublishPayload;
    // Where the ad sends people; a website link ad unless the wizard says otherwise.
    const destination: MetaDestination = META_DESTINATIONS.includes(rawDestination as MetaDestination) ? (rawDestination as MetaDestination) : "WEBSITE";

    // ── Validation ──────────────────────────────────────────────────────
    if (typeof pageId !== "string" || !pageId.trim()) {
      return res.status(400).json({ error: "pageId is required" });
    }
    if (!targeting || typeof targeting !== "object") {
      return res.status(400).json({ error: "targeting is required" });
    }
    // Meta rejects an ad set with no geography ("A location is missing…")
    // unless a custom or saved audience supplies its own. Catch it here so the
    // caller gets a message naming the step to fix, rather than Meta's version
    // three API calls later — and so a direct API consumer gets the same
    // guardrail the wizard has.
    {
      const geo = targeting.geo_locations;
      const hasGeo =
        (geo?.countries?.length ?? 0) > 0 ||
        (geo?.cities?.length ?? 0) > 0 ||
        (geo?.regions?.length ?? 0) > 0 ||
        (geo?.zips?.length ?? 0) > 0;
      const hasAudience =
        (targeting.custom_audiences?.length ?? 0) > 0 ||
        (targeting.saved_audiences?.length ?? 0) > 0;
      if (!hasGeo && !hasAudience) {
        return res.status(400).json({
          error:
            "Add at least one location (country or city) in the Audience step, or pick a saved/custom audience — Meta won't run an ad set without knowing where to show it.",
          step: "audience",
        });
      }
    }
    if (!creative || typeof creative !== "object") {
      return res.status(400).json({ error: "creative is required" });
    }
    if (typeof creative.message !== "string" || !creative.message.trim()) {
      return res.status(400).json({ error: "creative.message is required" });
    }
    // Only a website ad has a link: WhatsApp, Page likes and post engagement ads don't.
    if (destination === "WEBSITE" && (typeof creative.linkUrl !== "string" || !creative.linkUrl.trim())) {
      return res.status(400).json({ error: "creative.linkUrl is required" });
    }
    if (destination === "WEBSITE" && !isValidDestinationUrl(creative.linkUrl ?? "")) {
      return res.status(400).json({
        error:
          "The destination URL isn't valid. It needs to be a full web address starting with https:// — for example https://yoursite.com/offer",
      });
    }
    // A call ad dials this number ("+", country code, number).
    const phone = destination === "CALL" ? normalizePhone(creative.phone) : null;
    if (destination === "CALL" && !phone) {
      return res.status(400).json({
        error: "Add the phone number people should call, starting with + and the country code (for example +92 300 1234567).",
        step: "ads",
      });
    }
    const hasCarouselCards = (creative.cards?.length ?? 0) >= 2;
    if (destination !== "WEBSITE" && hasCarouselCards) {
      return res.status(400).json({
        error: "A carousel needs a website link for its cards. Pick an image or video for this ad, or send people to a website.",
        step: "ads",
      });
    }
    if (
      !creative.imageUrl &&
      !creative.imageHash &&
      !creative.videoUrl &&
      !creative.videoId &&
      !hasCarouselCards &&
      !creative.libraryCreativeId
    ) {
      return res.status(400).json({
        error:
          "creative needs imageUrl, imageHash, videoUrl, videoId, cards (2-10), or libraryCreativeId",
      });
    }
    if (
      creative.cards &&
      (creative.cards.length < 2 || creative.cards.length > 10)
    ) {
      return res
        .status(400)
        .json({ error: "carousel needs 2-10 cards" });
    }

    const token = metaService.decryptToken(campaign.adAccount.accessToken);
    const adAccountId = campaign.adAccount.accountId;
    const objective = metaService.mapObjectiveToMeta(campaign.objective);

    // ── Pre-flight: catch everything Meta would reject, in plain English ──
    // These checks all run BEFORE we create anything on Meta, so a failure
    // here leaves the user's ad account untouched — no rollback needed and no
    // cryptic code-100 to decode.
    if (!metaService.isPublishableObjective(objective)) {
      return res.status(400).json({
        error:
          "App Promotion campaigns can't be published from Advertix yet — they need an app registered with Meta. Change the campaign objective to Traffic, Leads, Sales, Awareness or Engagement.",
      });
    }

    const budgetNumber = Number(campaign.budget) || 0;
    if (budgetNumber <= 0) {
      return res.status(400).json({
        error:
          "This campaign has no budget set. Add a daily or lifetime budget in the campaign's Settings tab before publishing.",
      });
    }

    // Meta requires an end date on any ad set carrying a lifetime budget —
    // without one it can't work out the daily pacing.
    if (campaign.budgetType === "LIFETIME" && !campaign.endDate) {
      return res.status(400).json({
        error:
          "Lifetime-budget campaigns need an end date so Meta knows how to pace the spend. Add one in the campaign's Settings tab.",
      });
    }

    // Daily budget below the account's real floor is rejected by Meta with a
    // message that doesn't name the actual minimum. We know it from sync.
    const minDaily = campaign.adAccount.minDailyBudget;
    if (
      campaign.budgetType === "DAILY" &&
      typeof minDaily === "number" &&
      minDaily > 0 &&
      budgetNumber < minDaily
    ) {
      const cur = campaign.adAccount.currency ?? "";
      return res.status(400).json({
        error: `Your daily budget is below this ad account's minimum of ${minDaily} ${cur}. Raise the budget in the campaign's Settings tab and publish again.`,
      });
    }

    // Conversion objectives optimize against a pixel. Meta rejects the ad set
    // outright without one, so resolve it up front and give the user the real
    // instruction instead of "Invalid parameter".
    if (!destinationsFor(objective).includes(destination)) {
      return res.status(400).json({
        error: "This goal can't send people there. Pick another goal, or send people to a website.",
        step: "goal",
      });
    }
    const optimization = metaService.optimizationFor(objective, destination);
    let promotedPixelId: string | undefined;
    if (optimization.promotedObject === "pixel") {
      let pixels;
      try {
        pixels = await metaService.getPixels(token, adAccountId);
      } catch (err) {
        const friendly = isMetaError(err)
          ? friendlyMetaError(err)
          : { status: 502, message: "Couldn't check your Meta Pixel. Try again." };
        return res.status(friendly.status).json({ error: friendly.message });
      }
      if (pixels.length === 0) {
        return res.status(400).json({
          error:
            "This objective optimizes for conversions, which needs a Meta Pixel on your website. Create one in Meta Events Manager and install it on your site, then publish again. If you just want clicks to your site, switch the campaign objective to Traffic.",
        });
      }
      // Prefer a pixel that has actually received events — a pixel object that
      // has never fired isn't installed, and Meta will barely deliver the ad.
      const live = pixels.find((p) => p.lastFiredTime !== null);
      promotedPixelId = (live ?? pixels[0]).id;
    }

    // Instagram DM / profile ads run as the Page's Instagram account: find it
    // before anything is created on Meta.
    let instagram: { id: string; username: string | null } | null = null;
    if (needsInstagram(destination)) {
      instagram = await metaService.getInstagramAccount(token, adAccountId, pageId);
      const missing = !instagram || (destination === "INSTAGRAM_PROFILE" && !instagram.username);
      if (missing) {
        return res.status(400).json({
          error: "Instagram message and profile ads run from your Instagram account, and Meta didn't return one linked to this Facebook Page. Link it in Meta Business Suite (Settings → Instagram accounts), then publish again.",
          step: "goal",
          title: "Link Instagram to this Page",
          action: { label: "Open Business Suite settings", url: "https://business.facebook.com/latest/settings" },
        });
      }
    }

    // ── Rollback bookkeeping ────────────────────────────────────────────
    // We track what we created on Meta so we can clean up if a later
    // step fails. Order matters — delete children before parents.
    const created: {
      metaCampaignId?: string;
      adSetId?: string;
      creativeId?: string;
      adId?: string;
    } = {};

    async function rollback() {
      try {
        if (created.adId) {
          await metaService.deleteObject(token, created.adId).catch(() => undefined);
        }
        if (created.creativeId) {
          await metaService.deleteObject(token, created.creativeId).catch(() => undefined);
        }
        if (created.adSetId) {
          await metaService.deleteObject(token, created.adSetId).catch(() => undefined);
        }
        if (created.metaCampaignId) {
          await metaService.deleteObject(token, created.metaCampaignId).catch(() => undefined);
        }
      } catch {
        // best-effort
      }
    }

    // Tracks which Meta call we're on so a failure names the exact step
    // (e.g. "[create ad creative] Meta API: …") instead of a bare error.
    let publishStep = "preparing";

    try {
      // ── 1. Resolve asset → image_hash | video_id | child_attachments ──
      // The publish payload can carry an image (imageHash/imageUrl), a
      // video (videoId/videoUrl), a carousel (cards[2-10]), or a library
      // creative reference (libraryCreativeId) that resolves to one of
      // those. We figure out the ad shape here so the rest of the flow
      // knows whether to upload to /adimages, /advideos, or build a
      // child_attachments array.
      let imageHash: string | undefined = creative.imageHash;
      let videoId: string | undefined = creative.videoId;
      let thumbnailUrl: string | undefined = creative.thumbnailUrl;
      let imageUrlForResolution: string | undefined = creative.imageUrl;
      let videoUrlForResolution: string | undefined = creative.videoUrl;
      let resolvedCards: Array<{
        imageHash: string;
        headline?: string;
        description?: string;
        link?: string;
      }> | undefined;
      let libCreativeType: string | undefined;

      // Library creative lookup — only when no direct asset was provided.
      // For carousel library creatives we expand the saved card list and
      // re-upload any images that aren't already hashed.
      if (
        !imageHash &&
        !videoId &&
        !imageUrlForResolution &&
        !videoUrlForResolution &&
        !hasCarouselCards &&
        creative.libraryCreativeId
      ) {
        const libCreative = await prisma.creative.findFirst({
          where: {
            id: creative.libraryCreativeId,
            workspaceId: workspace.id,
          },
        });
        if (!libCreative) {
          return res
            .status(404)
            .json({ error: "Library creative not found in this workspace" });
        }
        libCreativeType = libCreative.type;
        const content = (libCreative.content ?? {}) as Record<string, unknown>;
        if (libCreative.type === "CAROUSEL") {
          // Library carousel stores cards on content.cards. Hand them to
          // the same card-upload code path below — pre-uploaded hashes
          // are passed through, raw URLs get uploaded on the fly.
          const cards = Array.isArray(content.cards) ? content.cards : [];
          if (cards.length < 2 || cards.length > 10) {
            return res.status(400).json({
              error: "Library carousel must have 2-10 cards",
            });
          }
          creative.cards = cards.map((c) => {
            const card = (c ?? {}) as Record<string, unknown>;
            return {
              imageHash:
                typeof card.imageHash === "string"
                  ? card.imageHash
                  : undefined,
              imageUrl:
                typeof card.imageUrl === "string"
                  ? card.imageUrl
                  : typeof card.url === "string"
                    ? card.url
                    : undefined,
              headline:
                typeof card.headline === "string"
                  ? card.headline
                  : typeof card.name === "string"
                    ? card.name
                    : undefined,
              description:
                typeof card.description === "string"
                  ? card.description
                  : undefined,
              link:
                typeof card.link === "string" ? card.link : undefined,
            };
          });
        } else {
          const url =
            typeof content.imageUrl === "string"
              ? content.imageUrl
              : typeof content.url === "string"
                ? content.url
                : null;
          // Prefer the stored Meta handle over the URL. Creatives that were
          // uploaded to or generated on Meta already have an image_hash; using
          // it skips a re-upload entirely. Falling through to the URL for one
          // of these means handing Meta its own signed CDN link, which it
          // refuses to fetch.
          const storedHash =
            typeof content.imageHash === "string" && content.imageHash.trim()
              ? content.imageHash
              : null;
          // Same for video: a device-uploaded video is stored as Meta's
          // video_id, and its `url` is only the poster image. Publishing must
          // use the id; sending the poster to /advideos as a "video" fails.
          const storedVideoId =
            typeof content.videoId === "string" && /^\d+$/.test(content.videoId)
              ? content.videoId
              : null;
          if (libCreative.type !== "VIDEO" && storedHash) {
            imageHash = storedHash;
          } else if (libCreative.type === "VIDEO" && storedVideoId) {
            videoId = storedVideoId;
          } else if (libCreative.type === "VIDEO" && libraryVideoOnTikTok(content)) {
            // Stored on TikTok: `url` is its poster. Copy the file to this Meta
            // account (remembered); the wait below covers Meta's processing.
            try {
              videoId = (await ensureMetaVideo(token, adAccountId, libCreative)).videoId;
            } catch (err) {
              if (err instanceof LibraryVideoError) return res.status(err.status).json({ error: err.message, step: "ads" });
              throw err;
            }
          } else if (!url) {
            return res
              .status(400)
              .json({ error: "Library creative has no media URL" });
          } else if (libCreative.type === "VIDEO") {
            videoUrlForResolution = url;
          } else {
            imageUrlForResolution = url;
          }
        }
      }

      // A library carousel (expanded above) needs a website link for its cards.
      if (destination !== "WEBSITE" && libCreativeType === "CAROUSEL") {
        return res.status(400).json({
          error: "A carousel needs a website link for its cards. Pick an image or video for this ad, or send people to a website.",
          step: "ads",
        });
      }

      // Resolve to video_id when this is a video ad. Meta transcodes async,
      // so we have to poll status before using the id in a creative — short
      // timeout because the upstream upload should already have been done
      // via /meta/upload-video (where the client did the long poll). This
      // poll here is the fallback when the user pasted a videoUrl directly.
      if (!videoId && videoUrlForResolution) {
        const uploaded = await metaService.uploadVideoFromUrl(
          token,
          adAccountId,
          videoUrlForResolution
        );
        videoId = uploaded.id;
      }

      if (videoId) {
        // Wait until ready (or fail fast). We poll for up to ~2 minutes —
        // longer than that means the user should retry from a finished
        // upload via the Upload Creative flow.
        const startedAt = Date.now();
        const maxMs = 2 * 60 * 1000;
        // Loop body is sequential by design — each iteration is one
        // Graph fetch, and we sleep between. Disable the lint rule that
        // would push us to Promise.all.
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const probe = await metaService.getVideoStatus(token, videoId);
          if (probe.status === "ready") {
            // Use a poster fetched now, not the one saved with the creative:
            // Meta's image links are signed and expire after a few days, and
            // Meta rejects a video ad whose poster it can't download. Prefer
            // the full-size preferred thumbnail; `picture` is small.
            const poster = await metaService.getVideoPoster(token, videoId);
            thumbnailUrl = poster ?? probe.thumbnailUrl ?? thumbnailUrl;
            break;
          }
          if (probe.status === "error") {
            return res.status(502).json({
              error: "Meta failed to transcode the uploaded video",
            });
          }
          if (Date.now() - startedAt > maxMs) {
            return res.status(504).json({
              error:
                "Video is still processing on Meta — wait a minute and publish again",
            });
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
      }

      // Resolve to image_hash for image ads.
      if (!videoId && !imageHash && imageUrlForResolution) {
        // We download the bytes ourselves and upload them (never hand Meta a
        // URL), so even a Meta-hosted (fbcdn) link works while it's fresh;
        // an expired one gets a message saying what to do.
        try {
          const uploaded = await metaService.uploadImageFromUrl(token, adAccountId, imageUrlForResolution);
          imageHash = uploaded.hash;
        } catch (err) {
          return res.status(400).json({
            error: `Couldn't get the ad image into ${campaign.adAccount.accountName}: ${err instanceof Error ? err.message.replace(/^Meta API: /, "") : "download failed"} Upload the image again in the Ads step and publish once more.`,
            step: "ads",
          });
        }
      } else if (!videoId && imageHash) {
        // Meta keeps images per ad account. One uploaded to (or saved in the
        // library from) another connected account is copied over here, or
        // uploaded again from its URL, instead of failing at "create ad".
        const usable = await ensureImageOnAccount(token, workspace.id, adAccountId, imageHash, creative.imageUrl ?? imageUrlForResolution ?? null);
        if (!usable) {
          return res.status(400).json({
            error: `The ad image was uploaded to a different Meta ad account and couldn't be copied to ${campaign.adAccount.accountName}. Upload the image again in the Ads step (it goes to the right account now) and publish once more.`,
            step: "ads",
          });
        }
        imageHash = usable;
      }

      // Resolve each carousel card → image_hash. Cards that already carry
      // a hash pass through unchanged; cards with just an imageUrl get
      // uploaded to /adimages here. Done sequentially because Meta rate-
      // limits parallel uploads on the same ad account.
      if (creative.cards && creative.cards.length >= 2) {
        const out: Array<{
          imageHash: string;
          headline?: string;
          description?: string;
          link?: string;
        }> = [];
        for (const card of creative.cards) {
          let hash = card.imageHash;
          if (hash) {
            // Same per-account rule as single images.
            hash = (await ensureImageOnAccount(token, workspace.id, adAccountId, hash, card.imageUrl ?? null)) ?? undefined;
          } else if (card.imageUrl) {
            const uploaded = await metaService.uploadImageFromUrl(
              token,
              adAccountId,
              card.imageUrl
            );
            hash = uploaded.hash;
          }
          if (!hash) {
            return res.status(400).json({
              error: `A carousel image isn't in ${campaign.adAccount.accountName} and couldn't be copied there. Re-save the carousel from Creatives, then pick it again in the Ads step.`,
              step: "ads",
            });
          }
          out.push({
            imageHash: hash,
            headline: card.headline,
            description: card.description,
            link: card.link,
          });
        }
        resolvedCards = out;
      }

      if (!imageHash && !videoId && !resolvedCards) {
        return res.status(400).json({
          error:
            "Could not resolve asset — provide image/video URL, hash, cards, or libraryCreativeId",
        });
      }
      void libCreativeType;

      // ── 2. Create Campaign on Meta ───────────────────────────────────
      const dailyBudget =
        campaign.budgetType === "DAILY" ? budgetNumber : undefined;
      const lifetimeBudget =
        campaign.budgetType === "LIFETIME" ? budgetNumber : undefined;

      // A city inside a selected country (or region) is merged into it: Meta
      // rejects overlapping locations, and selected locations add up, so the
      // ad reaches exactly the same people.
      publishStep = "check locations";
      const finalTargeting = (await resolveGeoOverlaps(token, targeting as MetaTargeting)).targeting;

      publishStep = "create campaign";
      const metaCampaign = await metaService.createCampaign(
        token,
        adAccountId,
        {
          name: campaign.name,
          objective, // OUTCOME_*
          // Important: ad sets carry the budget for OUTCOME_* objectives
          // (campaign-level CBO is opt-in); we don't pass budgets at this
          // level to avoid double-counting.
          status: "PAUSED",
        }
      );
      created.metaCampaignId = metaCampaign.id;

      // ── 3. Create Ad Set ────────────────────────────────────────────
      publishStep = "create ad set";
      const adSet = await metaService.createAdSet(token, adAccountId, {
        name: `${campaign.name} — Ad Set`,
        campaignId: metaCampaign.id,
        objective,
        targeting: finalTargeting,
        status: "PAUSED",
        dailyBudget,
        lifetimeBudget,
        // 00:00 on the start day and 23:59:59 on the last day, in the ad
        // account's time zone (lib/schedule-time). Meta rejects a start_time
        // in the past, so a start that has passed is left out and Meta
        // starts it from publish time.
        startTime: metaStartTime(campaign.startDate, campaign.adAccount.timezone),
        endTime: metaEndTime(campaign.endDate, campaign.adAccount.timezone),
        promotedPageId: pageId,
        promotedPixelId,
        destination,
      });
      created.adSetId = adSet.id;

      // ── 4. Create Ad Creative ────────────────────────────────────────
      publishStep = "create ad creative";
      const creativeParams = {
        name: `${campaign.name} — Creative`,
        pageId,
        imageHash,
        videoId,
        cards: resolvedCards,
        thumbnailUrl,
        message: creative.message,
        headline: creative.headline,
        description: creative.description,
        linkUrl: creative.linkUrl ?? "",
        callToAction: creative.callToAction,
        destination,
        phone: phone ?? undefined,
        instagramUserId: instagram?.id,
        instagramUsername: instagram?.username,
      };
      let adCreative: { id: string };
      try {
        adCreative = await metaService.createAdCreative(token, adAccountId, creativeParams);
      } catch (err) {
        // Page likes: if Meta won't take the Like Page button on this ad, publish it
        // as a plain photo / video post. The ad set still optimizes for Page likes,
        // and Meta shows its own Like / Follow on the Page name.
        if (destination !== "PAGE_LIKES" || !isMetaError(err) || err.metaCode !== 100 || err.metaSubcode === 1885183) throw err;
        console.warn(`[campaigns/publish] Like Page button refused (${err.metaUserMessage ?? err.message}); retrying as a plain post`);
        adCreative = await metaService.createAdCreative(token, adAccountId, { ...creativeParams, plain: true });
      }
      created.creativeId = adCreative.id;

      // ── 5. Create Ad ─────────────────────────────────────────────────
      publishStep = "create ad";
      const ad = await metaService.createAd(token, adAccountId, {
        name: `${campaign.name} — Ad`,
        adSetId: adSet.id,
        creativeId: adCreative.id,
        status: "PAUSED",
      });
      created.adId = ad.id;

      // ── 6. Persist to our DB ─────────────────────────────────────────
      const updated = await prisma.campaign.update({
        where: { id: campaign.id },
        data: {
          status: "PAUSED",
          externalId: metaCampaign.id,
          externalAdSetId: adSet.id,
          externalCreativeId: adCreative.id,
          externalAdId: ad.id,
          externalPageId: pageId,
          publishedAt: new Date(),
          publishError: null,
          targeting: finalTargeting as unknown as Prisma.InputJsonValue,
        },
      });
      await changeLog.record({
        workspaceId: workspace.id,
        campaignId: campaign.id,
        campaignName: updated.name,
        clientId: campaign.adAccount.clientId,
        actorType: "USER",
        userId: req.dbUserId,
        action: "campaign.publish",
        after: { externalId: metaCampaign.id, status: "PAUSED" },
        platformPushed: true,
      });
      // Publishing a library creative links it to this campaign, so the
      // Creatives page can show the ad's results against it (A8).
      if (typeof creative.libraryCreativeId === "string" && creative.libraryCreativeId) {
        await prisma.creative
          .updateMany({ where: { id: creative.libraryCreativeId, workspaceId: workspace.id }, data: { campaignId: campaign.id, status: "APPROVED" } })
          .catch((err) => console.error("[campaigns/publish] linking library creative failed (non-fatal):", err));
      }
      refreshStructure(campaign.id);
      await noteMetaWrite(campaign.adAccount, null);

      return res.status(201).json({
        success: true,
        campaign: updated,
        meta: {
          campaignId: metaCampaign.id,
          adSetId: adSet.id,
          creativeId: adCreative.id,
          adId: ad.id,
        },
      });
    } catch (err) {
      const raw = err instanceof Error ? err.message : "Publish to Meta failed";
      // Keep the raw error + failing step in server logs for debugging…
      const stepRaw = `[${publishStep}] ${raw}`;
      // Roll back any Meta-side objects we already created
      await rollback();
      // Meta's security lock: flag the account (Connections, alerts, email).
      await noteMetaWrite(campaign.adAccount, err);
      // …but show the user a plain, actionable message.
      // No reply from Meta at all (the connection dropped): not something to fix, just try again.
      const doing: Record<string, string> = { preparing: "getting the images ready", "check locations": "checking the locations", "create campaign": "creating the campaign", "create ad set": "creating the ad set", "create ad creative": "creating the ad", "create ad": "creating the ad" };
      const friendly = isMetaError(err)
        ? friendlyMetaError(err)
        : isNetworkError(raw)
        ? { status: 502, message: `Meta didn't respond while Advertix was ${doing[publishStep] ?? "publishing"}. Nothing was left on Meta, so it's safe to try again.`, detail: stepRaw }
        : { status: 502, message: stepRaw, detail: raw };
      try {
        await prisma.campaign.update({
          where: { id: campaign.id },
          data: { publishError: friendly.message },
        });
      } catch {
        // ignore — error logging is best-effort
      }
      // Log the full picture: which of the five Meta calls failed, and Meta's
      // verbatim response. The friendly message is a guess at the cause for
      // some codes; this line is the ground truth when one is wrong.
      console.error(
        `[campaigns/publish] FAILED at step "${publishStep}" — ${friendly.detail}\n  raw: ${raw}`
      );
      // `detail` + `step` let the UI show exactly what Meta said and which of
      // the five publish calls failed, without the user digging in server logs.
      // `fixStep`: the wizard step where this gets fixed, so the error card can take the user straight there.
      // Whole words only: "age" must not match "Ads Manager", "page" must not match "message".
      // Account-level problems (security check, permissions, access, payment) aren't fixed in
      // any wizard step, so they get no "Fix in …" button.
      const said = `${friendly.message} ${friendly.detail ?? ""}`.toLowerCase();
      const fixInAdsManager = "fixInAdsManager" in friendly && friendly.fixInAdsManager === true;
      const outside = "outside" in friendly ? friendly.outside : undefined;
      const accountLevel =
        fixInAdsManager ||
        Boolean(outside) ||
        (isMetaError(err) && [10, 31, 190, 200, 368, 2635].includes(err.metaCode)) ||
        friendly.status === 401 ||
        friendly.status === 402;
      const fixStep = accountLevel
        ? null
        : /\b(locations?|geo\w*|countr(y|ies)|city|cities|regions?|audiences?|targeting|ages?|age_(min|max)|genders?|interests?)\b/.test(said)
          ? "audience"
          : /\b(images?|videos?|creatives?|thumbnails?|page|link|url|call to action|headline|message template|greeting)\b/.test(said)
            ? "ads"
            : /\b(budget|bid\w*|schedule|start time|end time|spend\w*)\b/.test(said)
              ? "budget"
              : publishStep === "create ad creative" || publishStep === "create ad"
                ? "ads"
                : null;
      const act = campaign.adAccount.accountId.replace(/^act_/, "");
      return res.status(friendly.status).json({
        error: friendly.message,
        detail: friendly.detail,
        step: publishStep,
        fixStep,
        ...(outside
          ? { title: outside.title, action: { label: outside.label, url: outside.url } }
          : fixInAdsManager
          ? {
              title: "Meta needs to confirm it's you",
              action: { label: "Open Ads Manager", url: `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(act)}` },
            }
          : {}),
      });
    }
    void next; // satisfies lint when no fall-through next() is used
  }
);

/**
 * POST /campaigns/:id/launch
 *
 * Flip a published Meta campaign + its ad set + its ad from PAUSED to
 * ACTIVE. All three need to be ACTIVE for the ad to actually serve —
 * pausing just the campaign isn't sufficient.
 *
 * To pause: call this with `{ status: "PAUSED" }`.
 */
router.post(
  "/:id/launch",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const campaign = await prisma.campaign.findFirst({
        where: { id: req.params.id, workspaceId: workspace.id },
        // Full record (incl. encrypted accessToken) needed server-side to call
        // Meta. NEVER return this object to the client — the response uses a
        // separate `updated` query without adAccount.
        include: { adAccount: true },
      });
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      if (!campaign.externalId) {
        return res
          .status(400)
          .json({ error: `Campaign is not published to ${platformName(campaign.platform)} yet` });
      }

      const target =
        (req.body?.status as "ACTIVE" | "PAUSED" | undefined) ?? "ACTIVE";
      if (target !== "ACTIVE" && target !== "PAUSED") {
        return res.status(400).json({ error: "status must be ACTIVE or PAUSED" });
      }

      if (campaign.platform !== "META") {
        // TikTok (phase 2): the campaign's switch. Its ad groups and ads keep their own.
        const blocker = statusBlocker(campaign);
        if (blocker) return res.status(409).json({ error: blocker });
        try {
          await setTikTokCampaignStatus(campaign, target);
        } catch (err) {
          if (err instanceof ActionError) return res.status(err.status).json({ error: err.message });
          throw err;
        }
        const updated = await prisma.campaign.update({ where: { id: campaign.id }, data: { status: target } });
        if (campaign.status !== target) {
          await changeLog.record({
            workspaceId: workspace.id,
            campaignId: campaign.id,
            campaignName: campaign.name,
            clientId: campaign.adAccount.clientId,
            actorType: "USER",
            userId: req.dbUserId,
            action: "campaign.status",
            before: { status: campaign.status },
            after: { status: target },
            platformPushed: true,
          });
        }
        return res.json({ success: true, campaign: updated });
      }

      const token = metaService.decryptToken(campaign.adAccount.accessToken);
      const previous: "ACTIVE" | "PAUSED" =
        target === "ACTIVE" ? "PAUSED" : "ACTIVE";

      // Flip campaign → ad set → ad. All three must match for delivery: a
      // campaign set ACTIVE while its ad set is still PAUSED serves nothing,
      // and a PAUSE that only lands on the campaign keeps spending. So if any
      // step fails we put the ones we already flipped back, rather than
      // leaving the user in a half-on state their dashboard can't describe.
      const flipped: string[] = [];
      const ids = [
        campaign.externalId,
        campaign.externalAdSetId,
        campaign.externalAdId,
      ].filter((id): id is string => typeof id === "string" && id !== "");

      try {
        for (const id of ids) {
          await metaService.updateCampaignStatus(token, id, target);
          flipped.push(id);
        }
      } catch (err) {
        for (const id of flipped.reverse()) {
          await metaService
            .updateCampaignStatus(token, id, previous)
            .catch(() => undefined);
        }
        await noteMetaWrite(campaign.adAccount, err);
        const friendly = isMetaError(err)
          ? friendlyMetaError(err)
          : {
              status: 502,
              message: isNetworkError(err instanceof Error ? err.message : "")
                ? "Meta didn't respond. Nothing was changed, so it's safe to try again."
                : target === "ACTIVE"
                  ? "Meta wouldn't start this campaign. Nothing was changed — check your ad account in Meta Ads Manager and try again."
                  : "Meta wouldn't pause this campaign. Nothing was changed — try again in a moment.",
            };
        return res.status(friendly.status).json({ error: friendly.message });
      }

      const updated = await prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: target },
      });
      if (campaign.status !== target) {
        await changeLog.record({
          workspaceId: workspace.id,
          campaignId: campaign.id,
          campaignName: campaign.name,
          clientId: campaign.adAccount.clientId,
          actorType: "USER",
          userId: req.dbUserId,
          action: "campaign.status",
          before: { status: campaign.status },
          after: { status: target },
          platformPushed: true,
        });
      }
      refreshStructure(campaign.id);
      await noteMetaWrite(campaign.adAccount, null);
      res.json({ success: true, campaign: updated });
    } catch (err) {
      next(err);
    }
  }
);

interface PublishPayload {
  /** Where the ad sends people (WEBSITE when missing). */
  destination?: string;
  pageId?: string;
  targeting?: MetaTargeting;
  creative?: {
    message?: string;
    headline?: string;
    description?: string;
    linkUrl?: string;
    /** Call ads: the number the Call now button dials. */
    phone?: string;
    callToAction?: import("../services/meta.service").MetaCallToActionType;
    // Image-ad inputs (one of these resolves to image_hash)
    imageHash?: string;
    imageUrl?: string;
    // Video-ad inputs (one of these resolves to video_id)
    videoId?: string;
    videoUrl?: string;
    thumbnailUrl?: string;
    // Carousel inputs — 2-10 cards. Each card either has a pre-uploaded
    // image_hash OR an imageUrl we re-upload to Meta on publish.
    cards?: Array<{
      imageHash?: string;
      imageUrl?: string;
      headline?: string;
      description?: string;
      link?: string;
    }>;
    // Library reference — image, video, or carousel
    libraryCreativeId?: string;
  };
}

export default router;
