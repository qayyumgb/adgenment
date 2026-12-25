import { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import multer from "multer";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { encryptToken } from "../lib/crypto";
import { getUserWorkspace, requireWorkspace } from "../lib/workspace";
import { tiktokAdvertiserActive, tiktokService, type TikTokPost, type TikTokVideo } from "../services/tiktok.service";
import { metaService } from "../services/meta.service";
import { getAccess } from "../lib/access";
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

/* ── Uploaded videos: ads without a TikTok profile ──────────────────── */

/** Videos are passed on to TikTok, never kept. TikTok takes up to 500 MB; we hold 200 MB in memory at most. */
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const videoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_VIDEO_BYTES, files: 1 } });
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_LOGO_BYTES, files: 1, fields: 5 } });

/** Multer, with its refusals in plain words. */
function fileField(m: multer.Multer, field: string, tooBig: string): RequestHandler {
  return (req, res, next) =>
    m.single(field)(req, res, (err: unknown) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? tooBig : "That upload didn't work. Pick one file and try again." });
      next(err);
    });
}

/** TikTok's refusal of an upload, in plain words (`doing`: "upload the video"). */
function uploadRefusal(err: unknown, doing: string) {
  const e = tiktokError(err);
  const said = (e.detail ?? "").replace(/^TikTok API:\s*/, "").replace(/\s*\((code|status): [^)]*\)\s*$/, "").trim().replace(/\.$/, "");
  if (/\(code: NO_COVER\)/.test(e.detail ?? "")) return { status: 502, error: "TikTok is still processing the video. Try again in a minute." };
  return {
    status: e.status,
    error: e.status === 400 ? `TikTok couldn't ${doing}: ${said || "it gave no reason"}.` : e.message.replace(/ Nothing was changed\.?/, ""),
    detail: e.detail,
  };
}

/** What the wizard keeps about an uploaded video: the video, and the cover image TikTok asks for with it. */
async function videoView(token: string, advertiserId: string, v: TikTokVideo, name: string | null) {
  const cover = await tiktokService.videoCoverImage(token, advertiserId, v);
  return {
    videoId: v.videoId,
    coverImageId: cover.imageId,
    coverUrl: cover.url ?? v.coverUrl,
    width: v.width,
    height: v.height,
    duration: v.duration,
    name: name ?? v.name,
  };
}

/** An active TikTok account in this workspace, or the answer that says why not. */
async function activeAccount(req: Request, res: Response, adAccountId: unknown) {
  const acct = await tiktokAccount(req.dbUserId!, adAccountId);
  if (!acct) {
    res.status(404).json({ error: "TikTok ad account not found" });
    return null;
  }
  if (!acct.isActive) {
    res.status(409).json({ error: "This TikTok account is disconnected. Reconnect it in Connections." });
    return null;
  }
  return acct;
}

