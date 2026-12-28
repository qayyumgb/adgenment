import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { Prisma } from "@prisma/client";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { getUserWorkspace, requireWorkspace } from "../lib/workspace";
import { metaService, parseSignedRequest } from "../services/meta.service";
import { adsManagerUrl, handleMetaDeauthorize, healthForAdAccount, securityFlag, type MetaHealthReport } from "../services/meta-health.service";
import { syncService } from "../services/sync.service";
import { isMetaError, friendlyMetaError } from "../lib/meta-errors";
import { recheckMetaHealth, stageConnection } from "../services/connections.service";
import { metaPublishPreflight, parseDestination } from "../services/meta-publish.service";
import { verifyOAuthState } from "../lib/oauth-state";
import { getAccess } from "../lib/access";
import { ensureMetaVideo, LibraryVideoError } from "../services/library-video.service";

const router = Router();

// In-memory file upload for the publish wizard's image step. We forward the
// bytes straight to Meta's /adimages endpoint — never persist on our side.
// 10MB cap matches Meta's own upload limit; 1 file per request.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

// Separate multer for /upload-video. Meta accepts videos up to 4GB but
// holding 4GB in process memory is a hard no — we cap at 200MB which covers
// the vast majority of social-format videos (≤ 90sec, ≤ 4K). If users hit
// the cap, they can host the file themselves and use the URL-paste path.
const uploadVideo = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024, files: 1 },
});

const FRONTEND_URL =
  process.env.FRONTEND_URL ??
  process.env.WEB_ORIGIN ??
  "http://localhost:3000";

/* ────────────────────────────────────────── */
/* GET /meta/oauth-url   (auth required)      */
/* ────────────────────────────────────────── */

router.get(
  "/oauth-url",
  requireAuth,
  (req: Request, res: Response, next: NextFunction) => {
    try {
      const url = metaService.getOAuthUrl(req.dbUserId!);
      res.json({ url });
    } catch (err) {
      next(err);
    }
  }
);

/* ────────────────────────────────────────── */
/* GET /meta/callback   (NO auth)             */
/* Meta redirects the user's browser here     */
/* ────────────────────────────────────────── */

router.get("/callback", async (req: Request, res: Response) => {
  const failureUrl = `${FRONTEND_URL}/connect/done?error=meta_failed`;
  try {
    const { code, state, error: oauthError } = req.query;

    if (typeof oauthError === "string" && oauthError) {
      // User clicked "Cancel" on Facebook
      return res.redirect(`${FRONTEND_URL}/connect/done?error=meta_cancelled`);
    }

    if (typeof code !== "string" || !code) {
      return res.redirect(failureUrl);
    }
    // Signed, unexpired, unused and for this platform (lib/oauth-state);
    // a forged or replayed state never reaches a workspace.
    const userId = verifyOAuthState(state, "META");
    if (!userId) {
      return res.redirect(failureUrl);
    }
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.redirect(failureUrl);
    }

    // Workspaces are auto-created in requireAuth on first request, so any
    // valid user will have one — but stay defensive in case this codepath
    // runs before they've hit any authenticated route.
    const workspace = await getUserWorkspace(user.id);
    if (!workspace) {
      return res.redirect(`${FRONTEND_URL}/connect/done?error=meta_no_workspace`);
    }

    // Exchange code → short-lived → long-lived token.
    const short = await metaService.exchangeCodeForToken(code);
    const long = await metaService.getLongLivedToken(short.accessToken);
    const encryptedToken = metaService.encryptToken(long.accessToken);
    // Long-lived user tokens last ~60 days; the user must reconnect after that.
    const tokenExpiresAt = long.expiresIn > 0 ? new Date(Date.now() + long.expiresIn * 1000) : null;

    // Accounts already in Advertix get the new token; new ones wait for the
    // Connect dialog to pick them (A13). Health runs for renewed accounts there.
    // Who signed in (app-scoped id): Meta's deauthorize callback names only this.
    const [accounts, me] = await Promise.all([metaService.getAdAccounts(long.accessToken), metaService.getMe(long.accessToken).catch(() => null)]);
    const query = await stageConnection(
      workspace.id,
      user.id,
      "META",
      { accessToken: encryptedToken, refreshToken: null, tokenExpiresAt, platformUserId: me?.id ?? null },
      accounts.map((acct) => ({
        accountId: acct.id.startsWith("act_") ? acct.id.slice("act_".length) : acct.id,
        accountName: acct.name,
        currency: acct.currency || null,
        timezone: acct.timezone || null,
        isActive: acct.accountStatus === 1,
      }))
    );
    return res.redirect(`${FRONTEND_URL}/connect/done?${query}`);
  } catch (err) {
    console.error("[meta/callback] error:", err);
    return res.redirect(failureUrl);
  }
});

