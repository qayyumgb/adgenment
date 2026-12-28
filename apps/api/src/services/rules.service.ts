import { Prisma, type Ad, type AdSet, type AutomationRule, type RuleLevel } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { BILLING_SELECT, hasFeature, lockedWorkspaceIds } from "../lib/plans";
import { escapeHtml } from "../lib/email";
import { money } from "../lib/format";
import type { Access } from "../lib/access";
import { changeLog } from "./change-log.service";
import {
  ActionError,
  AUTOMATION_PLATFORMS,
  adSetBudgetBlocker,
  automationBudgetFloor,
  budgetBlocker,
  childStatusBlocker,
  ownStatus,
  platformName,
  setAdSetDailyBudget,
  setAdSetStatus,
  setAdStatus,
  setDailyBudget,
  setStatus,
  statusBlocker,
  type CampaignWithAccount,
} from "./campaign-actions.service";
import { engagementFor } from "./sync.service";
import { notifyMembers } from "./notifications.service";

/**
 * Automation rules (the Automation page; Meta and TikTok). Someone writes "when
 * these conditions hold over the last N completed days, do this" for
 * campaigns, ad sets (TikTok: ad groups) or ads, and Advertix checks it every hour.
 *
 * - **Data:** completed days only (in each ad account's time zone), and only
 *   for accounts synced since their day began, so a rule never judges a half
 *   day or yesterday's numbers before they arrived. A target with no
 *   impressions in the window has nothing to judge and is left alone.
 * - **Actions:** pause, raise or lower the daily budget by a % (raises up to a
 *   limit the rule must set, cuts down to the account minimum or the rule's
 *   floor), or just tell the team. Each change is a RULE entry in the change
 *   log with 7-day Undo, and is emailed like the safety rules.
 * - **Guardrails:** a rule leaves a target alone for its cooldown after acting
 *   (or being blocked) on it; an Undo of its change keeps it off that target
 *   until the rule is edited; one automatic budget move per target a day
 *   across all automation, no raise while the monthly-cap safety rule is
 *   holding the client down; "Ask first" clients get a notification instead
 *   of a change; "Pause all automation", a locked workspace or a plan without
 *   automation stops every rule.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;

export const RULE_METRICS = ["spend", "results", "cost_per_result", "roas", "ctr", "cpc", "cpm", "frequency"] as const;
export type RuleMetric = (typeof RULE_METRICS)[number];
export type RuleCondition = { metric: RuleMetric; op: "gt" | "lt"; value: number };
export const RULE_ACTIONS = ["PAUSE", "BUDGET_UP", "BUDGET_DOWN", "NOTIFY"] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];
export const WINDOW_DAYS = [1, 3, 7, 14] as const;
export const COOLDOWN_HOURS = [6, 12, 24, 48, 72, 168] as const;
const LEVELS: RuleLevel[] = ["CAMPAIGN", "AD_SET", "AD"];
/** History shown in the preview. */
const PREVIEW_DAYS = 30;
/** Accounts synced longer ago than this are too stale to act on. */
const STALE_MS = 12 * HOUR;

const METRIC_WORD: Record<RuleMetric, string> = {
  spend: "spend",
  results: "results",
  cost_per_result: "cost per result",
  roas: "ROAS",
  ctr: "CTR",
  cpc: "cost per click",
  cpm: "CPM",
  frequency: "frequency",
};
const LEVEL_WORD: Record<RuleLevel, string> = { CAMPAIGN: "campaign", AD_SET: "ad set", AD: "ad" };

const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });

/* ── Input ───────────────────────────────────────────────────────────────── */

export type RuleInput = {
  name: string;
  clientId: string | null;
  level: RuleLevel;
  campaignIds: string[];
  conditions: RuleCondition[];
  windowDays: number;
  action: RuleAction;
  actionPct: number | null;
  budgetLimit: number | null;
  cooldownHours: number;
  enabled: boolean;
};

