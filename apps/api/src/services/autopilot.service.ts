import { Prisma, type AdSet } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { BILLING_SELECT, hasFeature, lockedWorkspaceIds } from "../lib/plans";
import { escapeHtml } from "../lib/email";
import { money } from "../lib/format";
import type { Access } from "../lib/access";
import { AUTOMATION_PLATFORMS, adSetBudgetBlocker, automationBudgetFloor, budgetBlocker, ownStatus, statusBlocker, type CampaignWithAccount } from "./campaign-actions.service";
import { engagementFor, outcomeFor, type Outcome } from "./sync.service";
import { suggestionsService, type TargetDraft } from "./suggestions.service";
import { computePacing } from "./pacing.service";
import { notifyMembers } from "./notifications.service";
import { addDays, localDay } from "./rules.service";
import { listExperiments, scaleSuggestion } from "./experiments.service";
import { MIN_CONVERSIONS_AUTO, refreshWindows } from "./dayparting.service";
import { MIN_DAYS } from "./hours.service";

/**
 * Autopilot (Meta and TikTok). Each client can have a target: a cost per result
 * (per lead, per purchase, …) and/or a ROAS. Every hour Advertix compares each
 * active campaign or ad set (TikTok: ad group) that holds a daily budget against it, over the
 * last 7 completed days, and suggests:
 *
 * - **Pause** a clear loser: spent 3x the target cost per result without one
 *   result (ROAS: 3 days of budget without a sale).
 * - **Lower the budget** while it runs well above target.
 * - **Raise the budget** while it beats the target and spends its budget
 *   (it's held back by the budget, not by the platform finding people).
 *
 * Everyone sees these as suggestions. Clients set to Autopilot get them
 * applied on their own, together with their smart hours suggestions and the
 * winners of conclusive A/B tests, within limits:
 *
 * - one automatic budget move per campaign / ad set a day (all automation),
 *   none within 3 days of any budget change, at most the workspace's
 *   Autopilot limit (default 20%) per move;
 * - no raise that would push the client past its monthly budget, and none
 *   while the monthly-cap safety rule holds it down;
 * - only on data synced today; never for "Ask first" clients; an Undo keeps
 *   that suggestion away for 7 days; "Pause all automation", a locked
 *   workspace or a plan without automation stops it.
 *
 * Every change is in Activity with Undo for 7 days and is emailed to owners
 * and media buyers.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;
const WINDOW_DAYS = 7;
/** A unit must have delivered on this many of the 7 days (not new, not stop-start). */
const MIN_ACTIVE_DAYS = 5;
/** No suggestion for a unit whose budget changed this recently (the platform needs time to settle). */
const SETTLE_MS = 72 * HOUR;
const STALE_MS = 12 * HOUR;

export const TARGET_RESULTS = ["purchase", "lead", "conversation", "call", "registration", "install"] as const;
export type TargetResult = (typeof TARGET_RESULTS)[number];
export const RESULT_WORDS: Record<TargetResult, [string, string]> = {
  purchase: ["purchase", "purchases"],
  lead: ["lead", "leads"],
  conversation: ["conversation", "conversations"],
  call: ["call", "calls"],
  registration: ["registration", "registrations"],
  install: ["install", "installs"],
};

