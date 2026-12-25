import { Router, type Request, type Response, type NextFunction } from "express";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { encryptToken } from "../lib/crypto";
import { getUserWorkspace, requireWorkspace } from "../lib/workspace";
import { tiktokAdvertiserActive, tiktokService, type TikTokPost } from "../services/tiktok.service";
import { decryptToken } from "../lib/crypto";
import { tiktokError } from "../services/campaign-actions.service";
import { syncService } from "../services/sync.service";
import { stageConnection } from "../services/connections.service";
import { verifyOAuthState } from "../lib/oauth-state";

const router = Router();

const FRONTEND_URL =
  process.env.FRONTEND_URL ??
  process.env.WEB_ORIGIN ??
  "http://localhost:3000";

router.get(
  "/oauth-url",
  requireAuth,
  (req: Request, res: Response, next: NextFunction) => {
    try {
      const url = tiktokService.getOAuthUrl(req.dbUserId!);
      res.json({ url });
    } catch (err) {
      next(err);
    }
  }
);

router.get("/callback", async (req: Request, res: Response) => {
  const failureUrl = `${FRONTEND_URL}/connect/done?error=tiktok_failed`;
  try {
    // TikTok's advertiser authorization sends `auth_code` (older flows: `code`).
    const { state, error: oauthError } = req.query;
    const code = typeof req.query.auth_code === "string" && req.query.auth_code ? req.query.auth_code : req.query.code;

    if (typeof oauthError === "string" && oauthError) {
      return res.redirect(`${FRONTEND_URL}/connect/done?error=tiktok_cancelled`);
    }
    if (typeof code !== "string" || !code) {
      // Declined on TikTok's page: no code comes back.
      return res.redirect(`${FRONTEND_URL}/connect/done?error=tiktok_cancelled`);
    }
    // Signed, unexpired, unused and for this platform (lib/oauth-state);
    // a forged or replayed state never reaches a workspace.
    const userId = verifyOAuthState(state, "TIKTOK");
    if (!userId) {
      return res.redirect(failureUrl);
    }
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.redirect(failureUrl);

    const workspace = await getUserWorkspace(user.id);
    if (!workspace) {
      return res.redirect(
        `${FRONTEND_URL}/connect/done?error=tiktok_no_workspace`
      );
    }

    const tokens = await tiktokService.exchangeCodeForToken(code);
    if (!tokens.access_token) return res.redirect(failureUrl);
    const advertiserIds = tokens.advertiser_ids.length ? tokens.advertiser_ids : await tiktokService.getAuthorizedAdvertisers(tokens.access_token).catch(() => []);
    if (advertiserIds.length === 0) {
      return res.redirect(
        `${FRONTEND_URL}/connect/done?error=tiktok_no_advertisers`
      );
    }
    const encryptedAccess = encryptToken(tokens.access_token);
    // TikTok business tokens usually don't expire (expires_in 0); store it when they do.
    const tokenExpiresAt = tokens.expires_in > 0 ? new Date(Date.now() + tokens.expires_in * 1000) : null;

    const advertisers = await tiktokService.getAdvertiserInfo(tokens.access_token, advertiserIds);

    // Accounts already in Advertix get the new token; new ones wait for the
    // Connect dialog to pick them (A13).
    const query = await stageConnection(
      workspace.id,
      user.id,
      "TIKTOK",
      { accessToken: encryptedAccess, refreshToken: tokens.refresh_token ? encryptToken(tokens.refresh_token) : null, tokenExpiresAt },
      advertisers.map((adv) => ({
        accountId: adv.id,
        accountName: adv.name || `Advertiser ${adv.id}`,
        currency: adv.currency || null,
        timezone: adv.timezone || null,
        isActive: tiktokAdvertiserActive(adv.status),
      }))
    );
    return res.redirect(`${FRONTEND_URL}/connect/done?${query}`);
  } catch (err) {
    // The message only (TikTok's code and text): never the request, which holds the secret.
    console.error("[tiktok/callback] error:", err instanceof Error ? err.message : err);
    return res.redirect(failureUrl);
  }
});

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
          platform: "TIKTOK",
        },
      });
      if (!adAccount) {
        return res.status(404).json({ error: "TikTok ad account not found" });
      }
      const result = await syncService.syncTikTokAccount(adAccount);
      res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

