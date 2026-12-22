import { Router, type Request, type Response, type NextFunction } from "express";
import { getAccess } from "../lib/access";
import { requireAuth } from "../middleware/auth";
import { safetySettings, saveSafetySettings } from "../services/safety.service";
import { autopilotSettings, refreshTargets, savePilot, saveTarget } from "../services/autopilot.service";
import { createRule, deleteRule, listRules, parseRule, previewRule, previewSavedRule, ruleHistory, setRuleEnabled, updateRule } from "../services/rules.service";

/**
 * Automation settings (plan C14): safety rules per client, the largest daily
 * cut and "Pause all automation". Everyone reads (lib/access); owners change.
 */

const router = Router();
router.use(requireAuth);

const workspaceOf = async (req: Request) => {
  const a = await getAccess(req);
  if (!a) throw Object.assign(new Error("No workspace found"), { status: 404 });
  return a.workspaceId;
};

/** GET /automation/settings */
router.get("/settings", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await safetySettings(await workspaceOf(req)));
  } catch (err) {
    next(err);
  }
});

/** PUT /automation/settings  { maxCutPct?, automationPaused?, clients?: [{ id, pixel?, cap? }] } */
router.put("/settings", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await saveSafetySettings(await workspaceOf(req), req.body ?? {}));
  } catch (err) {
    next(err);
  }
});

/* ── Autopilot ────────────────────────────────────────────────────────── */

/** GET /automation/autopilot — each client's target, mode and open target suggestions. */
router.get("/autopilot", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const a = await getAccess(req);
    if (!a) return res.status(404).json({ error: "No workspace found" });
    res.json(await autopilotSettings(a));
  } catch (err) {
    next(err);
  }
});

/** PUT /automation/autopilot  { maxPct?, clients?: [{ id, mode: "OFF" | "SMALL" | "AUTOPILOT" }] } — owners. */
router.put("/autopilot", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const a = await getAccess(req);
    if (!a) return res.status(404).json({ error: "No workspace found" });
    res.json(await savePilot(a, (req.body ?? {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

/** PUT /automation/autopilot/clients/:id  { targetResult, targetCpa, targetRoas } — members who can edit. */
router.put("/autopilot/clients/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const a = await getAccess(req);
    if (!a) return res.status(404).json({ error: "No workspace found" });
    await saveTarget(a, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    res.json(await autopilotSettings(a));
  } catch (err) {
    next(err);
  }
});

/** POST /automation/autopilot/refresh — check the targets now (suggestions only; changes nothing). */
router.post("/autopilot/refresh", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const a = await getAccess(req);
    if (!a) return res.status(404).json({ error: "No workspace found" });
    await refreshTargets(a.workspaceId);
    res.json(await autopilotSettings(a));
  } catch (err) {
    next(err);
  }
});

/* ── Automation rules ─────────────────────────────────────────────────── */

const accessOf = async (req: Request) => {
  const a = await getAccess(req);
  if (!a) throw Object.assign(new Error("No workspace found"), { status: 404 });
  return a;
};
type Body = Record<string, unknown>;

/** GET /automation/rules */
router.get("/rules", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await listRules(await accessOf(req)));
  } catch (err) {
    next(err);
  }
});

/** GET /automation/rules/history?ruleId=&limit= — what rules did, newest first. */
router.get("/rules/history", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ruleId = typeof req.query.ruleId === "string" && req.query.ruleId ? req.query.ruleId : null;
    res.json(await ruleHistory(await accessOf(req), ruleId, Number(req.query.limit) || 50));
  } catch (err) {
    next(err);
  }
});

/** POST /automation/rules/preview — what a draft rule would do now and in the last 30 days (changes nothing). */
router.post("/rules/preview", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await accessOf(req);
    const input = await parseRule({ ...((req.body ?? {}) as Body), enabled: false }, access);
    res.json(await previewRule(access.workspaceId, input));
  } catch (err) {
    next(err);
  }
});

/** GET /automation/rules/:id/preview */
router.get("/rules/:id/preview", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await previewSavedRule(await accessOf(req), req.params.id));
  } catch (err) {
    next(err);
  }
});

/** POST /automation/rules */
router.post("/rules", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await accessOf(req);
    const id = await createRule(access, req.dbUserId ?? null, await parseRule((req.body ?? {}) as Body, access));
    res.status(201).json({ id });
  } catch (err) {
    next(err);
  }
});

/** PUT /automation/rules/:id — save the whole rule (counts as an edit). */
router.put("/rules/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await accessOf(req);
    await updateRule(access, req.params.id, await parseRule((req.body ?? {}) as Body, access));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** PATCH /automation/rules/:id  { enabled } — switch on / off. */
router.patch("/rules/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    await setRuleEnabled(await accessOf(req), req.params.id, (req.body as Body | undefined)?.enabled === true);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** DELETE /automation/rules/:id */
router.delete("/rules/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    await deleteRule(await accessOf(req), req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