export type Target = { mode: "CPA"; cpa: number; result: TargetResult } | { mode: "ROAS"; roas: number };
export type Window = { spend: number; results: number; revenue: number; activeDays: number; budget: number };
export type Verdict = { kind: "PAUSE" | "DOWN" | "UP"; pct: number; why: string; confidence: "HIGH" | "MEDIUM" };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** What the numbers say against the target (null: on target, too little data, or nothing to do). Pure. */
export function judge(w: Window, t: Target, maxPct: number, currency: string | null): Verdict | null {
  if (w.activeDays < MIN_ACTIVE_DAYS || !(w.budget > 0) || !(w.spend > 0)) return null;
  const half = Math.max(5, Math.round(maxPct / 2));
  // Share of the budget it spent: near 1 = the budget is what holds it back.
  const used = w.spend / (w.budget * WINDOW_DAYS);
  const spent = `${money(w.spend, currency)} spent over the last 7 days`;

  if (t.mode === "CPA") {
    const [one, many] = RESULT_WORDS[t.result];
    const target = money(t.cpa, currency);
    if (w.results === 0) {
      if (w.spend < 3 * t.cpa) return null;
      return { kind: "PAUSE", pct: 0, why: `${spent} without a single ${one}, over 3x your ${target} target per ${one}.`, confidence: w.spend >= 5 * t.cpa ? "HIGH" : "MEDIUM" };
    }
    const cpa = w.spend / w.results;
    const got = `${w.results.toLocaleString("en-US")} ${w.results === 1 ? one : many} at ${money(cpa, currency)} each over the last 7 days`;
    if (cpa >= 1.3 * t.cpa && w.spend >= 2 * t.cpa) {
      return { kind: "DOWN", pct: cpa >= 1.6 * t.cpa ? maxPct : half, why: `${got}, ${Math.round((cpa / t.cpa - 1) * 100)}% above your ${target} target.`, confidence: w.results >= 10 ? "HIGH" : "MEDIUM" };
    }
    if (w.results >= 3 && cpa <= 0.8 * t.cpa && used >= 0.8) {
      return { kind: "UP", pct: cpa <= 0.6 * t.cpa ? maxPct : half, why: `${got}, ${Math.round((1 - cpa / t.cpa) * 100)}% under your ${target} target, and it spent ${Math.round(Math.min(1, used) * 100)}% of its budget: room to grow.`, confidence: w.results >= 10 ? "HIGH" : "MEDIUM" };
    }
    return null;
  }

  const roas = w.revenue / w.spend;
  const target = `${t.roas}x`;
  if (w.revenue === 0 && w.results === 0) {
    if (w.spend < 3 * w.budget) return null;
    return { kind: "PAUSE", pct: 0, why: `${spent} without a sale (your ROAS target is ${target}).`, confidence: w.spend >= 5 * w.budget ? "HIGH" : "MEDIUM" };
  }
  const got = `ROAS ${roas.toFixed(2)}x over the last 7 days (${money(w.revenue, currency)} in sales on ${money(w.spend, currency)})`;
  if (roas <= 0.7 * t.roas && w.spend >= 2 * w.budget) {
    return { kind: "DOWN", pct: roas <= 0.5 * t.roas ? maxPct : half, why: `${got}, below your ${target} target.`, confidence: w.results >= 10 ? "HIGH" : "MEDIUM" };
  }
  if (w.results >= 3 && roas >= 1.25 * t.roas && used >= 0.8) {
    return { kind: "UP", pct: roas >= 1.6 * t.roas ? maxPct : half, why: `${got}, above your ${target} target, and it spent ${Math.round(Math.min(1, used) * 100)}% of its budget: room to grow.`, confidence: w.results >= 10 ? "HIGH" : "MEDIUM" };
  }
  return null;
}

/** The new daily budget for a verdict (null: no real change, or below the account minimum). Pure. */
export function newBudget(from: number, v: Verdict, minDaily: number | null): number | null {
  if (v.kind === "PAUSE") return null;
  let to = round2(from * (1 + ((v.kind === "UP" ? 1 : -1) * v.pct) / 100));
  if (v.kind === "DOWN") to = Math.max(to, minDaily ?? 0);
  return Math.abs(to - from) < 0.01 || (v.kind === "DOWN" && to > from) ? null : to;
}

/* ── Units and their numbers ─────────────────────────────────────────────── */

type Campaign = CampaignWithAccount & { adSets: AdSet[] };
type Unit = { level: "CAMPAIGN" | "AD_SET"; id: string; name: string; campaign: Campaign; adSet?: AdSet; budget: number; outcome: Outcome; days: Map<string, { spend: number; impressions: number; conversions: number; revenue: number }> };

type ClientRow = { id: string; name: string; askFirst: boolean; autopilot: boolean; targetResult: string | null; targetCpa: Prisma.Decimal | null; targetRoas: Prisma.Decimal | null; monthlyBudget: Prisma.Decimal | null };

const targetsOf = (c: ClientRow) => ({
  cpa: c.targetCpa !== null && Number(c.targetCpa) > 0 && (TARGET_RESULTS as readonly string[]).includes(c.targetResult ?? "") ? { cpa: Number(c.targetCpa), result: c.targetResult as TargetResult } : null,
  roas: c.targetRoas !== null && Number(c.targetRoas) > 0 ? Number(c.targetRoas) : null,
});