/* ── Spark Ads posts (phase 3) ───────────────────────────────────────── */

/** A connected TikTok account in this workspace, or null. */
async function tiktokAccount(userId: string, adAccountId: unknown) {
  if (typeof adAccountId !== "string" || !adAccountId) return null;
  const workspace = await requireWorkspace(userId);
  return prisma.adAccount.findFirst({ where: { id: adAccountId, workspaceId: workspace.id, platform: "TIKTOK" } });
}

/** What the wizard needs about a post; the authorization code stays here. */
const postView = (p: TikTokPost) => ({
  itemId: p.itemId,
  identityId: p.identityId,
  identityType: p.identityType ?? "AUTH_CODE",
  accountName: p.accountName,
  text: p.text,
  itemType: p.itemType,
  posterUrl: p.posterUrl,
  authStatus: p.authStatus,
  authEnd: p.authEnd,
  // Video posts only for now; photo (carousel) posts come later.
  usable: p.itemType !== "CAROUSEL" && Boolean(p.identityId) && !/EXPIRED|CANCEL|INVALID/i.test(p.authStatus ?? ""),
});

/** GET /tiktok/posts?adAccountId=…: posts already allowed for ads on this account. */
router.get("/posts", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const acct = await tiktokAccount(req.dbUserId!, req.query.adAccountId);
    if (!acct) return res.status(404).json({ error: "TikTok ad account not found" });
    if (!acct.isActive) return res.status(409).json({ error: "This TikTok account is disconnected. Reconnect it in Connections." });
    try {
      const posts = await tiktokService.listPosts(decryptToken(acct.accessToken), acct.accountId);
      res.json({ posts: posts.map(postView) });
    } catch (err) {
      const e = tiktokError(err);
      console.error(`[tiktok/posts] list failed: ${e.detail ?? e.message}`);
      res.status(e.status).json({ error: e.message.replace(/ Nothing was changed\.?/, "").replace("didn't accept this change", "couldn't list the posts") });
    }
  } catch (err) {
    next(err);
  }
});

/**
 * POST /tiktok/posts/check { adAccountId, code }: add a post with the ad
 * authorization code its owner made in the TikTok app, and return it.
 */
router.post("/posts/check", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const acct = await tiktokAccount(req.dbUserId!, req.body?.adAccountId);
    if (!acct) return res.status(404).json({ error: "TikTok ad account not found" });
    if (!acct.isActive) return res.status(409).json({ error: "This TikTok account is disconnected. Reconnect it in Connections." });
    const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    if (!/^[A-Za-z0-9#+/=_.:-]{6,300}$/.test(code)) {
      return res.status(400).json({ error: "That doesn't look like a TikTok ad code. Copy the whole code from the TikTok app (it often starts with #)." });
    }
    const token = decryptToken(acct.accessToken);
    // Adding a post that's already on the account is fine: go on and read it.
    let addErr: unknown = null;
    await tiktokService.authorizePost(token, acct.accountId, code).catch((err) => {
      if (!/already|exist|duplicate/i.test(err instanceof Error ? err.message : "")) addErr = err;
    });
    let post: TikTokPost | null = null;
    try {
      post = await tiktokService.getPostByCode(token, acct.accountId, code);
    } catch (err) {
      const e = tiktokError(addErr ?? err);
      // The code is the user's; never logged.
      console.error(`[tiktok/posts/check] failed: ${e.detail ?? e.message}`);
      const said = (e.detail ?? "").replace(/^TikTok API:\s*/, "").replace(/\s*\((code|status): [^)]*\)\s*$/, "").trim();
      return res.status(e.status === 409 || e.status === 502 ? e.status : 400).json({
        error: e.status === 400 ? `TikTok didn't accept this code: ${said || "it gave no reason"}. Check it hasn't expired, or make a new one in the TikTok app.` : e.message.replace(/ Nothing was changed\.?/, ""),
      });
    }
    if (!post) return res.status(202).json({ error: "TikTok is still adding this post. Try again in a minute." });
    res.json({ post: postView(post) });
  } catch (err) {
    next(err);
  }
});

export default router;