/* ────────────────────────────────────────── */
/* POST /meta/deauthorize   (NO auth)         */
/* Meta calls this when someone removes       */
/* Advertix in Facebook settings. Set it as   */
/* "Deauthorize callback URL" in the Meta app */
/* (Facebook Login → Settings):               */
/*   https://<api host>/api/meta/deauthorize  */
/* ────────────────────────────────────────── */

router.post("/deauthorize", async (req: Request, res: Response) => {
  // Signed with the app secret: anything else is refused (and changes nothing).
  const payload = parseSignedRequest((req.body as { signed_request?: unknown } | undefined)?.signed_request);
  if (!payload?.user_id) {
    return res.status(400).json({ error: "Invalid signed_request" });
  }
  // Answer Meta right away; the checks call Meta once per connection.
  res.json({ success: true });
  try {
    const r = await handleMetaDeauthorize(payload.user_id);
    console.log(`[meta/deauthorize] ${r.accounts} account(s) for this person, ${r.flagged} connection(s) flagged`);
  } catch (err) {
    console.error("[meta/deauthorize] error:", err instanceof Error ? err.message : err);
  }
});

/* ────────────────────────────────────────── */
/* POST /meta/sync/:adAccountId               */
/* ────────────────────────────────────────── */

router.post(
  "/sync/:adAccountId",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const adAccount = await prisma.adAccount.findFirst({
        where: {
          id: req.params.adAccountId,
          workspaceId: workspace.id,
          platform: "META",
        },
      });
      if (!adAccount) {
        return res.status(404).json({ error: "Meta ad account not found" });
      }

      const result = await syncService.syncMetaAccount(adAccount);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/sync — re-sync ALL active Meta ad accounts in the workspace.
 * Convenience for the "Sync now" button so the frontend doesn't need to know
 * an account id.
 *
 * One failing account no longer aborts the run: each is synced independently
 * and its failure is translated to a plain-English line in `errors`, so a user
 * with two accounts still gets the data from the healthy one and is told
 * exactly what's wrong with the other.
 */
router.post(
  "/sync",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const active = await prisma.adAccount.findMany({
        where: { workspaceId: workspace.id, platform: "META", isActive: true },
      });
      if (active.length === 0) {
        return res
          .status(400)
          .json({ error: "Connect a Meta ad account first (Connections)." });
      }

      let campaignsSynced = 0;
      let metricsSynced = 0;
      let accountsSynced = 0;
      const errors: Array<{ accountName: string; message: string }> = [];
      const synced: typeof active = [];

      for (const acct of active) {
        try {
          const r = await syncService.syncMetaAccount(acct);
          synced.push(acct);
          campaignsSynced += r.campaignsSynced;
          metricsSynced += r.metricsSynced;
          accountsSynced++;
        } catch (err) {
          const friendly = isMetaError(err)
            ? friendlyMetaError(err).message
            : "Meta didn't respond. Try again in a minute.";
          errors.push({ accountName: acct.accountName, message: friendly });
          console.error(`[meta/sync] ${acct.accountName} failed:`, err);
        }
      }

      // Every account failed → this is a failure, not a partial success.
      if (accountsSynced === 0) {
        return res.status(502).json({
          error: errors[0]?.message ?? "Sync failed. Try again in a minute.",
          errors,
        });
      }

      // Pixel / payment / permission status as fresh as the numbers.
      await recheckMetaHealth(synced);

      res.json({
        success: true,
        accounts: accountsSynced,
        campaignsSynced,
        metricsSynced,
        errors,
      });
    } catch (err) {
      next(err);
    }
  }
);

/* ────────────────────────────────────────── */
/* GET /meta/ad-accounts                      */
/* ────────────────────────────────────────── */