/** The unit's outcome when every live ad set aims for the same one (and none for engagement), else null. */
function unitOutcome(sets: AdSet[], objective: string | null): Outcome | null {
  if (!sets.length) return outcomeFor(null, objective);
  let o: Outcome | null = null;
  for (const s of sets) {
    if (engagementFor(s.optimizationGoal)) return null;
    const x = outcomeFor(s.optimizationGoal, objective);
    if (!x || (o && o !== x)) return null;
    o = x;
  }
  return o;
}

async function loadUnits(workspaceId: string, clientId: string, now: Date): Promise<Unit[]> {
  const campaigns = (await prisma.campaign.findMany({
    // Running, or switched off for its costly hours by smart hours (it's back on after).
    where: { workspaceId, platform: { in: AUTOMATION_PLATFORMS }, OR: [{ status: "ACTIVE" }, { status: "PAUSED", hoursWindow: { pausedAt: { not: null } } }], externalId: { not: null }, adAccount: { clientId, isActive: true, archivedAt: null } },
    include: { adAccount: true, adSets: true },
  })) as unknown as Campaign[];
  const units: Unit[] = [];
  for (const c of campaigns) {
    const live = c.adSets.filter((s) => s.status !== "ENDED");
    if (!budgetBlocker(c) && Number(c.budget) > 0) {
      const outcome = unitOutcome(live.filter((s) => ownStatus(s) === "ACTIVE"), c.objective);
      if (outcome) units.push({ level: "CAMPAIGN", id: c.id, name: c.name, campaign: c, budget: Number(c.budget), outcome, days: new Map() });
      continue;
    }
    for (const s of live) {
      if (ownStatus(s) !== "ACTIVE" || s.dailyBudget === null || adSetBudgetBlocker(c, s)) continue;
      const outcome = unitOutcome([s], c.objective);
      if (outcome) units.push({ level: "AD_SET", id: s.id, name: s.name, campaign: c, adSet: s, budget: Number(s.dailyBudget), outcome, days: new Map() });
    }
  }
  if (!units.length) return [];

  const since = new Date(now.getTime() - (WINDOW_DAYS + 3) * DAY);
  const byId = new Map(units.map((u) => [u.id, u]));
  const add = (u: Unit | undefined, date: Date, r: { spend: Prisma.Decimal; impressions: number; conversions: number; revenue: Prisma.Decimal }) => {
    if (!u) return;
    const day = date.toISOString().slice(0, 10);
    const d = u.days.get(day) ?? { spend: 0, impressions: 0, conversions: 0, revenue: 0 };
    d.spend += Number(r.spend);
    d.impressions += r.impressions;
    d.conversions += r.conversions;
    d.revenue += Number(r.revenue);
    u.days.set(day, d);
  };
  const fields = { date: true, spend: true, impressions: true, conversions: true, revenue: true } as const;
  const campaignUnits = units.filter((u) => u.level === "CAMPAIGN").map((u) => u.id);
  const setUnits = units.filter((u) => u.level === "AD_SET");
  const [cRows, aRows] = await Promise.all([
    campaignUnits.length ? prisma.campaignMetrics.findMany({ where: { campaignId: { in: campaignUnits }, date: { gte: since } }, select: { ...fields, campaignId: true } }) : Promise.resolve([]),
    setUnits.length ? prisma.adMetrics.findMany({ where: { date: { gte: since }, ad: { adSetId: { in: setUnits.map((u) => u.id) } } }, select: { ...fields, ad: { select: { adSetId: true } } } }) : Promise.resolve([]),
  ]);
  for (const r of cRows) add(byId.get(r.campaignId), r.date, r);
  for (const r of aRows) add(r.ad.adSetId ? byId.get(r.ad.adSetId) : undefined, r.date, r);
  return units;
}

function windowOf(u: Unit, today: string): Window {
  const w: Window = { spend: 0, results: 0, revenue: 0, activeDays: 0, budget: u.budget };
  for (let k = 1; k <= WINDOW_DAYS; k++) {
    const d = u.days.get(addDays(today, -k));
    if (!d) continue;
    w.spend += d.spend;
    w.results += d.conversions;
    w.revenue += d.revenue;
    if (d.impressions > 0) w.activeDays++;
  }
  w.spend = round2(w.spend);
  w.revenue = round2(w.revenue);
  return w;
}

