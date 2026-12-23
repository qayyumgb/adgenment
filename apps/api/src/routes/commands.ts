import { Router, type Request, type Response, type NextFunction } from "express";
import { getAccess } from "../lib/access";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { cancelCommand, confirmCommand, listCommands, mentionCampaigns, parseCommand, retryCommand, undoCommand } from "../services/command.service";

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

/** GET /commands/mentions?q=&clientId= — campaigns to pick with "/". */
router.get("/mentions", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access } = await ctx(req);
    res.json({ campaigns: await mentionCampaigns(access, req.query.q, req.query.clientId) });
  } catch (err) {
    next(err);
  }
});

/** POST /commands/parse { text, mentions, clientId } or { commandId, answer, mentions } */
router.post("/parse", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { access, user } = await ctx(req);
    res.json({ command: await parseCommand(access, user, (req.body ?? {}) as Record<string, unknown>) });
  } catch (err) {
    const known = err instanceof Error ? AI_ERRORS[err.message] : undefined;
    if (known) return res.status(known[0]).json({ error: known[1] });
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