/** POST /tiktok/videos?adAccountId=… (multipart `video`): upload a video for the ad. */
router.post(
  "/videos",
  requireAuth,
  fileField(videoUpload, "video", "That video is over 200 MB. Make it smaller (shorter, or 1080p) and try again."),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const acct = await activeAccount(req, res, req.query.adAccountId);
      if (!acct) return;
      const file = req.file;
      if (!file) return res.status(400).json({ error: "Pick a video file to upload." });
      if (!file.mimetype.startsWith("video/")) return res.status(400).json({ error: "That file isn't a video. Use an MP4 or MOV file." });
      const token = decryptToken(acct.accessToken);
      try {
        const v = await tiktokService.uploadVideoFile(token, acct.accountId, file.buffer, file.originalname || "video.mp4", file.mimetype);
        res.json({ video: await videoView(token, acct.accountId, v, file.originalname || null) });
      } catch (err) {
        const r = uploadRefusal(err, "take this video");
        console.error(`[tiktok/videos] upload failed: ${r.detail ?? r.error}`);
        res.status(r.status).json({ error: r.error });
      }
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /tiktok/videos/from-library { adAccountId, creativeId }: send a video
 * from the creative library to TikTok. A video uploaded to Meta is fetched
 * from Meta (its download link); a pasted link goes as it is.
 */
router.post("/videos/from-library", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const acct = await activeAccount(req, res, req.body?.adAccountId);
    if (!acct) return;
    const creativeId = typeof req.body?.creativeId === "string" ? req.body.creativeId : "";
    const creative = creativeId
      ? await prisma.creative.findFirst({ where: { id: creativeId, workspaceId: acct.workspaceId, type: "VIDEO" }, select: { id: true, name: true, content: true, clientId: true } })
      : null;
    // A member limited to some clients only sees theirs and the shared ones.
    const allowed = (await getAccess(req))?.clientIds ?? null;
    if (!creative || (allowed && creative.clientId && !allowed.includes(creative.clientId))) {
      return res.status(404).json({ error: "That video isn't in your creative library." });
    }
    const content = creative.content && typeof creative.content === "object" && !Array.isArray(creative.content) ? (creative.content as Record<string, unknown>) : {};
    const metaVideoId = typeof content.videoId === "string" && /^\d+$/.test(content.videoId) ? content.videoId : null;
    let source: string | null = null;
    if (metaVideoId) {
      // The video lives in one of the workspace's Meta ad accounts: ask them for its download link.
      const metaAccounts = await prisma.adAccount.findMany({
        where: { workspaceId: acct.workspaceId, platform: "META", isActive: true },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { accessToken: true },
      });
      for (const m of metaAccounts) {
        source = await metaService
          .getVideoSource(metaService.decryptToken(m.accessToken), metaVideoId)
          .then((r) => r.source)
          .catch(() => null);
        if (source) break;
      }
      if (!source) {
        return res.status(409).json({
          error: metaAccounts.length
            ? "Meta didn't share this video's file, so it can't go to TikTok from the library. Upload the video file here instead."
            : "This video is stored on Meta and no Meta account is connected to fetch it. Upload the video file here instead.",
        });
      }
    } else {
      const link = typeof content.videoUrl === "string" ? content.videoUrl : typeof content.url === "string" ? content.url : "";
      if (/^https:\/\/\S+$/i.test(link)) source = link;
    }
    if (!source) return res.status(400).json({ error: "This library video has no file Advertix can send. Upload the video file here instead." });

    const token = decryptToken(acct.accessToken);
    try {
      const v = await tiktokService.uploadVideoByUrl(token, acct.accountId, source, creative.name || "Library video");
      res.json({ video: { ...(await videoView(token, acct.accountId, v, creative.name)), libraryCreativeId: creative.id } });
    } catch (err) {
      const r = uploadRefusal(err, "take this video");
      // The link is signed (Meta) or the user's: never logged.
      console.error(`[tiktok/videos/from-library] failed: ${r.detail ?? r.error}`);
      res.status(r.status).json({ error: r.error });
    }
  } catch (err) {
    next(err);
  }
});

/** GET /tiktok/identities?adAccountId=…: names and logos made for this account's ads. */
router.get("/identities", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const acct = await activeAccount(req, res, req.query.adAccountId);
    if (!acct) return;
    try {
      res.json({ identities: await tiktokService.listIdentities(decryptToken(acct.accessToken), acct.accountId) });
    } catch (err) {
      const r = uploadRefusal(err, "list the names and logos");
      console.error(`[tiktok/identities] list failed: ${r.detail ?? r.error}`);
      res.status(r.status).json({ error: r.error });
    }
  } catch (err) {
    next(err);
  }
});

/** POST /tiktok/identities?adAccountId=… (multipart `logo` + `displayName`): a new name and logo for ads. */
router.post(
  "/identities",
  requireAuth,
  fileField(logoUpload, "logo", "That logo is over 5 MB. Use a smaller image."),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const acct = await activeAccount(req, res, req.query.adAccountId);
      if (!acct) return;
      const displayName = typeof req.body?.displayName === "string" ? req.body.displayName.trim().replace(/\s+/g, " ") : "";
      if (!displayName || displayName.length > 40) {
        return res.status(400).json({ error: "Give the ad a name of up to 40 characters, like your brand name." });
      }
      const file = req.file;
      if (!file || !/^image\/(png|jpe?g)$/.test(file.mimetype)) return res.status(400).json({ error: "Add a logo as a PNG or JPG image." });
      const token = decryptToken(acct.accessToken);
      try {
        const logo = await tiktokService.uploadImageFile(token, acct.accountId, file.buffer, file.originalname || "logo.png", file.mimetype);
        const identityId = await tiktokService.createIdentity(token, acct.accountId, displayName, logo.imageId);
        res.status(201).json({ identity: { identityId, displayName, avatarUrl: logo.url } });
      } catch (err) {
        const r = uploadRefusal(err, "save this name and logo");
        console.error(`[tiktok/identities] create failed: ${r.detail ?? r.error}`);
        res.status(r.status).json({ error: r.error });
      }
    } catch (err) {
      next(err);
    }
  }
);

export default router;