router.get(
  "/ad-accounts",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const accounts = await prisma.adAccount.findMany({
        where: { workspaceId: workspace.id, platform: "META" },
        select: {
          id: true,
          accountId: true,
          accountName: true,
          isActive: true,
          createdAt: true,
          accessToken: true,
        },
      });

      // Enrich with fresh data from Meta — best-effort.
      const enriched = await Promise.all(
        accounts.map(async (acct) => {
          try {
            const token = metaService.decryptToken(acct.accessToken);
            const fresh = await metaService.getAdAccounts(token);
            const match = fresh.find((f) => {
              const raw = f.id.startsWith("act_")
                ? f.id.slice("act_".length)
                : f.id;
              return raw === acct.accountId;
            });
            return {
              id: acct.id,
              accountId: acct.accountId,
              accountName: match?.name ?? acct.accountName,
              currency: match?.currency,
              timezone: match?.timezone,
              isActive: match
                ? match.accountStatus === 1
                : acct.isActive,
              createdAt: acct.createdAt,
              live: match !== undefined,
            };
          } catch {
            // Token expired or revoked — return cached info + flag stale.
            return {
              id: acct.id,
              accountId: acct.accountId,
              accountName: acct.accountName,
              isActive: acct.isActive,
              createdAt: acct.createdAt,
              live: false,
            };
          }
        })
      );

      res.json(enriched);
    } catch (err) {
      next(err);
    }
  }
);

/* ────────────────────────────────────────── */
/* Phase 1A — Publish-wizard discovery        */
/* ────────────────────────────────────────── */

/**
 * Find the workspace's connected Meta ad account + decrypt its token.
 * Most publish-wizard helpers share this lookup.
 */
async function resolveMetaContext(
  req: Request
): Promise<{ token: string; accountId: string; workspaceId: string } | { error: string; status: number }> {
  const workspace = await requireWorkspace(req.dbUserId!);
  // An explicit ad account (our id, in the query or body) wins, e.g. a
  // lookalike created for the client in view; otherwise the newest one.
  const wanted =
    (typeof req.query.adAccountId === "string" && req.query.adAccountId) ||
    (typeof req.body?.adAccountId === "string" && req.body.adAccountId) ||
    null;
  const account = await prisma.adAccount.findFirst({
    where: { workspaceId: workspace.id, platform: "META", isActive: true, ...(wanted ? { id: wanted } : {}) },
    orderBy: { createdAt: "desc" },
  });
  if (!account && wanted) {
    return { error: "That Meta ad account isn't connected to this workspace", status: 404 };
  }
  if (!account) {
    return { error: "No active Meta ad account connected", status: 404 };
  }
  return {
    token: metaService.decryptToken(account.accessToken),
    accountId: account.accountId,
    workspaceId: workspace.id,
  };
}

/* ────────────────────────────────────────── */
/* Meta health check (GET/POST /meta/health)  */
/* ────────────────────────────────────────── */


/**
 * GET /meta/health/:adAccountId — full Meta health report (cached 5 min).
 */
