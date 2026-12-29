import { Router, type Request, type Response, type NextFunction } from "express";
import {
  Prisma,
  type CreativeType,
  type CreativeStatus,
  type Platform,
} from "@prisma/client";
import { requireAuth } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { requireWorkspace } from "../lib/workspace";
import { ownedOrSharedWhere, parseBodyClientId, parseClientScope } from "../lib/clients";
import { refreshExpiredMetaMedia } from "../services/meta-media-refresh.service";
import { creativeBoard } from "../services/creative-board.service";
import { LibraryError, reusableMetaAds, saveAdToLibrary } from "../services/creative-from-ad.service";
import { onCreativeDeleted, withAssetUrls } from "../services/designs.service";
import multer from "multer";
import { apiBase, assetUrl, createAsset, MAX_UPLOAD_BYTES } from "../services/assets.service";
import { storageConfigured } from "../lib/storage";
import { PlayError, playCreative } from "../services/video-play.service";

const router = Router();
router.use(requireAuth);

const CREATIVE_TYPES: ReadonlyArray<CreativeType> = [
  "IMAGE",
  "VIDEO",
  "CAROUSEL",
  "TEXT",
];
const CREATIVE_STATUSES: ReadonlyArray<CreativeStatus> = [
  "DRAFT",
  "APPROVED",
  "REJECTED",
  "ARCHIVED",
];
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

function isCreativeType(v: unknown): v is CreativeType {
  return typeof v === "string" && CREATIVE_TYPES.includes(v as CreativeType);
}
function isCreativeStatus(v: unknown): v is CreativeStatus {
  return (
    typeof v === "string" && CREATIVE_STATUSES.includes(v as CreativeStatus)
  );
}
function isPlatform(v: unknown): v is Platform {
  return typeof v === "string" && PLATFORMS.includes(v as Platform);
}

/**
 * A video's poster must be a file of this workspace: anything else is dropped,
 * so a creative can't point at someone else's file.
 */
async function checkedContent(workspaceId: string, content: unknown): Promise<unknown> {
  if (!content || typeof content !== "object" || Array.isArray(content)) return content;
  const c = content as Record<string, unknown>;
  if (!("posterAssetId" in c)) return content;
  const id = c.posterAssetId;
  const ok = typeof id === "string" && (await prisma.asset.count({ where: { id, workspaceId, kind: "poster" } })) > 0;
  if (ok) return content;
  const rest = { ...c };
  delete rest.posterAssetId;
  return rest;
}

const posterUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