/** A rule from a request body, checked against the workspace and the member's access. Throws 400 / 403 in plain words. */
export async function parseRule(body: Record<string, unknown>, access: Access): Promise<RuleInput> {
  const name = String(body.name ?? "").trim().slice(0, 80);
  if (!name) throw bad("Give the rule a name.");

  const level = String(body.level ?? "") as RuleLevel;
  if (!LEVELS.includes(level)) throw bad("Pick what the rule looks at: campaigns, ad sets or ads.");

  const rawConditions = Array.isArray(body.conditions) ? body.conditions : [];
  if (rawConditions.length < 1 || rawConditions.length > 5) throw bad("A rule needs 1 to 5 conditions.");
  const conditions = rawConditions.map((c) => {
    const x = (c ?? {}) as Record<string, unknown>;
    const metric = String(x.metric) as RuleMetric;
    const op = x.op === "lt" ? "lt" : x.op === "gt" ? "gt" : null;
    const value = Number(x.value);
    if (!RULE_METRICS.includes(metric) || !op) throw bad("Each condition needs a metric and “more than” or “less than”.");
    if (!Number.isFinite(value) || value < 0) throw bad(`Set a number of 0 or more for ${METRIC_WORD[metric]}.`);
    if (metric === "ctr" && value > 100) throw bad("CTR is a percentage, between 0 and 100.");
    return { metric, op, value } as RuleCondition;
  });

  const windowDays = Number(body.windowDays);
  if (!(WINDOW_DAYS as readonly number[]).includes(windowDays)) throw bad("Look at the last 1, 3, 7 or 14 days.");

  const action = String(body.action ?? "") as RuleAction;
  if (!RULE_ACTIONS.includes(action)) throw bad("Pick what the rule does.");
  const budget = action === "BUDGET_UP" || action === "BUDGET_DOWN";
  if (budget && level === "AD") throw bad("Ads have no budget of their own. Use the rule on ad sets or campaigns to change budgets.");
  let actionPct: number | null = null;
  let budgetLimit: number | null = null;
  if (budget) {
    actionPct = Math.round(Number(body.actionPct));
    if (!Number.isFinite(actionPct) || actionPct < 1 || actionPct > 50) throw bad("Change the budget by 1% to 50% at a time.");
    const limit = body.budgetLimit === null || body.budgetLimit === undefined || body.budgetLimit === "" ? null : Number(body.budgetLimit);
    if (limit !== null && !(Number.isFinite(limit) && limit > 0)) throw bad("The budget limit must be a positive amount.");
    if (action === "BUDGET_UP" && limit === null) throw bad("Set the highest daily budget the rule may raise to, so it can't keep raising.");
    budgetLimit = limit;
  }

  const cooldownHours = Number(body.cooldownHours ?? 24);
  if (!(COOLDOWN_HOURS as readonly number[]).includes(cooldownHours)) throw bad("Pick how long the rule waits before acting on the same thing again.");
  if (budget && cooldownHours < 24) throw bad("A budget rule waits at least 24 hours between changes, so the platform has time to deliver on the new budget.");

  // Scope: a client this member can reach (limited members must pick one), and its Meta and TikTok campaigns.
  const clientId = typeof body.clientId === "string" && body.clientId ? body.clientId : null;
  if (clientId) {
    const client = await prisma.client.findFirst({ where: { id: clientId, workspaceId: access.workspaceId }, select: { id: true } });
    if (!client) throw bad("That client isn't in this workspace.");
    if (access.clientIds && !access.clientIds.includes(clientId)) throw bad("You don't have access to that client.", 403);
  } else if (access.clientIds) {
    throw bad("Pick one of your clients for this rule.");
  }
  const rawIds = Array.isArray(body.campaignIds) ? body.campaignIds.filter((x): x is string => typeof x === "string") : [];
  const ids = [...new Set(rawIds)].slice(0, 200);
  if (ids.length) {
    const found = await prisma.campaign.findMany({
      where: { id: { in: ids }, workspaceId: access.workspaceId, platform: { in: AUTOMATION_PLATFORMS }, ...(clientId ? { adAccount: { clientId } } : access.clientIds ? { adAccount: { clientId: { in: access.clientIds } } } : {}) },
      select: { id: true },
    });
    if (found.length !== ids.length) throw bad("Some of the campaigns picked aren't Meta or TikTok campaigns in this rule's client. Pick them again.");
  }

  const enabled = body.enabled === true;
  // A media buyer's big raises wait for an owner by hand (Approvals); a rule raising past that limit needs an owner to switch it on.
  if (enabled && action === "BUDGET_UP" && access.role !== "OWNER") {
    const ws = await prisma.workspace.findUnique({ where: { id: access.workspaceId }, select: { approvalBudgetPct: true } });
    const limit = ws?.approvalBudgetPct ?? 20;
    if ((actionPct ?? 0) > limit) throw bad(`Only an owner can turn on a rule that raises budgets by more than ${limit}% at a time (your approval limit). Lower the % or ask an owner.`, 403);
  }

  return { name, clientId, level, campaignIds: ids, conditions, windowDays, action, actionPct, budgetLimit, cooldownHours, enabled };
}

const toData = (r: RuleInput) => ({
  name: r.name,
  clientId: r.clientId,
  level: r.level,
  campaignIds: r.campaignIds,
  conditions: r.conditions as unknown as Prisma.InputJsonValue,
  windowDays: r.windowDays,
  action: r.action,
  actionPct: r.actionPct,
  budgetLimit: r.budgetLimit === null ? null : new Prisma.Decimal(r.budgetLimit.toFixed(2)),
  cooldownHours: r.cooldownHours,
  enabled: r.enabled,
  editedAt: new Date(),
});

