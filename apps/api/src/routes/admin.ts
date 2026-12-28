import { Router, type Request, type Response, type NextFunction } from "express";
import { requireAuth } from "../middleware/auth";
import { adminCancelDeletion, adminScheduleDeletion, adminWorkspaces, deletionHistory, isSuperadmin } from "../services/retention.service";
import { adminUserActivity, adminUsers } from "../services/admin-users.service";
import { setTopicStatus, unmetRequests } from "../services/command-gaps.service";
import { aiPromptLogs } from "../services/ai-log.service";
import { listLessons, reviewUnmetCommands, updateLesson } from "../services/command-lessons.service";

/**
 * Superadmin (plan C15b): locked workspaces and their deletion. Only users
 * listed in SUPERADMIN_EMAILS / SUPERADMIN_CLERK_IDS get past the guard; everyone
 * else gets a 404, so the routes don't advertise themselves. No workspace
 * role or plan check applies here (lib/access skips /admin).
 */

const router = Router();
router.use(requireAuth);
router.use((req: Request, res: Response, next: NextFunction) => (isSuperadmin(req.user) ? next() : res.status(404).json({ error: "Not found" })));

const by = (req: Request) => req.user?.email ?? req.user?.clerkId ?? "superadmin";

/** GET /admin/workspaces?filter=locked|all */
router.get("/workspaces", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ workspaces: await adminWorkspaces(req.query.filter === "all" ? "all" : "locked") });
  } catch (err) {
    next(err);
  }
});

/** POST /admin/workspaces/:id/delete { confirmName } — deleted in 7 days unless they choose a plan. */
router.post("/workspaces/:id/delete", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await adminScheduleDeletion(req.params.id, req.body?.confirmName, by(req)));
  } catch (err) {
    next(err);
  }
});

/** POST /admin/workspaces/:id/cancel-deletion */
router.post("/workspaces/:id/cancel-deletion", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await adminCancelDeletion(req.params.id, by(req)));
  } catch (err) {
    next(err);
  }
});

/** GET /admin/users — everyone who signed up (leads), newest first, with how far they got. */
router.get("/users", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ users: await adminUsers() });
  } catch (err) {
    next(err);
  }
});

/** GET /admin/users/:id/activity — one user's milestones and latest changes. */
router.get("/users/:id/activity", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const r = await adminUserActivity(req.params.id);
    if (!r) return res.status(404).json({ error: "User not found" });
    res.json(r);
  } catch (err) {
    next(err);
  }
});

/** GET /admin/requests?days=90 — what Command couldn't do, grouped by topic (Unmet requests). */
router.get("/requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await unmetRequests(Number(req.query.days) || 90));
  } catch (err) {
    next(err);
  }
});

/** POST /admin/requests/topic { topic, status } — Open, Planned, Done or Won't do. */
router.post("/requests/topic", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await setTopicStatus(req.body?.topic, req.body?.status, by(req)));
  } catch (err) {
    next(err);
  }
});

/** GET /admin/ai-prompts?days&feature&outcome&search&cursor — every AI request, newest first, with a summary per feature. */
router.get("/ai-prompts", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await aiPromptLogs(req.query));
  } catch (err) {
    next(err);
  }
});

/** GET /admin/command-lessons?status=PROPOSED|ACTIVE|REJECTED — Command lessons. */
router.get("/command-lessons", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await listLessons(req.query.status));
  } catch (err) {
    next(err);
  }
});

/** POST /admin/command-lessons/review — run the daily review now (one at a time, at most every 10 minutes). */
let lastManualReview = 0;
router.post("/command-lessons/review", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    if (Date.now() - lastManualReview < 10 * 60_000) return res.status(429).json({ error: "The review ran in the last 10 minutes. Try again later." });
    lastManualReview = Date.now();
    res.json(await reviewUnmetCommands());
  } catch (err) {
    next(err);
  }
});

/** POST /admin/command-lessons/:id { status?, pattern?, guidance? } — turn on, turn off, or reword (reworded ones are tested again). */
router.post("/command-lessons/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await updateLesson(req.params.id, req.body ?? {}, by(req)));
  } catch (err) {
    next(err);
  }
});

/** GET /admin/deletions — every scheduled deletion, newest first. */
router.get("/deletions", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ deletions: await deletionHistory() });
  } catch (err) {
    next(err);
  }
});

export default router;