router.get(
  "/health/:adAccountId",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const account = await prisma.adAccount.findFirst({
        where: { id: req.params.adAccountId, workspaceId: workspace.id },
        select: { id: true },
      });
      if (!account) {
        return res.status(404).json({ error: "Ad account not found" });
      }
      const report = await healthForAdAccount(account.id, false);
      res.json(report);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/health/:adAccountId/refresh — force a fresh health report.
 */
router.post(
  "/health/:adAccountId/refresh",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const account = await prisma.adAccount.findFirst({
        where: { id: req.params.adAccountId, workspaceId: workspace.id },
        select: { id: true },
      });
      if (!account) {
        return res.status(404).json({ error: "Ad account not found" });
      }
      const report = await healthForAdAccount(account.id, true);
      res.json(report);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/pages — Facebook Pages the user manages with ADVERTISE permission.
 * Required for the publish wizard's "sender" step.
 */
router.get(
  "/pages",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const pages = await metaService.getPages(ctx.token);
      res.json(pages);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/instagram-account?pageId=…&adAccountId=… — the Instagram account
 * Instagram DM / profile ads from this Page would run as, or null. The wizard
 * shows it (or how to link one) when one of those destinations is picked.
 */
router.get(
  "/instagram-account",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const pageId = typeof req.query.pageId === "string" ? req.query.pageId.trim() : "";
      if (!/^\d+$/.test(pageId)) return res.status(400).json({ error: "pageId is required" });
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      res.json(await metaService.getInstagramAccount(ctx.token, ctx.accountId, pageId));
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/pixels — Meta Pixels on the connected ad account.
 *
 * The publish wizard calls this on the objective step so a user picking Sales
 * or Leads is told they need a pixel *there*, rather than discovering it when
 * the publish call fails five steps later.
 */
router.get(
  "/pixels",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const pixels = await metaService.getPixels(ctx.token, ctx.accountId);
      res.json(pixels);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/custom-audiences — both regular custom audiences AND lookalikes.
 * Lookalikes have `isLookalike: true` flagged for the UI.
 */
router.get(
  "/custom-audiences",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const audiences = await metaService.getCustomAudiences(
        ctx.token,
        ctx.accountId
      );
      res.json(audiences);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/saved-audiences — older audience-template feature.
 */
router.get(
  "/saved-audiences",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const audiences = await metaService.getSavedAudiences(
        ctx.token,
        ctx.accountId
      );
      res.json(audiences);
    } catch (err) {
      next(err);
    }
  }
);

/** Ids only from a saved-audience style spec: what Meta's estimate needs, nothing else. */
function estimateSpec(t: unknown): Record<string, unknown> | null {
  if (!t || typeof t !== "object") return null;
  const s = t as Record<string, unknown>;
  const ids = (v: unknown, key: "id" | "key", max: number) =>
    Array.isArray(v)
      ? v
          .map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>)[key] : null))
          .filter((x): x is string => typeof x === "string" && /^[\w:.-]{1,64}$/.test(x))
          .slice(0, max)
          .map((x) => ({ [key]: x }))
      : [];
  const geo = (s.geo_locations ?? {}) as Record<string, unknown>;
  const countries = Array.isArray(geo.countries) ? geo.countries.filter((c): c is string => typeof c === "string" && /^[A-Z]{2}$/.test(c)).slice(0, 50) : [];
  const cities = ids(geo.cities, "key", 50);
  const custom = ids(s.custom_audiences, "id", 20);
  if (!countries.length && !cities.length && !custom.length) return null;
  const age = (v: unknown, d: number) => (typeof v === "number" && v >= 13 && v <= 65 ? Math.round(v) : d);
  const genders = Array.isArray(s.genders) ? s.genders.filter((g): g is number => g === 1 || g === 2) : [];
  const interests = ids(s.interests, "id", 50);
  return {
    age_min: age(s.age_min, 18),
    age_max: age(s.age_max, 65),
    ...(genders.length ? { genders } : {}),
    geo_locations: { ...(countries.length ? { countries } : {}), ...(cities.length ? { cities } : {}) },
    ...(interests.length ? { flexible_spec: [{ interests }] } : {}),
    ...(custom.length ? { custom_audiences: custom } : {}),
  };
}

/**
 * POST /meta/reach-estimate { targeting, adAccountId? } — Meta's monthly
 * reach for a saved-audience spec: { lower, upper } (null when Meta can't say).
 */
router.post(
  "/reach-estimate",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const spec = estimateSpec(req.body?.targeting);
      if (!spec) return res.json({ lower: null, upper: null });
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      try {
        res.json(await metaService.reachEstimate(ctx.token, ctx.accountId, spec));
      } catch (err) {
        // A spec Meta won't size (e.g. a custom audience still filling): no number, not an error.
        console.warn("[meta] reach estimate", err instanceof Error ? err.message.slice(0, 200) : err);
        res.json({ lower: null, upper: null });
      }
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/interests?q=<query> — type-ahead for the audience step.
 */
router.get(
  "/interests",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const q = String(req.query.q ?? "").trim();
      const results = await metaService.searchInterests(ctx.token, q);
      res.json(results);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/locations?q=<query>&types=city,region,country — type-ahead
 * for the location picker. Default types: city, region, country.
 */
router.get(
  "/locations",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const q = String(req.query.q ?? "").trim();
      const allowed = ["country", "region", "city", "zip"] as const;
      const requested = String(req.query.types ?? "city,region,country")
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter((t): t is (typeof allowed)[number] =>
          (allowed as readonly string[]).includes(t)
        );
      const results = await metaService.searchLocations(
        ctx.token,
        q,
        requested.length > 0 ? requested : ["city", "region", "country"]
      );
      res.json(results);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/lookalike — create a new lookalike audience from an existing
 * seed (custom audience). Meta runs the population async — the new audience
 * will be `ready: false` for several minutes/hours after creation.
 */
router.post(
  "/lookalike",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const { name, seedAudienceId, countryCode, ratio } = req.body ?? {};
      if (typeof name !== "string" || !name.trim()) {
        return res.status(400).json({ error: "name is required" });
      }
      if (typeof seedAudienceId !== "string" || !seedAudienceId.trim()) {
        return res.status(400).json({ error: "seedAudienceId is required" });
      }
      if (typeof countryCode !== "string" || countryCode.length !== 2) {
        return res
          .status(400)
          .json({ error: "countryCode must be a 2-letter ISO code (e.g. US)" });
      }
      const ratioNum =
        typeof ratio === "number" && ratio >= 1 && ratio <= 10 ? ratio : 1;
      const created = await metaService.createLookalikeAudience(
        ctx.token,
        ctx.accountId,
        { name: name.trim(), seedAudienceId, countryCode, ratio: ratioNum }
      );
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/publish-check — the Review step's check, before anything is
 * created on Meta: Page, audiences, pixel and image against the ad account the
 * campaign runs on, and overlapping locations (merged, not an error). Each
 * issue names the wizard step that fixes it.
 * Body: { adAccountId, objective, pageId, targeting, creative }.
 */
router.post(
  "/publish-check",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const { adAccountId, objective, destination, pageId, targeting, creative } = (req.body ?? {}) as {
        adAccountId?: unknown;
        objective?: unknown;
        destination?: unknown;
        pageId?: unknown;
        targeting?: unknown;
        creative?: unknown;
      };
      if (typeof adAccountId !== "string" || !targeting || typeof targeting !== "object" || !creative || typeof creative !== "object") {
        return res.status(400).json({ error: "adAccountId, targeting and creative are required" });
      }
      const account = await prisma.adAccount.findFirst({ where: { id: adAccountId, workspaceId: workspace.id, platform: "META" } });
      if (!account) return res.status(404).json({ error: "That Meta ad account isn't connected to this workspace" });
      const result = await metaPublishPreflight({
        workspaceId: workspace.id,
        token: metaService.decryptToken(account.accessToken),
        adAccountId: account.accountId,
        accountName: account.accountName,
        objective: typeof objective === "string" ? objective : null,
        destination: parseDestination(destination),
        pageId: typeof pageId === "string" ? pageId : "",
        targeting: targeting as Parameters<typeof metaPublishPreflight>[0]["targeting"],
        creative: creative as Parameters<typeof metaPublishPreflight>[0]["creative"],
      });
      // Meta's security lock from an earlier failure. Not an issue that blocks the
      // button: once the check is done in Ads Manager, publishing is how we find out.
      const flag = securityFlag(account.metadata);
      res.json(flag ? { ...result, securityCheck: { since: flag.at, url: adsManagerUrl(account.accountId) } } : result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/geo?cities=k1,k2&regions=k3 — name and country of location keys,
 * so the Audience step can show city names (AI and saved audiences store only
 * keys) and spot a city inside a selected country.
 */
router.get(
  "/geo",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const list = (v: unknown) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 50) : []);
      const meta = await metaService.getGeoMeta(ctx.token, { cities: list(req.query.cities), regions: list(req.query.regions) });
      res.json({ cities: Object.fromEntries(meta.cities), regions: Object.fromEntries(meta.regions) });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/upload-image — multipart upload from the publish wizard.
 *
 * Body: multipart/form-data with field `image` containing the file.
 * Returns: `{ hash, url }` — the Meta `image_hash` to use in the publish
 * payload + the Meta-hosted URL (useful for previews).
 *
 * Meta keys images per ad account, so the hash is only valid for the account
 * it's uploaded to: the wizard passes the campaign's account as
 * `?adAccountId=` (without it, the newest Meta account is used). Publishing
 * copies an image into the right account if it landed elsewhere.
 */
router.post(
  "/upload-image",
  requireAuth,
  upload.single("image"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const file = req.file;
      if (!file) {
        return res.status(400).json({ error: "No image file uploaded (field name must be 'image')" });
      }
      if (!file.mimetype.startsWith("image/")) {
        return res.status(400).json({ error: "Uploaded file must be an image" });
      }
      const result = await metaService.uploadImageFromBytes(
        ctx.token,
        ctx.accountId,
        file.buffer,
        file.originalname || "upload.jpg",
        file.mimetype
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/upload-video — multipart upload of a video for use in a video ad.
 *
 * Body: multipart/form-data with field `video` containing the file.
 * Returns: `{ id }` — Meta's `video_id`, used in `object_story_spec.video_data`.
 *
 * Important: Meta transcodes videos asynchronously. The returned id is NOT
 * immediately usable in an ad — the client must poll `/meta/video-status/:id`
 * until status is "ready" before publishing.
 */
router.post(
  "/upload-video",
  requireAuth,
  uploadVideo.single("video"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const file = req.file;
      if (!file) {
        return res
          .status(400)
          .json({ error: "No video file uploaded (field name must be 'video')" });
      }
      if (!file.mimetype.startsWith("video/")) {
        return res.status(400).json({ error: "Uploaded file must be a video" });
      }
      const result = await metaService.uploadVideoFromBytes(
        ctx.token,
        ctx.accountId,
        file.buffer,
        file.originalname || "upload.mp4",
        file.mimetype
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /meta/videos/from-library { creativeId, adAccountId? } — a library
 * video for a Meta ad. One stored on TikTok is copied to this Meta account
 * (by link) and remembered, so it's copied once. Returns `{ videoId }`;
 * Meta processes a new copy for a minute or two (poll /meta/video-status).
 */
router.post(
  "/videos/from-library",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const creativeId = typeof req.body?.creativeId === "string" ? req.body.creativeId : "";
      const lib = creativeId
        ? await prisma.creative.findFirst({ where: { id: creativeId, workspaceId: ctx.workspaceId, type: "VIDEO" }, select: { id: true, name: true, content: true, clientId: true, workspaceId: true } })
        : null;
      // A member limited to some clients only sees theirs and the shared ones.
      const allowed = (await getAccess(req))?.clientIds ?? null;
      if (!lib || (allowed && lib.clientId && !allowed.includes(lib.clientId))) {
        return res.status(404).json({ error: "That video isn't in your creative library." });
      }
      try {
        const v = await ensureMetaVideo(ctx.token, ctx.accountId, lib);
        res.json({ videoId: v.videoId, copied: v.copied });
      } catch (err) {
        if (err instanceof LibraryVideoError) return res.status(err.status).json({ error: err.message });
        // The TikTok link is signed: it never reaches the log or the answer.
        const noLinks = (s: string) => s.replace(/https?:\/\/\S+/gi, "[link]").slice(0, 300);
        const said = noLinks(isMetaError(err) ? friendlyMetaError(err).message : "Meta couldn't take this video.");
        console.error(`[meta/videos/from-library] failed: ${noLinks(err instanceof Error ? err.message : String(err))}`);
        res.status(502).json({ error: `Couldn't copy the video to Meta: ${said}` });
      }
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/video-status/:videoId — poll a video's transcode status.
 *
 * Returns `{ status, thumbnailUrl }`:
 *   - status: "processing" | "ready" | "error" | null (Meta hasn't populated yet)
 *   - thumbnailUrl: Meta's auto-generated poster, available once ready
 *
 * Clients should poll every 2–3 seconds with a hard timeout (~5 min) — short
 * clips usually transcode in 10-30s, but Meta can take minutes for 4K/HEVC.
 */
router.get(
  "/video-status/:videoId",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const { videoId } = req.params;
      if (!videoId || !/^\d+$/.test(videoId)) {
        return res.status(400).json({ error: "Invalid video id" });
      }
      const result = await metaService.getVideoStatus(ctx.token, videoId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /meta/video-source/:videoId — fetch a playable MP4 URL for a video.
 *
 * Used by the in-app preview to actually play a video uploaded via /advideos
 * (Meta doesn't return a public stream URL at upload time — we have to ask
 * for `source` explicitly, and the signed URL rotates so it can't be cached
 * client-side).
 *
 * Returns `{ source, permalinkUrl }` — either may be null if the video is
 * still transcoding or Meta declines to share the source for this asset.
 */
router.get(
  "/video-source/:videoId",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveMetaContext(req);
      if ("error" in ctx) return res.status(ctx.status).json({ error: ctx.error });
      const { videoId } = req.params;
      if (!videoId || !/^\d+$/.test(videoId)) {
        return res.status(400).json({ error: "Invalid video id" });
      }
      const result = await metaService.getVideoSource(ctx.token, videoId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