const fromRow = (r: AutomationRule): RuleInput => ({
  name: r.name,
  clientId: r.clientId,
  level: r.level,
  campaignIds: r.campaignIds,
  conditions: (Array.isArray(r.conditions) ? r.conditions : []) as unknown as RuleCondition[],
  windowDays: r.windowDays,
  action: r.action as RuleAction,
  actionPct: r.actionPct,
  budgetLimit: r.budgetLimit === null ? null : Number(r.budgetLimit),
  cooldownHours: r.cooldownHours,
  enabled: r.enabled,
});

/* ── Targets and their numbers ───────────────────────────────────────────── */

type Totals = { spend: number; impressions: number; clicks: number; conversions: number; engagements: number; revenue: number };
const zero = (): Totals => ({ spend: 0, impressions: 0, clicks: 0, conversions: 0, engagements: 0, revenue: 0 });
type Campaign = CampaignWithAccount & { adSets: AdSet[]; ads: Ad[] };

type Target = {
  level: RuleLevel;
  id: string;
  name: string;
  campaign: Campaign;
  adSet?: AdSet;
  ad?: Ad;
  /** Results are engagements (Page likes, post engagement, profile visits), else conversions. */
  engagement: boolean;
  frequency: number;
  /** Daily numbers by local date (YYYY-MM-DD). */
  days: Map<string, Totals>;
};

/** "YYYY-MM-DD" in a time zone. */
export function localDay(tz: string | null | undefined, at: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** Active Meta and TikTok targets in the rule's scope, with their daily numbers since `sinceDays` ago. */
async function loadTargets(workspaceId: string, r: RuleInput, sinceDays: number, now: Date): Promise<Target[]> {
  const campaigns = (await prisma.campaign.findMany({
    where: {
      workspaceId,
      platform: { in: AUTOMATION_PLATFORMS },
      // Running, or switched off for its costly hours by smart hours (it's back on after).
      OR: [{ status: "ACTIVE" }, { status: "PAUSED", hoursWindow: { pausedAt: { not: null } } }],
      externalId: { not: null },
      adAccount: { isActive: true, archivedAt: null, ...(r.clientId ? { clientId: r.clientId } : {}) },
      ...(r.campaignIds.length ? { id: { in: r.campaignIds } } : {}),
    },
    include: { adAccount: true, adSets: true, ads: r.level === "AD" },
  })) as unknown as Campaign[];
  if (!campaigns.length) return [];
  const since = new Date(now.getTime() - (sinceDays + 2) * DAY);
  const goalOf = (s: AdSet | undefined) => Boolean(s && engagementFor(s.optimizationGoal));

  const targets: Target[] = [];
  for (const c of campaigns) {
    const sets = c.adSets.filter((s) => s.status !== "ENDED");
    if (r.level === "CAMPAIGN") {
      targets.push({ level: "CAMPAIGN", id: c.id, name: c.name, campaign: c, engagement: sets.some((s) => goalOf(s)), frequency: Math.max(0, ...sets.map((s) => s.frequency30d)), days: new Map() });
    } else if (r.level === "AD_SET") {
      for (const s of sets) if (ownStatus(s) === "ACTIVE") targets.push({ level: "AD_SET", id: s.id, name: s.name, campaign: c, adSet: s, engagement: goalOf(s), frequency: s.frequency30d, days: new Map() });
    } else {
      for (const a of c.ads ?? []) {
        const s = c.adSets.find((x) => x.id === a.adSetId);
        if (ownStatus(a) === "ACTIVE" && s && ownStatus(s) === "ACTIVE") targets.push({ level: "AD", id: a.id, name: a.name, campaign: c, adSet: s, ad: a, engagement: goalOf(s), frequency: a.frequency30d, days: new Map() });
      }
    }
  }
  if (!targets.length) return [];

  const add = (t: Target | undefined, day: string, row: { spend: Prisma.Decimal; impressions: number; clicks: number; conversions: number; engagements: number; revenue: Prisma.Decimal }) => {
    if (!t) return;
    const d = t.days.get(day) ?? zero();
    d.spend += Number(row.spend);
    d.impressions += row.impressions;
    d.clicks += row.clicks;
    d.conversions += row.conversions;
    d.engagements += row.engagements;
    d.revenue += Number(row.revenue);
    t.days.set(day, d);
  };
  const byId = new Map(targets.map((t) => [t.id, t]));
  const fields = { date: true, spend: true, impressions: true, clicks: true, conversions: true, engagements: true, revenue: true } as const;
  if (r.level === "CAMPAIGN") {
    const rows = await prisma.campaignMetrics.findMany({ where: { campaignId: { in: [...byId.keys()] }, date: { gte: since } }, select: { ...fields, campaignId: true } });
    for (const row of rows) add(byId.get(row.campaignId), row.date.toISOString().slice(0, 10), row);
  } else {
    const rows = await prisma.adMetrics.findMany({
      where: { date: { gte: since }, ad: { campaignId: { in: campaigns.map((c) => c.id) } } },
      select: { ...fields, adId: true, ad: { select: { adSetId: true } } },
    });
    for (const row of rows) add(byId.get(r.level === "AD" ? row.adId : row.ad.adSetId), row.date.toISOString().slice(0, 10), row);
  }
  return targets;
}

/** Sum of the days from `from` to `to` (inclusive). */
function windowTotals(t: Target, from: string, to: string): Totals {
  const sum = zero();
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const x = t.days.get(d);
    if (!x) continue;
    sum.spend += x.spend;
    sum.impressions += x.impressions;
    sum.clicks += x.clicks;
    sum.conversions += x.conversions;
    sum.engagements += x.engagements;
    sum.revenue += x.revenue;
  }
  return sum;
}