/**
 * GET /creatives
 */
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const { type, status, search, platform } = req.query;
    const page = Math.max(
      1,
      parseInt(String(req.query.page ?? "1"), 10) || 1
    );
    const limit = Math.min(
      100,
      Math.max(1, parseInt(String(req.query.limit ?? "12"), 10) || 12)
    );

    const clientScope = await parseClientScope(req, workspace.id);
    const where: Prisma.CreativeWhereInput = {
      workspaceId: workspace.id,
      ...ownedOrSharedWhere(clientScope),
    };
    if (isCreativeType(type)) where.type = type;
    if (isCreativeStatus(status)) where.status = status;
    if (typeof search === "string" && search.trim() !== "") {
      where.name = { contains: search.trim(), mode: "insensitive" };
    }
    if (isPlatform(platform)) {
      where.campaign = { platform };
    }
    // A draft's Ads tab: the creatives linked to it, used when it's published.
    if (typeof req.query.campaignId === "string" && /^[a-z0-9]{10,40}$/i.test(req.query.campaignId)) {
      where.campaignId = req.query.campaignId;
    }

    const [total, creatives] = await Promise.all([
      prisma.creative.count({ where }),
      prisma.creative.findMany({
        where,
        include: {
          campaign: { select: { name: true, platform: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    // Meta CDN preview URLs expire after a few days; re-resolve stale ones
    // from the stored imageHash / videoId (no-op when nothing is stale).
    await refreshExpiredMetaMedia(workspace.id, creatives);
    // Made in the editor (C19): a fresh signed link to the file in R2.
    withAssetUrls(apiBase(req), creatives);

    res.json({
      creatives,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /creatives/board?days=30&clientId= — library creatives and synced Meta
 * ads as one list, with results, delivery status and fatigue (plan A8).
 */
router.get("/board", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const clientScope = await parseClientScope(req, workspace.id);
    const days = Math.min(90, Math.max(1, parseInt(String(req.query.days ?? "30"), 10) || 30));
    res.json(await creativeBoard(workspace.id, clientScope, days, apiBase(req)));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /creatives/meta-ads?clientId= — ads synced from Meta that can be reused
 * and aren't in the library yet (the publish wizard's "From your Meta ads").
 */
router.get("/meta-ads", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const clientScope = await parseClientScope(req, workspace.id);
    res.json({ ads: await reusableMetaAds(workspace.id, clientScope) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /creatives/from-ad/:adId — save a synced Meta ad to the library, with
 * its image hash / video id / cards, so it can be published again. Returns
 * the existing creative when it was saved before (201 only when new).
 */
router.post("/from-ad/:adId", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const clientScope = await parseClientScope(req, workspace.id);
    const { creative, created } = await saveAdToLibrary(workspace.id, clientScope, req.params.adId);
    res.status(created ? 201 : 200).json(creative);
  } catch (err) {
    if (err instanceof LibraryError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * POST /creatives/poster (multipart `image`): a video's poster frame, kept in
 * file storage. Videos stored on TikTok need it: TikTok's cover links expire
 * in hours. The creative stores `posterAssetId`; lists sign a fresh link.
 */
router.post("/poster", posterUpload.single("image"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    if (!storageConfigured()) return res.status(503).json({ error: "File storage isn't set up on this server yet, so the video's poster can't be saved." });
    if (!req.file?.buffer?.length) return res.status(400).json({ error: "No image received (field name must be 'image')." });
    const a = await createAsset({ workspaceId: workspace.id, createdById: req.dbUserId ?? null, kind: "poster", input: req.file.buffer, quality: 82 });
    res.status(201).json({ posterAssetId: a.id, url: assetUrl(apiBase(req), a.id) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /creatives
 */
router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const { name, type, content, campaignId, aiGenerated, status } =
      req.body ?? {};
    const clientId = await parseBodyClientId(req.body?.clientId, workspace.id);

    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "name is required" });
    }
    if (!isCreativeType(type)) {
      return res.status(400).json({ error: "Invalid or missing type" });
    }
    if (content === undefined || content === null) {
      return res.status(400).json({ error: "content is required" });
    }

    if (typeof campaignId === "string" && campaignId.trim()) {
      const c = await prisma.campaign.findFirst({
        where: { id: campaignId, workspaceId: workspace.id },
        select: { id: true },
      });
      if (!c) {
        return res
          .status(404)
          .json({ error: "Campaign not found in this workspace" });
      }
    }

    const creative = await prisma.creative.create({
      data: {
        workspaceId: workspace.id,
        name: name.trim(),
        type,
        content: (await checkedContent(workspace.id, content)) as Prisma.InputJsonValue,
        campaignId:
          typeof campaignId === "string" && campaignId.trim()
            ? campaignId
            : null,
        aiGenerated: aiGenerated === true,
        status: isCreativeStatus(status) ? status : "DRAFT",
        clientId: clientId ?? null,
      },
    });
    res.status(201).json(creative);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /creatives/:id/play — a fresh playable link for a video creative
 * (Meta or TikTok file, or why it can't play). Links expire: not cached.
 */
router.get("/:id/play", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    res.set("Cache-Control", "no-store");
    res.json(await playCreative(workspace.id, req.params.id));
  } catch (err) {
    if (err instanceof PlayError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * PUT /creatives/:id
 */
router.put("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const workspace = await requireWorkspace(req.dbUserId!);
    const existing = await prisma.creative.findFirst({
      where: { id: req.params.id, workspaceId: workspace.id },
    });
    if (!existing) {
      return res.status(404).json({ error: "Creative not found" });
    }

    const { name, content, status } = req.body ?? {};
    const data: Prisma.CreativeUpdateInput = {};
    if (typeof name === "string" && name.trim()) data.name = name.trim();
    if (content !== undefined) {
      data.content = (await checkedContent(workspace.id, content)) as Prisma.InputJsonValue;
    }
    if (isCreativeStatus(status)) data.status = status;
    const clientId = await parseBodyClientId(req.body?.clientId, workspace.id);
    if (clientId !== undefined) {
      data.client = clientId ? { connect: { id: clientId } } : { disconnect: true };
    }

    const updated = await prisma.creative.update({
      where: { id: existing.id },
      data,
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /creatives/:id
 */
router.delete(
  "/:id",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const workspace = await requireWorkspace(req.dbUserId!);
      const existing = await prisma.creative.findFirst({
        where: { id: req.params.id, workspaceId: workspace.id },
      });
      if (!existing) {
        return res.status(404).json({ error: "Creative not found" });
      }
      await prisma.creative.delete({ where: { id: existing.id } });
      // Made in the editor (C19): its design and its files in R2 go too.
      await onCreativeDeleted(workspace.id, existing.content).catch((err) => console.error("[creatives] file cleanup:", err instanceof Error ? err.message : err));
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
