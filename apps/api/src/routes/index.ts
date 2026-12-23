import { Router } from "express";
import authRouter from "./auth";
import campaignRouter from "./campaigns";
import campaignStructureRouter from "./campaign-structure";
import autoPauseRouter from "./auto-pause";
import { campaignHoursRouter, hoursRouter } from "./hours";
import analyticsRouter from "./analytics";
import aiRouter from "./ai";
import adAccountRouter from "./ad-accounts";
import creativeRouter from "./creatives";
import audienceRouter from "./audiences";
import budgetOptimizerRouter from "./budget-optimizer";
import insightsRouter from "./insights";
import workspaceRouter from "./workspace";
import metaRouter from "./meta";
import googleRouter from "./google";
import tiktokRouter from "./tiktok";
import linkedinRouter from "./linkedin";
import clientRouter from "./clients";
import budgetsRouter from "./budgets";
import suggestionsRouter from "./suggestions";
import plansRouter from "./plans";
import changeLogRouter from "./change-log";
import invitesRouter from "./invites";
import connectionsRouter from "./connections";
import approvalsRouter from "./approvals";
import automationRouter from "./automation";
import commandsRouter from "./commands";
import alertsRouter from "./alerts";
import { publicPortalRouter, sharesRouter } from "./portal";
import reportsRouter from "./reports";
import billingRouter from "./billing";
import calendarRouter from "./calendar";
import experimentsRouter, { campaignExperimentsRouter } from "./experiments";
import adminRouter from "./admin";
import { assetsRouter, brandRouter, designsRouter } from "./designs";
import { roleGuard } from "../lib/access";
import { planGate } from "../lib/plan-gate";
import { approvalGate } from "../services/approvals.service";
import { registerApiRouter } from "../lib/internal-request";

const router = Router();

// Team roles (B6): every request with a token is checked here first.
router.use(roleGuard);
// Plans (C15): a locked workspace only reaches Billing and Settings; plan features are checked here.
router.use(planGate);
// Approvals (C1): a Media buyer's spend change may wait for an owner instead of running.
router.use(approvalGate);

router.use("/auth", authRouter);
router.use("/campaigns", campaignRouter);
router.use("/campaigns", campaignStructureRouter);
router.use("/campaigns", autoPauseRouter);
router.use("/campaigns", campaignHoursRouter);
router.use("/campaigns", campaignExperimentsRouter);
router.use("/analytics", analyticsRouter);
router.use("/ai", aiRouter);
router.use("/ad-accounts", adAccountRouter);
router.use("/connections", connectionsRouter);
router.use("/creatives", creativeRouter);
router.use("/audiences", audienceRouter);
router.use("/budget-optimizer", budgetOptimizerRouter);
router.use("/insights", insightsRouter);
router.use("/workspace", workspaceRouter);
router.use("/meta", metaRouter);
router.use("/google", googleRouter);
router.use("/tiktok", tiktokRouter);
router.use("/linkedin", linkedinRouter);
router.use("/clients", clientRouter);
router.use("/budgets", budgetsRouter);
router.use("/suggestions", suggestionsRouter);
router.use("/plans", plansRouter);
router.use("/change-log", changeLogRouter);
router.use("/invites", invitesRouter);
router.use("/approvals", approvalsRouter);
router.use("/automation", automationRouter);
router.use("/commands", commandsRouter);
router.use("/alerts", alertsRouter);
router.use("/shares", sharesRouter);
router.use("/reports", reportsRouter);
router.use("/billing", billingRouter);
router.use("/calendar", calendarRouter);
router.use("/hours", hoursRouter);
router.use("/experiments", experimentsRouter);
// Superadmin (C15b): locked workspaces and their deletion; its own guard.
router.use("/admin", adminRouter);
// Creative editor (C19): designs, and their files by signed link.
router.use("/designs", designsRouter);
router.use("/assets", assetsRouter);
router.use("/brand-kit", brandRouter);
// Public (C4): the client portal; the token in the link is the only key.
router.use("/portal", publicPortalRouter);

// Approving replays a held request, and Command runs its actions, through this same router.
registerApiRouter(router);

export default router;