export type MetricValues = Record<RuleMetric, number | null>;
export function metricValues(x: Totals, engagement: boolean, frequency: number): MetricValues {
  const results = engagement ? x.engagements : x.conversions;
  return {
    spend: x.spend,
    results,
    cost_per_result: results > 0 ? x.spend / results : null,
    roas: x.spend > 0 ? x.revenue / x.spend : null,
    ctr: x.impressions > 0 ? (x.clicks / x.impressions) * 100 : null,
    cpc: x.clicks > 0 ? x.spend / x.clicks : null,
    cpm: x.impressions > 0 ? (x.spend / x.impressions) * 1000 : null,
    frequency: frequency > 0 ? frequency : null,
  };
}

/** All conditions hold. A metric with no value (no results to divide by, …) never matches. */
export function conditionsHold(conditions: RuleCondition[], v: MetricValues): boolean {
  return conditions.every((c) => {
    const x = v[c.metric];
    if (x === null) return false;
    return c.op === "gt" ? x > c.value : x < c.value;
  });
}

/** The target's numbers for the window ending the day before `today` (null: nothing delivered, nothing to judge). */
function evaluate(t: Target, r: RuleInput, today: string): MetricValues | null {
  const totals = windowTotals(t, addDays(today, -r.windowDays), addDays(today, -1));
  if (totals.impressions <= 0) return null;
  const v = metricValues(totals, t.engagement, t.frequency);
  return conditionsHold(r.conditions, v) ? v : null;
}

/** The daily budget the rule would act on, and what it would set (null: nothing to change). */
function budgetMove(t: Target, r: RuleInput): { from: number; to: number } | null {
  const from = Number(t.level === "AD_SET" ? t.adSet?.dailyBudget : t.campaign.budget);
  if (!(from > 0) || !r.actionPct) return null;
  const min = automationBudgetFloor(t.campaign, t.level === "AD_SET");
  let to = Math.round(from * (1 + ((r.action === "BUDGET_UP" ? 1 : -1) * r.actionPct) / 100) * 100) / 100;
  if (r.action === "BUDGET_UP") to = Math.min(to, r.budgetLimit ?? to);
  else to = Math.max(to, r.budgetLimit ?? 0, min);
  return Math.abs(to - from) < 0.01 || (r.action === "BUDGET_UP" && to < from) || (r.action === "BUDGET_DOWN" && to > from) ? null : { from, to };
}

function blockerOf(t: Target, r: RuleInput): string | null {
  if (r.action === "NOTIFY") return null;
  if (r.action === "PAUSE") return t.level === "CAMPAIGN" ? statusBlocker(t.campaign) : childStatusBlocker(t.campaign, t.level === "AD" ? t.ad! : t.adSet!);
  return t.level === "AD_SET" ? adSetBudgetBlocker(t.campaign, t.adSet!) : budgetBlocker(t.campaign);
}

const valuesLine = (v: MetricValues, r: RuleInput, currency: string | null) =>
  r.conditions
    .map((c) => {
      const x = v[c.metric];
      if (x === null) return null;
      const n = c.metric === "spend" || c.metric === "cost_per_result" || c.metric === "cpc" || c.metric === "cpm" ? money(x, currency) : c.metric === "ctr" ? `${x.toFixed(2)}%` : c.metric === "roas" ? `${x.toFixed(2)}x` : c.metric === "frequency" ? x.toFixed(1) : Math.round(x).toLocaleString("en-US");
      return `${METRIC_WORD[c.metric]} ${n}`;
    })
    .filter(Boolean)
    .join(", ");