/** Units whose budget changed in the last 3 days (anyone, anywhere: Advertix, automation or Ads Manager via sync). */
async function recentlyChanged(units: Unit[], now: Date) {
  const ids = [...new Set(units.map((u) => u.campaign.id))];
  if (!ids.length) return new Set<string>();
  const rows = await prisma.changeLog.findMany({
    where: { campaignId: { in: ids }, action: { in: ["campaign.budget", "adset.budget"] }, createdAt: { gte: new Date(now.getTime() - SETTLE_MS) } },
    select: { campaignId: true, action: true, after: true },
  });
  const out = new Set<string>();
  for (const r of rows) {
    if (!r.campaignId) continue;
    out.add(r.campaignId); // the campaign unit
    const a = (r.after ?? {}) as Record<string, unknown>;
    if (r.action === "adset.budget" && typeof a.adSetId === "string") out.add(a.adSetId);
    if (r.action === "campaign.budget") for (const u of units) if (u.campaign.id === r.campaignId && u.adSet && u.campaign.externalAdSetId === u.adSet.externalId) out.add(u.id);
  }
  return out;
}

/* ── Suggestions ─────────────────────────────────────────────────────────── */

/** What the platform calls an ad set. */
const setWord = (u: Unit) => (u.campaign.platform === "TIKTOK" ? "ad group" : "ad set");
const unitLabel = (u: Unit) => (u.level === "CAMPAIGN" ? `“${u.name}”` : `${setWord(u)} “${u.name}” (${u.campaign.name})`);

/** One client's target suggestions now. */
async function clientDrafts(workspaceId: string, client: ClientRow, maxPct: number, now: Date): Promise<TargetDraft[]> {
  const t = targetsOf(client);
  if (!t.cpa && !t.roas) return [];
  const units = await loadUnits(workspaceId, client.id, now);
  if (!units.length) return [];
  const pacing = (await computePacing(workspaceId, client.id, undefined, now)).clients[0];
  const daysLeft = (() => {
    const d = new Date(now);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return Math.max(1, last - d.getUTCDate() + 1);
  })();
  const clientCurrency = pacing?.currency ?? null;
  // Money left in the month for raises (null: no monthly budget = no limit from it).
  let room: number | null = pacing?.monthlyBudget ? (pacing.status === "AHEAD" ? 0 : Math.max(0, pacing.monthlyBudget - pacing.projected)) : null;
  const settling = await recentlyChanged(units, now);
  const drafts: TargetDraft[] = [];

  for (const u of units) {
    if (settling.has(u.id)) continue;
    const account = u.campaign.adAccount;
    const currency = account.currency;
    // ROAS for purchase units when set (sales value counts), else the cost-per-result target for its result.
    let target: Target | null = null;
    if (t.roas && u.outcome === "purchase") target = { mode: "ROAS", roas: t.roas };
    else if (t.cpa && u.outcome === t.cpa.result && (!clientCurrency || !currency || clientCurrency.toUpperCase() === currency.toUpperCase())) target = { mode: "CPA", ...t.cpa };
    if (!target) continue;

    const today = localDay(account.timezone, now);
    const v = judge(windowOf(u, today), target, maxPct, currency);
    if (!v) continue;
    const base = {
      sourceRef: client.id,
      clientId: client.id,
      campaignId: u.campaign.id,
      kind: "Target",
      reason: v.why,
      confidence: v.confidence,
      reviewHref: `/campaigns/${u.campaign.id}`,
      expiresAt: new Date(now.getTime() + 2 * DAY),
    };

    if (v.kind === "PAUSE") {
      if (statusBlocker(u.campaign)) continue;
      drafts.push({
        ...base,
        dedupeKey: `target:${u.id}:pause`,
        title: `Pause ${unitLabel(u)}`,
        impact: `Saves ~${money(u.budget * 7, currency)} / week`,
        priority: 2,
        actionType: u.level === "CAMPAIGN" ? "SET_STATUS" : "SET_ADSET_STATUS",
        actionLabel: u.level === "CAMPAIGN" ? "Pause campaign" : `Pause ${setWord(u)}`,
        doneLabel: u.level === "CAMPAIGN" ? "Campaign paused" : setWord(u) === "ad group" ? "Ad group paused" : "Ad set paused",
        actionPayload: u.level === "CAMPAIGN" ? { campaignId: u.campaign.id, status: "PAUSED" } : { campaignId: u.campaign.id, adSetId: u.id, status: "PAUSED" },
      });
      continue;
    }

    const to = newBudget(u.budget, v, automationBudgetFloor(u.campaign, u.level === "AD_SET"));
    if (to === null) continue;
    if (v.kind === "UP" && room !== null) {
      // Raises only while the month still fits (same currency as the monthly budget).
      if (!clientCurrency || !currency || clientCurrency.toUpperCase() !== currency.toUpperCase()) continue;
      const extra = (to - u.budget) * daysLeft;
      if (extra > room) continue;
      room -= extra;
    }
    const up = v.kind === "UP";
    const w = windowOf(u, today);
    const impact =
      up && target.mode === "CPA" && w.results > 0
        ? (() => {
            const n = Math.round(((to - u.budget) * 7 * w.results) / w.spend);
            return n >= 1 ? `~+${n} ${RESULT_WORDS[target.result][n === 1 ? 0 : 1]} / week` : null;
          })()
        : up && target.mode === "ROAS"
          ? `~+${money(((to - u.budget) * 7 * w.revenue) / w.spend, currency)} sales / week`
          : !up
            ? `Saves ~${money((u.budget - to) * 7, currency)} / week`
            : null;
    drafts.push({
      ...base,
      dedupeKey: `target:${u.id}:${up ? "up" : "down"}`,
      title: `${up ? "Raise" : "Lower"} ${unitLabel(u)} from ${money(u.budget, currency)} to ${money(to, currency)}/day`,
      impact,
      priority: up ? 4 : 3,
      actionType: u.level === "CAMPAIGN" ? "SET_DAILY_BUDGET" : "SET_ADSET_BUDGET",
      actionLabel: up ? "Raise budget" : "Lower budget",
      doneLabel: up ? "Budget raised" : "Budget lowered",
      actionPayload: u.level === "CAMPAIGN" ? { campaignId: u.campaign.id, dailyBudget: to } : { campaignId: u.campaign.id, adSetId: u.id, dailyBudget: to },
    });
  }
  return drafts;
}

