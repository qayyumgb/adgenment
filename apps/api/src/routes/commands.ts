import { Router, type Request, type Response, type NextFunction } from "express";
import { getAccess } from "../lib/access";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { apiBase } from "../services/assets.service";
import { cancelCommand, confirmCommand, decideCommand, getCommand, runApprovedCommand, listCommands, mentionCampaigns, mentionLibrary, parseCommand, requestCommand, retryCommand, setKeepPaused, undoCommand } from "../services/command.service";

/**
 * Advertix Command (V1). Permissions are in lib/access (capabilityFor): the
 * reads are "view", everything else "edit"; each action is then checked again
 * by the route it runs through. The parse endpoint has its own rate limit
 * (index.ts) and costs one AI credit per new command.
 */

const router = Router();
router.use(requireAuth);

const ctx = async (req: Request) => {
  const access = await getAccess(req);
  if (!access) throw Object.assign(new Error("No workspace found"), { status: 404 });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.dbUserId! } });
  return { access, user };
};

const AI_ERRORS: Record<string, [number, string]> = {
  AI_REFUSAL: [422, "Advertix can't read that command. Try saying it differently."],
  AI_PARSE_ERROR: [502, "Advertix couldn't read that command. Try again, or say it more simply."],
  AI_RATE_LIMIT: [429, "Command is busy right now. Try again in a minute."],
  AI_API_ERROR: [503, "Command is unavailable for a moment. Try again shortly."],
};

/** GET /commands?clientId= — recent commands. */
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access } = await ctx(req);
    res.json({ commands: await listCommands(access, req.dbUserId!, req.query.clientId) });
  } catch (err) {
    next(err);
  }
});

/** GET /commands/mentions?kind=campaign|creative|audience&q=&clientId= — things to pick with "/", "@" or "#". */
router.get("/mentions", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access } = await ctx(req);
    const kind = req.query.kind;
    if (kind === "creative") return res.json({ creatives: await mentionLibrary(access, "creative", req.query.q, req.query.clientId, apiBase(req)) });
    if (kind === "audience") return res.json({ audiences: await mentionLibrary(access, "audience", req.query.q, req.query.clientId) });
    res.json({ campaigns: await mentionCampaigns(access, req.query.q, req.query.clientId) });
  } catch (err) {
    next(err);
  }
});

/** GET /commands/:id — one command (the page follows a run with it). After /mentions, so that path wins. */
router.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access, user } = await ctx(req);
    res.json({ command: await getCommand(access, user, req.params.id) });
  } catch (err) {
    next(err);
  }
});

/** POST /commands/parse { text, mentions, clientId } or { commandId, answer, mentions } */
router.post("/parse", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access, user } = await ctx(req);
    // The API's own address, so a studio design's image gets a link Meta can fetch (as the wizard does).
    res.json({ command: await parseCommand(access, user, (req.body ?? {}) as Record<string, unknown>, apiBase(req)) });
  } catch (err) {
    const known = err instanceof Error ? AI_ERRORS[err.message] : undefined;
    if (known) return res.status(known[0]).json({ error: known[1] });
    next(err);
  }
});

/** POST /commands/:id/approve | reject { note } — an owner decides a command waiting for approval, as a whole. */
for (const decision of ["approve", "reject"] as const) {
  router.post(`/:id/${decision}`, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { access, user } = await ctx(req);
      res.json({ command: await decideCommand(access, user, req.params.id, decision, (req.body ?? {}).note) });
    } catch (err) {
      next(err);
    }
  });
}

/** POST /commands/:id/keep-paused { itemId, on } — the "Keep it paused" switch on a launch preview. */
router.post("/:id/keep-paused", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access, user } = await ctx(req);
    res.json({ command: await setKeepPaused(access, user, req.params.id, req.body?.itemId, req.body?.on) });
  } catch (err) {
    next(err);
  }
});

/** POST /commands/:id/request { note } — "Ask for this" on something Command couldn't do. */
router.post("/:id/request", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access, user } = await ctx(req);
    res.json({ command: await requestCommand(access, user, req.params.id, req.body?.note) });
  } catch (err) {
    next(err);
  }
});

/** POST /commands/:id/approved-run — only from an approval replay (never from the outside: approvalReplay is set internally). */
router.post("/:id/approved-run", async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.approvalReplay) return res.status(403).json({ error: "Only an approval can run this." });
    const { user } = await ctx(req);
    res.json(await runApprovedCommand(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

for (const [action, run] of [
  ["confirm", confirmCommand],
  ["retry", retryCommand],
  ["cancel", cancelCommand],
  ["undo", undoCommand],
] as const) {
  router.post(`/:id/${action}`, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { access, user } = await ctx(req);
      res.json({ command: await run(access, user, req.params.id) });
    } catch (err) {
      next(err);
    }
  });
}

export default router;