const windowWord = (days: number) => (days === 1 ? "yesterday" : `the last ${days} days`);

/* ── Preview ─────────────────────────────────────────────────────────────── */

/**
 * What a rule (saved or not) would do: the targets it matches now, with the
 * change it would make or why it can't, and how often it would have acted in
 * the last 30 days on today's active targets (cooldown included). Read-only.
 */
export async function previewRule(workspaceId: string, r: RuleInput, now = new Date()) {
  const targets = await loadTargets(workspaceId, r, PREVIEW_DAYS + r.windowDays, now);
  const askFirst = await askFirstClients(workspaceId);
  const matches = [];
  let firings = 0;
  const hit = new Set<string>();
  for (const t of targets) {
    const today = localDay(t.campaign.adAccount.timezone, now);
    const v = evaluate(t, r, today);
    if (v) {
      const move = r.action === "BUDGET_UP" || r.action === "BUDGET_DOWN" ? budgetMove(t, r) : null;
      const blocker = blockerOf(t, r);
      const currency = t.campaign.adAccount.currency;
      matches.push({
        level: t.level,
        id: t.id,
        name: t.name,
        campaignId: t.campaign.id,
        campaignName: t.campaign.name,
        values: v,
        valuesText: valuesLine(v, r, currency),
        would: askFirst.has(t.campaign.adAccount.clientId ?? "") && r.action !== "NOTIFY"
          ? "Notify only: this client is “Ask first”"
          : blocker
            ? `Can't: ${blocker}`
            : r.action === "PAUSE"
              ? `Pause this ${LEVEL_WORD[t.level]}`
              : r.action === "NOTIFY"
                ? "Email the team"
                : move
                  ? `Daily budget ${money(move.from, currency)} → ${money(move.to, currency)}`
                  : r.action === "BUDGET_UP"
                    ? "Nothing: already at the rule's limit"
                    : "Nothing: already at the floor",
      });
    }
    const n = historyOf(t, r, today);
    firings += n;
    if (n) hit.add(t.id);
  }
  return { targets: targets.length, matches: matches.slice(0, 50), matchCount: matches.length, history: { days: PREVIEW_DAYS, firings, targets: hit.size } };
}

/** Days in the last 30 the rule would have acted on this target, waiting out its cooldown after each. */
function historyOf(t: Target, r: RuleInput, today: string): number {
  const cooldownDays = Math.max(1, Math.round(r.cooldownHours / 24));
  let n = 0;
  let lastDay: string | null = null;
  for (let k = PREVIEW_DAYS; k >= 1; k--) {
    const day = addDays(today, -k);
    if (lastDay && Date.parse(day) - Date.parse(lastDay) < cooldownDays * DAY) continue;
    if (evaluate(t, r, day)) {
      n++;
      lastDay = day;
    }
  }
  return n;
}

/** For tests only. */
export const _test = { evaluate, budgetMove, blockerOf, historyOf };

async function askFirstClients(workspaceId: string) {
  return new Set((await prisma.client.findMany({ where: { workspaceId, askFirst: true }, select: { id: true } })).map((c) => c.id));
}

/* ── Running ─────────────────────────────────────────────────────────────── */

type Done = { clientId: string | null; key: string; line: string; changed: boolean };