const CLIENT_SELECT = { id: true, name: true, askFirst: true, autopilot: true, targetResult: true, targetCpa: true, targetRoas: true, monthlyBudget: true } as const;
const hasTarget: Prisma.ClientWhereInput = { OR: [{ targetCpa: { gt: 0 } }, { targetRoas: { gt: 0 } }] };

/** Refresh the workspace's target suggestions (every client with a target, in one batch so the others expire). */
export async function refreshTargets(workspaceId: string, now = new Date()) {
  const [ws, clients] = await Promise.all([
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { autopilotMaxPct: true } }),
    prisma.client.findMany({ where: { workspaceId, ...hasTarget }, select: CLIENT_SELECT }),
  ]);
  const drafts: TargetDraft[] = [];
  for (const c of clients) {
    try {
      drafts.push(...(await clientDrafts(workspaceId, c, ws?.autopilotMaxPct ?? 20, now)));
    } catch (err) {
      console.error(`[autopilot] targets for ${c.id}:`, err instanceof Error ? err.message : err);
    }
  }
  await suggestionsService.syncTargets(workspaceId, drafts);
  return drafts.length;
}

/* ── Autopilot ───────────────────────────────────────────────────────────── */

type Done = { clientId: string; key: string; line: string };

/** Apply one client's open target and smart hours suggestions, and scale its conclusive test winners. */
async function pilotClient(workspaceId: string, client: ClientRow, now: Date): Promise<Done[]> {
  const done: Done[] = [];
  const open = await prisma.suggestion.findMany({
    where: {
      workspaceId,
      clientId: client.id,
      status: "OPEN",
      actionType: { not: null },
      OR: [{ dedupeKey: { startsWith: "target:" } }, { dedupeKey: { startsWith: "hours:auto:" } }],
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, { OR: [{ suppressUntil: null }, { suppressUntil: { lte: now } }] }],
    },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
  });
  const month = now.toISOString().slice(0, 7);
  const held = open.some((s) => s.dedupeKey.endsWith(":up"))
    ? await prisma.changeLog.findFirst({ where: { clientId: client.id, actorType: "RULE", action: "campaign.budget", undoneAt: null, after: { path: ["episode"], equals: `${client.id}:${month}` } }, select: { id: true } })
    : null;

  for (const s of open) {
    const p = (s.actionPayload ?? {}) as { campaignId?: string; adSetId?: string };
    if (!p.campaignId) continue;
    const c = await prisma.campaign.findFirst({ where: { id: p.campaignId, workspaceId }, include: { adAccount: true, hoursWindow: { select: { pausedAt: true } } } });
    if (!c || !(c.status === "ACTIVE" || (c.status === "PAUSED" && c.hoursWindow?.pausedAt))) continue;
    if (s.actionType === "SET_STATUS" || s.actionType === "SET_ADSET_STATUS") {
      // Pausing a campaign smart hours has switched off for the night: wait until it's back on.
      if (c.status !== "ACTIVE") continue;
    }
    // Only act on numbers synced today.
    const a = c.adAccount;
    if (!a.lastSyncedAt || now.getTime() - a.lastSyncedAt.getTime() > STALE_MS || localDay(a.timezone, a.lastSyncedAt) !== localDay(a.timezone, now)) continue;
    const budget = s.actionType === "SET_DAILY_BUDGET" || s.actionType === "SET_ADSET_BUDGET";
    if (budget) {
      if (s.dedupeKey.endsWith(":up") && held) continue;
      // One automatic budget move per campaign / ad set a day, across all automation.
      const action = s.actionType === "SET_ADSET_BUDGET" ? "adset.budget" : "campaign.budget";
      const recent = await prisma.changeLog.findFirst({
        where: { campaignId: c.id, action, actorType: { in: ["AI", "RULE"] }, actorUserId: null, undoneAt: null, createdAt: { gte: new Date(now.getTime() - 20 * HOUR) }, ...(p.adSetId ? { after: { path: ["adSetId"], equals: p.adSetId } } : {}) },
        select: { id: true },
      });
      if (recent) continue;
    }
    try {
      await suggestionsService.apply(workspaceId, s.id, null, { day: now.toISOString().slice(0, 10), autopilot: true });
      done.push({ clientId: client.id, key: `autopilot:${s.id}`, line: `${escapeHtml(s.title)}${s.reason ? `: ${escapeHtml(s.reason)}` : ""}` });
    } catch (err) {
      console.error(`[autopilot] ${s.id}:`, err instanceof Error ? err.message : err);
    }
  }

  // Winners of finished, conclusive A/B tests that nobody has scaled yet.
  try {
    const tests = (await listExperiments(workspaceId, client.id, now)).filter((e) => e.status === "ended" && e.conclusive && !e.scale && e.versions.some((v) => v.leading));
    for (const e of tests) {
      try {
        const s = await scaleSuggestion(workspaceId, e.id, undefined);
        if (s.status !== "OPEN") continue;
        await suggestionsService.apply(workspaceId, s.id, null, { day: now.toISOString().slice(0, 10), autopilot: true });
        done.push({ clientId: client.id, key: `autopilot:${s.id}`, line: escapeHtml(s.title) });
      } catch (err) {
        // Undone recently (Advertix won't re-suggest it), or the test's campaigns aren't synced: leave it.
        console.warn(`[autopilot] test ${e.id}:`, err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    console.error(`[autopilot] tests for ${client.id}:`, err instanceof Error ? err.message : err);
  }
  return done;
}

/** One workspace: refresh target suggestions, then fly the Autopilot clients. */
export async function runAutopilot(workspaceId: string, now = new Date()) {
  await refreshTargets(workspaceId, now);
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true, automationPaused: true, ...BILLING_SELECT } });
  if (!ws || ws.automationPaused || !hasFeature(ws, "automation", now)) return [];
  const clients = await prisma.client.findMany({ where: { workspaceId, autopilot: true, askFirst: false }, select: CLIENT_SELECT });
  const done: Done[] = [];
  for (const c of clients) {
    try {
      done.push(...(await pilotClient(workspaceId, c, now)));
    } catch (err) {
      console.error(`[autopilot] client ${c.id}:`, err instanceof Error ? err.message : err);
    }
  }
  for (const d of done) {
    await notifyMembers(
      workspaceId,
      (m) => m.role === "OWNER" || m.role === "MEDIA_BUYER",
      "SAFETY",
      { key: d.key, clientId: d.clientId, line: d.line },
      "Autopilot changed a campaign",
      `Autopilot in ${escapeHtml(ws.name)} acted on its own. You can undo it for 7 days in Activity:`,
      { label: "Review in Activity", path: "/activity" }
    ).catch((err) => console.error("[autopilot] email:", err instanceof Error ? err.message : err));
  }
  return done;
}

