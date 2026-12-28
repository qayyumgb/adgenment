import type { AutomationRuleInput, RuleAction, RuleLevel, RuleMetric } from "@/lib/api";
import { fmtMoney } from "@/lib/money";

/** Words and shapes shared by the Automation page and its rule builder. */

export const METRICS: { value: RuleMetric; label: string; hint?: string }[] = [
  { value: "spend", label: "Spend" },
  { value: "results", label: "Results", hint: "Purchases, leads or other conversions; likes, engagements or profile visits for those goals." },
  { value: "cost_per_result", label: "Cost per result" },
  { value: "roas", label: "ROAS", hint: "Purchase value ÷ spend, e.g. 3 = 3x." },
  { value: "ctr", label: "CTR (%)" },
  { value: "cpc", label: "Cost per click" },
  { value: "cpm", label: "CPM" },
  { value: "frequency", label: "Frequency (30 days)", hint: "Times each person saw it over the last 30 days, whatever the window." },
];
export const METRIC_WORD: Record<RuleMetric, string> = {
  spend: "spend",
  results: "results",
  cost_per_result: "cost per result",
  roas: "ROAS",
  ctr: "CTR",
  cpc: "cost per click",
  cpm: "CPM",
  frequency: "frequency",
};
export const MONEY_METRICS: RuleMetric[] = ["spend", "cost_per_result", "cpc", "cpm"];

export const LEVELS: { value: RuleLevel; label: string }[] = [
  { value: "CAMPAIGN", label: "Campaigns" },
  { value: "AD_SET", label: "Ad sets" },
  { value: "AD", label: "Ads" },
];
export const LEVEL_WORD: Record<RuleLevel, string> = { CAMPAIGN: "campaign", AD_SET: "ad set", AD: "ad" };

export const ACTIONS: { value: RuleAction; label: string }[] = [
  { value: "PAUSE", label: "Pause it" },
  { value: "BUDGET_DOWN", label: "Lower its daily budget" },
  { value: "BUDGET_UP", label: "Raise its daily budget" },
  { value: "NOTIFY", label: "Just email the team" },
];
export const WINDOWS = [1, 3, 7, 14] as const;
export const COOLDOWNS: { value: number; label: string }[] = [
  { value: 6, label: "6 hours" },
  { value: 12, label: "12 hours" },
  { value: 24, label: "1 day" },
  { value: 48, label: "2 days" },
  { value: 72, label: "3 days" },
  { value: 168, label: "1 week" },
];

export const isBudget = (a: RuleAction) => a === "BUDGET_UP" || a === "BUDGET_DOWN";
export const windowWord = (days: number) => (days === 1 ? "yesterday" : `the last ${days} days`);
const cooldownWord = (h: number) => COOLDOWNS.find((c) => c.value === h)?.label ?? `${h} hours`;

/** "spend is above PKR 5,000", "results are below 1" */
export function conditionText(metric: RuleMetric, op: "gt" | "lt", value: number, currency: string | null) {
  const n = MONEY_METRICS.includes(metric) && currency ? fmtMoney(value, currency) : metric === "ctr" ? `${value}%` : metric === "roas" ? `${value}x` : value.toLocaleString("en-US");
  return `${METRIC_WORD[metric]} ${metric === "results" ? "are" : "is"} ${op === "gt" ? "above" : "below"} ${n}`;
}

/** The rule in a sentence. */
export function describeRule(r: Pick<AutomationRuleInput, "level" | "conditions" | "windowDays" | "action" | "actionPct" | "budgetLimit" | "cooldownHours">, currency: string | null) {
  const what = LEVEL_WORD[r.level];
  const when = r.conditions.map((c) => conditionText(c.metric, c.op, c.value, currency)).join(" and ");
  const limit = r.budgetLimit != null ? (currency ? fmtMoney(r.budgetLimit, currency) : r.budgetLimit.toLocaleString("en-US")) : null;
  const act =
    r.action === "PAUSE"
      ? "pause it"
      : r.action === "NOTIFY"
        ? "email the team"
        : r.action === "BUDGET_UP"
          ? `raise its daily budget ${r.actionPct}%${limit ? `, up to ${limit}` : ""}`
          : `lower its daily budget ${r.actionPct}%${limit ? `, not below ${limit}` : ""}`;
  return `When ${r.level === "CAMPAIGN" ? "a" : "an"} ${what}'s ${when} over ${windowWord(r.windowDays)}, ${act}. Then wait ${cooldownWord(r.cooldownHours)} before acting on it again.`;
}