/** One check of one rule: act on what matches now. Returns the lines to email. */
async function runRule(rule: AutomationRule, now: Date, askFirst: Set<string>): Promise<Done[]> {
  const r = fromRow(rule);
  const targets = await loadTargets(rule.workspaceId, r, r.windowDays, now);
  const [recent, undone] = await Promise.all([
    prisma.automationRuleFiring.findMany({ where: { ruleId: rule.id, createdAt: { gte: new Date(now.getTime() - rule.cooldownHours * HOUR) } }, select: { targetId: true } }),
    prisma.changeLog.findMany({ where: { workspaceId: rule.workspaceId, actorType: "RULE", undoneAt: { gt: rule.editedAt }, after: { path: ["ruleId"], equals: rule.id } }, select: { after: true } }),
  ]);
  const waiting = new Set(recent.map((f) => f.targetId));
  const handsOff = new Set(undone.map((e) => String(((e.after ?? {}) as Record<string, unknown>).targetId ?? "")));
  const done: Done[] = [];
  let fired = false;

  for (const t of targets) {
    if (waiting.has(t.id) || handsOff.has(t.id)) continue;
    // Switched off for its costly hours by smart hours: a campaign pause waits until it is back on.
    if (r.action === "PAUSE" && t.level === "CAMPAIGN" && t.campaign.status !== "ACTIVE") continue;
    const account = t.campaign.adAccount;
    // Only judge complete days the sync has already brought in.
    const today = localDay(account.timezone, now);
    if (!account.lastSyncedAt || now.getTime() - account.lastSyncedAt.getTime() > STALE_MS || localDay(account.timezone, account.lastSyncedAt) !== today) continue;
    const v = evaluate(t, r, today);
    if (!v) continue;

    const currency = account.currency;
    const clientId = account.clientId;
    const what = `${LEVEL_WORD[t.level]} <strong>${escapeHtml(t.name)}</strong>${t.level === "CAMPAIGN" ? "" : ` (${escapeHtml(t.campaign.name)})`}`;
    const why = `${valuesLine(v, r, currency)} over ${windowWord(r.windowDays)}`;
    const fire = async (outcome: "DONE" | "NOTIFIED" | "SKIPPED" | "FAILED", detail: string, changeLogId: string | null = null) => {
      fired = true;
      await prisma.automationRuleFiring.create({
        data: { ruleId: rule.id, workspaceId: rule.workspaceId, level: t.level, targetId: t.id, targetName: t.name.slice(0, 200), campaignId: t.campaign.id, outcome, detail: detail.slice(0, 500), values: v as unknown as Prisma.InputJsonValue, changeLogId },
      });
    };

    const notifyOnly = r.action === "NOTIFY" || askFirst.has(clientId ?? "");
    if (notifyOnly) {
      await fire("NOTIFIED", r.action === "NOTIFY" ? `Matched: ${why}` : `Matched, but the client is “Ask first”, so the team was told instead: ${why}`);
      done.push({ clientId, changed: false, key: `rule:${rule.id}:${t.id}:${today}`, line: `Rule “${escapeHtml(rule.name)}” matched ${what}: ${escapeHtml(why)}${r.action === "NOTIFY" ? "" : ". Nothing was changed: the client is “Ask first”."}` });
      continue;
    }
    const blocker = blockerOf(t, r);
    if (blocker) {
      await fire("SKIPPED", blocker);
      continue;
    }

    try {
      const base = { rule: "CUSTOM", ruleId: rule.id, ruleName: rule.name, targetId: t.id, day: today };
      const log = { workspaceId: rule.workspaceId, campaignId: t.campaign.id, campaignName: t.campaign.name, clientId, currency, actorType: "RULE" as const, platformPushed: true, note: `(rule “${rule.name}”)` };
      if (r.action === "PAUSE") {
        let entry;
        if (t.level === "CAMPAIGN") {
          await setStatus(t.campaign, "PAUSED");
          entry = await changeLog.record({ ...log, action: "campaign.status", before: { status: "ACTIVE" }, after: { status: "PAUSED", ...base } });
        } else if (t.level === "AD_SET") {
          await setAdSetStatus(t.campaign, t.adSet!, "PAUSED");
          entry = await changeLog.record({ ...log, action: "adset.status", before: { adSetId: t.id, name: t.name, status: "ACTIVE" }, after: { adSetId: t.id, name: t.name, status: "PAUSED", ...base } });
        } else {
          await setAdStatus(t.campaign, t.ad!, "PAUSED");
          entry = await changeLog.record({ ...log, action: "ad.status", before: { adId: t.id, name: t.name, status: "ACTIVE" }, after: { adId: t.id, name: t.name, status: "PAUSED", ...base } });
        }
        await fire("DONE", `Paused: ${why}`, entry?.id ?? null);
        done.push({ clientId, changed: true, key: `rule:${rule.id}:${t.id}:${today}`, line: `Rule “${escapeHtml(rule.name)}” paused ${what}: ${escapeHtml(why)}` });
        continue;
      }

      // Budget: one automatic move per target a day across all automation; no raise while the cap rule holds the client.
      const move = budgetMove(t, r);
      if (!move) {
        await fire("SKIPPED", r.action === "BUDGET_UP" ? "Already at the rule's highest budget." : "Already at the lowest budget the rule (or the platform) allows.");
        continue;
      }
      const action = t.level === "AD_SET" ? "adset.budget" : "campaign.budget";
      const autoToday = await prisma.changeLog.findFirst({
        where: { campaignId: t.campaign.id, action, actorType: { in: ["AI", "RULE"] }, actorUserId: null, undoneAt: null, createdAt: { gte: new Date(now.getTime() - 20 * HOUR) }, ...(t.level === "AD_SET" ? { after: { path: ["adSetId"], equals: t.id } } : {}) },
        select: { id: true },
      });
      if (autoToday) {
        await fire("SKIPPED", "Another automation already changed this budget in the last day.");
        continue;
      }
      if (move.to > move.from && clientId) {
        const held = await prisma.changeLog.findFirst({ where: { clientId, actorType: "RULE", action: "campaign.budget", undoneAt: null, after: { path: ["episode"], equals: `${clientId}:${now.toISOString().slice(0, 7)}` } }, select: { id: true } });
        if (held) {
          await fire("SKIPPED", "The monthly cap safety rule is holding this client's budgets down this month.");
          continue;
        }
      }
      let entry;
      if (t.level === "AD_SET") {
        await setAdSetDailyBudget(t.campaign, t.adSet!, move.to);
        entry = await changeLog.record({ ...log, action, before: { adSetId: t.id, name: t.name, dailyBudget: move.from }, after: { adSetId: t.id, name: t.name, dailyBudget: move.to, ...base } });
      } else {
        await setDailyBudget(t.campaign, move.to);
        entry = await changeLog.record({ ...log, action, before: { budget: move.from }, after: { budget: move.to, ...base } });
      }
      const change = `daily budget ${money(move.from, currency)} → ${money(move.to, currency)}`;
      await fire("DONE", `${r.action === "BUDGET_UP" ? "Raised" : "Lowered"} the ${change}: ${why}`, entry?.id ?? null);
      done.push({ clientId, changed: true, key: `rule:${rule.id}:${t.id}:${today}`, line: `Rule “${escapeHtml(rule.name)}” changed the ${escapeHtml(change)} of ${what}: ${escapeHtml(why)}` });
    } catch (err) {
      const message = err instanceof ActionError ? err.message : `${platformName(t.campaign.platform)} didn't accept the change.`;
      console.error(`[rules] ${rule.id} on ${t.id}:`, err instanceof Error ? err.message : err);
      await fire("FAILED", message);
      done.push({ clientId, changed: false, key: `rule:${rule.id}:${t.id}:${today}:failed`, line: `Rule “${escapeHtml(rule.name)}” matched ${what} but couldn't change it: ${escapeHtml(message)}` });
    }
  }
  await prisma.automationRule.update({ where: { id: rule.id }, data: { lastRunAt: now, ...(fired ? { lastFiredAt: now } : {}) } });
  return done;
}