let running = false;

/** One pass over the workspaces with a client target (the "autopilot" job, or the timer). */
export async function autopilotTick() {
  if (running) return;
  running = true;
  try {
    const workspaces = await prisma.workspace.findMany({ where: { id: { notIn: await lockedWorkspaceIds() }, clients: { some: hasTarget } }, select: { id: true } });
    for (const w of workspaces) {
      try {
        await runAutopilot(w.id);
      } catch (err) {
        console.error("[autopilot] workspace", w.id, err instanceof Error ? err.message : err);
      }
    }
  } finally {
    running = false;
  }
}

let handle: NodeJS.Timeout | null = null;
/** Hourly (fallback timer). Disable with AUTOPILOT_ENABLED=false. */
export function startAutopilotScheduler() {
  if ((process.env.AUTOPILOT_ENABLED ?? "true").toLowerCase() === "false" || handle) return;
  setTimeout(() => {
    void autopilotTick();
    handle = setInterval(() => void autopilotTick(), HOUR);
  }, 300_000);
  console.log("[autopilot] scheduled hourly");
}

/* ── Settings ────────────────────────────────────────────────────────────── */

export type PilotMode = "OFF" | "SMALL" | "AUTOPILOT";
const modeOf = (c: { autopilot: boolean; autoApply: boolean }): PilotMode => (c.autopilot ? "AUTOPILOT" : c.autoApply ? "SMALL" : "OFF");
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** Autopilot settings for the Automation page: each client's target, mode and open target suggestions. */
export async function autopilotSettings(access: Access) {
  const [ws, clients, open, recent, windows, smart] = await Promise.all([
    prisma.workspace.findUniqueOrThrow({ where: { id: access.workspaceId }, select: { autopilotMaxPct: true, autoApplyMaxPct: true, automationPaused: true } }),
    prisma.client.findMany({
      where: { workspaceId: access.workspaceId, ...(access.clientIds ? { id: { in: access.clientIds } } : {}) },
      select: { ...CLIENT_SELECT, autoApply: true, currency: true, adAccounts: { where: { platform: { in: AUTOMATION_PLATFORMS }, archivedAt: null }, select: { currency: true } } },
      orderBy: { name: "asc" },
    }),
    prisma.suggestion.findMany({ where: { workspaceId: access.workspaceId, status: "OPEN", dedupeKey: { startsWith: "target:" } }, select: { id: true, clientId: true, title: true, impact: true }, orderBy: [{ priority: "asc" }, { createdAt: "desc" }] }),
    prisma.changeLog.findMany({ where: { workspaceId: access.workspaceId, actorType: "AI", actorUserId: null, summary: { contains: "Autopilot)" }, createdAt: { gte: new Date(Date.now() - 7 * DAY) } }, select: { clientId: true } }),
    prisma.hoursWindow.findMany({ where: { workspaceId: access.workspaceId, retire: false }, select: { from: true, to: true, pausedAt: true, campaign: { select: { id: true, name: true, adAccount: { select: { clientId: true } } } } } }),
    // Running Meta and TikTok campaigns with Smart hours on (or switched off for their costly hours right now).
    prisma.campaign.findMany({
      where: { workspaceId: access.workspaceId, platform: { in: AUTOMATION_PLATFORMS }, smartHours: true, OR: [{ status: "ACTIVE" }, { status: "PAUSED", hoursWindow: { pausedAt: { not: null } } }], adAccount: { isActive: true, archivedAt: null } },
      select: { adAccount: { select: { clientId: true } } },
    }),
  ]);
  return {
    maxPct: ws.autopilotMaxPct,
    autoApplyMaxPct: ws.autoApplyMaxPct,
    automationPaused: ws.automationPaused,
    /** What a campaign needs before Autopilot picks its costly hours. */
    hoursNeeds: { days: MIN_DAYS, conversions: MIN_CONVERSIONS_AUTO },
    clients: clients.map((c) => ({
      id: c.id,
      name: c.name,
      currency: c.currency ?? c.adAccounts.find((a) => a.currency)?.currency ?? null,
      /** Has a Meta or TikTok ad account (what Autopilot acts on). */
      hasAccounts: c.adAccounts.length > 0,
      askFirst: c.askFirst,
      mode: modeOf(c),
      targetResult: c.targetResult,
      targetCpa: c.targetCpa === null ? null : Number(c.targetCpa),
      targetRoas: c.targetRoas === null ? null : Number(c.targetRoas),
      monthlyBudget: c.monthlyBudget === null ? null : Number(c.monthlyBudget),
      open: open.filter((s) => s.clientId === c.id).slice(0, 5).map(({ id, title, impact }) => ({ id, title, impact })),
      openCount: open.filter((s) => s.clientId === c.id).length,
      actions7d: recent.filter((r) => r.clientId === c.id).length,
      /** Smart hours on Autopilot: campaigns switched off in their costly hours each day. */
      smartHoursOn: smart.filter((s) => s.adAccount.clientId === c.id).length,
      hours: windows.filter((w) => w.campaign.adAccount.clientId === c.id).map((w) => ({ campaignId: w.campaign.id, campaignName: w.campaign.name, from: w.from, to: w.to, off: !!w.pausedAt })),
    })),
  };
}