/** Every enabled rule in a workspace, then the emails. */
export async function runRules(workspaceId: string, now = new Date()) {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true, automationPaused: true, ...BILLING_SELECT } });
  if (!ws || ws.automationPaused || !hasFeature(ws, "automation", now)) return [];
  const rules = await prisma.automationRule.findMany({ where: { workspaceId, enabled: true }, orderBy: { createdAt: "asc" } });
  const askFirst = await askFirstClients(workspaceId);
  const done: Done[] = [];
  for (const rule of rules) {
    try {
      done.push(...(await runRule(rule, now, askFirst)));
    } catch (err) {
      console.error(`[rules] rule ${rule.id}:`, err instanceof Error ? err.message : err);
    }
  }
  for (const d of done) {
    await notifyMembers(
      workspaceId,
      (m) => m.role === "OWNER" || m.role === "MEDIA_BUYER",
      "SAFETY",
      { key: d.key, clientId: d.clientId, line: d.line },
      d.changed ? "An automation rule changed a campaign" : "An automation rule matched",
      `Your automation rules in ${escapeHtml(ws.name)} ran. Changes can be undone for 7 days in Activity:`,
      { label: d.changed ? "Review in Activity" : "Open Automation", path: d.changed ? "/activity" : "/automation" }
    ).catch((err) => console.error("[rules] email:", err instanceof Error ? err.message : err));
  }
  return done;
}

let running = false;

/** One pass over the workspaces with an enabled rule (the "automation-rules" job, or the timer). */
export async function rulesTick() {
  if (running) return;
  running = true;
  try {
    const workspaces = await prisma.workspace.findMany({
      where: { id: { notIn: await lockedWorkspaceIds() }, automationPaused: false, automationRules: { some: { enabled: true } } },
      select: { id: true },
    });
    for (const w of workspaces) {
      try {
        await runRules(w.id);
      } catch (err) {
        console.error("[rules] workspace", w.id, err instanceof Error ? err.message : err);
      }
    }
  } finally {
    running = false;
  }
}

let handle: NodeJS.Timeout | null = null;
/** Hourly rule checks (fallback timer). Disable with AUTOMATION_RULES_ENABLED=false. */
export function startRulesScheduler() {
  if ((process.env.AUTOMATION_RULES_ENABLED ?? "true").toLowerCase() === "false" || handle) return;
  setTimeout(() => {
    void rulesTick();
    handle = setInterval(() => void rulesTick(), HOUR);
  }, 240_000);
  console.log("[rules] automation rules scheduled hourly");
}

/* ── CRUD ────────────────────────────────────────────────────────────────── */

const visibleTo = (access: Access): Prisma.AutomationRuleWhereInput => ({
  workspaceId: access.workspaceId,
  ...(access.clientIds ? { clientId: { in: access.clientIds } } : {}),
});

export async function listRules(access: Access) {
  const rules = await prisma.automationRule.findMany({ where: visibleTo(access), orderBy: { createdAt: "desc" }, include: { client: { select: { name: true } } } });
  const ids = [...new Set(rules.flatMap((r) => r.campaignIds))];
  const [campaigns, counts, accounts] = await Promise.all([
    ids.length ? prisma.campaign.findMany({ where: { id: { in: ids }, workspaceId: access.workspaceId }, select: { id: true, name: true, adAccount: { select: { currency: true } } } }) : Promise.resolve([]),
    prisma.automationRuleFiring.groupBy({ by: ["ruleId"], where: { workspaceId: access.workspaceId, createdAt: { gte: new Date(Date.now() - 7 * DAY) }, outcome: { in: ["DONE", "NOTIFIED"] } }, _count: { _all: true } }),
    prisma.adAccount.findMany({ where: { workspaceId: access.workspaceId, isActive: true, platform: { in: ["META", "TIKTOK"] } }, select: { clientId: true, currency: true } }),
  ]);
  const name = new Map(campaigns.map((c) => [c.id, c.name]));
  const campaignCurrency = new Map(campaigns.map((c) => [c.id, c.adAccount?.currency ?? null]));
  // The money in the rule's own currency, when everything it watches uses one.
  const one = (list: Array<string | null | undefined>) => {
    const set = new Set(list.filter((x): x is string => !!x));
    return set.size === 1 ? [...set][0] : null;
  };
  const currencyOf = (r: (typeof rules)[number]) =>
    r.campaignIds.length ? one(r.campaignIds.map((id) => campaignCurrency.get(id))) : one(accounts.filter((a) => !r.clientId || a.clientId === r.clientId).map((a) => a.currency));
  const count = new Map(counts.map((c) => [c.ruleId, c._count._all]));
  return rules.map((r) => ({
    ...fromRow(r),
    id: r.id,
    clientName: r.client?.name ?? null,
    campaigns: r.campaignIds.map((id) => ({ id, name: name.get(id) ?? "Deleted campaign" })),
    lastRunAt: r.lastRunAt,
    lastFiredAt: r.lastFiredAt,
    firings7d: count.get(r.id) ?? 0,
    createdAt: r.createdAt,
    currency: currencyOf(r),
  }));
}

export async function createRule(access: Access, userId: string | null, input: RuleInput) {
  const r = await prisma.automationRule.create({ data: { ...toData(input), workspaceId: access.workspaceId, createdById: userId } });
  return r.id;
}

async function ownRule(access: Access, id: string) {
  const r = await prisma.automationRule.findFirst({ where: { id, ...visibleTo(access) } });
  if (!r) throw bad("Rule not found.", 404);
  return r;
}

export async function updateRule(access: Access, id: string, input: RuleInput) {
  await ownRule(access, id);
  await prisma.automationRule.update({ where: { id }, data: toData(input) });
}

/** Switch a rule on or off without touching the rest (turning on re-checks who may). */
export async function setRuleEnabled(access: Access, id: string, enabled: boolean) {
  const r = await ownRule(access, id);
  if (enabled) await parseRule({ ...fromRow(r), enabled: true } as unknown as Record<string, unknown>, access);
  // Switching doesn't count as an edit: an Undo still keeps the rule off that target.
  await prisma.automationRule.update({ where: { id }, data: { enabled } });
}

export async function deleteRule(access: Access, id: string) {
  await ownRule(access, id);
  await prisma.automationRule.delete({ where: { id } });
}

export async function ruleHistory(access: Access, ruleId: string | null, limit: number) {
  const firings = await prisma.automationRuleFiring.findMany({
    where: { workspaceId: access.workspaceId, ...(ruleId ? { ruleId } : {}), rule: visibleTo(access) },
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(limit, 1), 200),
    include: { rule: { select: { name: true } } },
  });
  return firings.map((f) => ({ id: f.id, ruleId: f.ruleId, ruleName: f.rule.name, level: f.level, targetId: f.targetId, targetName: f.targetName, campaignId: f.campaignId, outcome: f.outcome, detail: f.detail, changeLogId: f.changeLogId, createdAt: f.createdAt }));
}

export async function previewSavedRule(access: Access, id: string) {
  return previewRule(access.workspaceId, fromRow(await ownRule(access, id)));
}