/** A client's target (members who can edit). Refreshes the workspace's target suggestions after. */
export async function saveTarget(access: Access, clientId: string, body: Record<string, unknown>) {
  if (access.clientIds && !access.clientIds.includes(clientId)) throw bad("You don't have access to that client.", 403);
  const client = await prisma.client.findFirst({ where: { id: clientId, workspaceId: access.workspaceId }, select: { id: true } });
  if (!client) throw bad("Client not found.", 404);
  const amount = (v: unknown, what: string, max: number) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > max) throw bad(`${what} must be a positive number.`);
    return round2(n);
  };
  const targetCpa = amount(body.targetCpa, "The target cost per result", 1e9);
  const targetRoas = amount(body.targetRoas, "The target ROAS", 1000);
  const result = typeof body.targetResult === "string" && body.targetResult ? body.targetResult : null;
  if (targetCpa !== null && !(TARGET_RESULTS as readonly string[]).includes(result ?? "")) throw bad("Pick what a result is for this client (purchase, lead, …).");
  await prisma.client.update({
    where: { id: clientId },
    data: { targetResult: targetCpa !== null ? result : null, targetCpa: targetCpa === null ? null : new Prisma.Decimal(targetCpa.toFixed(2)), targetRoas: targetRoas === null ? null : new Prisma.Decimal(targetRoas.toFixed(2)) },
  });
  await refreshTargets(access.workspaceId);
}

/** Modes per client and the Autopilot limit (owners). */
export async function savePilot(access: Access, body: Record<string, unknown>) {
  const data: { autopilotMaxPct?: number } = {};
  if (body.maxPct !== undefined) {
    const n = Math.round(Number(body.maxPct));
    if (!Number.isFinite(n) || n < 5 || n > 50) throw bad("The Autopilot limit must be between 5% and 50%.");
    data.autopilotMaxPct = n;
  }
  const rows = Array.isArray(body.clients) ? (body.clients as { id?: unknown; mode?: unknown }[]) : [];
  await prisma.$transaction(async (tx) => {
    if (Object.keys(data).length) await tx.workspace.update({ where: { id: access.workspaceId }, data });
    for (const r of rows) {
      if (typeof r.id !== "string" || (r.mode !== "OFF" && r.mode !== "SMALL" && r.mode !== "AUTOPILOT")) continue;
      await tx.client.updateMany({ where: { id: r.id, workspaceId: access.workspaceId }, data: { autoApply: r.mode !== "OFF", autopilot: r.mode === "AUTOPILOT" } });
    }
  });
  if (data.autopilotMaxPct !== undefined) await refreshTargets(access.workspaceId);
  // Smart hours on Autopilot follows the client's mode.
  if (rows.length) await refreshWindows(access.workspaceId).catch((err) => console.error("[autopilot] windows:", err instanceof Error ? err.message : err));
  return autopilotSettings(access);
}
