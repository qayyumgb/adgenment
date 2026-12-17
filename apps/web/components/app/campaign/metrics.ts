import type { CampaignMetric } from "@/lib/api";

/** One day of campaign numbers (zeros on days without a metric row). */
export type Day = { date: string; spend: number; revenue: number; impressions: number; clicks: number; conversions: number; engagements: number };
export type Totals = Omit<Day, "date">;

export const ZERO: Totals = { spend: 0, revenue: 0, impressions: 0, clicks: 0, conversions: 0, engagements: 0 };

export function sum(days: Day[]): Totals {
  return days.reduce(
    (a, d) => ({
      spend: a.spend + d.spend,
      revenue: a.revenue + d.revenue,
      impressions: a.impressions + d.impressions,
      clicks: a.clicks + d.clicks,
      conversions: a.conversions + d.conversions,
      engagements: a.engagements + d.engagements,
    }),
    ZERO
  );
}

export const roas = (t: Totals) => (t.spend > 0 && t.revenue > 0 ? t.revenue / t.spend : null);
export const cpa = (t: Totals) => (t.conversions > 0 ? t.spend / t.conversions : null);
export const ctr = (t: Totals) => (t.impressions > 0 ? (t.clicks / t.impressions) * 100 : null);

/** Last `n` UTC days, oldest first, ending today, filled from the metric rows. */
export function dailySeries(rows: CampaignMetric[], n: number, endOffset = 0): Day[] {
  const byDate = new Map(rows.map((m) => [m.date.slice(0, 10), m]));
  const now = new Date();
  const out: Day[] = [];
  for (let i = n - 1 + endOffset; i >= endOffset; i--) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i)).toISOString().slice(0, 10);
    const m = byDate.get(date);
    out.push({
      date,
      spend: m ? Number(m.spend) || 0 : 0,
      revenue: m ? Number(m.revenue) || 0 : 0,
      impressions: m?.impressions ?? 0,
      clicks: m?.clicks ?? 0,
      conversions: m?.conversions ?? 0,
      engagements: m?.engagements ?? 0,
    });
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-10-14" → "14 Oct" */
export const dayLabel = (iso: string) => {
  const [, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}`;
};

/** % change, or null when there's no previous value to compare with. */
export const pct = (c: number | null, p: number | null) => (c === null || p === null || p === 0 ? null : ((c - p) / p) * 100);

export type Outcome = "purchase" | "lead" | "conversation" | "install" | "call" | "page_like" | "post_engagement" | "profile_visit";

/** Page likes, post engagements and Instagram profile visits are counted in `engagements`, not `conversions`. */
export const isEngagement = (o: Outcome | null): o is "page_like" | "post_engagement" | "profile_visit" =>
  o === "page_like" || o === "post_engagement" || o === "profile_visit";

/** The campaign's result count for an outcome: engagements for Page-likes / post ads, else conversions. */
type ResultTotals = { spend: number; conversions: number; engagements?: number };
export const results = (t: ResultTotals, o: Outcome | null) => (isEngagement(o) ? t.engagements ?? 0 : t.conversions);

/** Spend per result (null with no results). */
export const costPerResult = (t: ResultTotals, o: Outcome | null) => {
  const n = results(t, o);
  return n > 0 ? t.spend / n : null;
};

/**
 * What a campaign counts as a conversion, like Meta's "Results" (mirrors the
 * API's `outcomeFor`): from its ad sets' optimization goal, else its
 * objective. Page likes and post engagement come from the API's
 * `engagementFor`. Null: the campaign optimizes for reach, clicks or other
 * engagement, not a counted result.
 */
export function campaignOutcome(objective: string | null | undefined, goals: (string | null | undefined)[]): Outcome | null {
  for (const g of goals) {
    switch ((g ?? "").toUpperCase()) {
      case "LEAD_GENERATION":
      case "QUALITY_LEAD":
        return "lead";
      case "QUALITY_CALL":
        return "call";
      case "CONVERSATIONS":
      case "REPLIES":
      case "MESSAGING_APPOINTMENT_CONVERSION":
        return "conversation";
      case "MESSAGING_PURCHASE_CONVERSION":
      case "VALUE":
        return "purchase";
      case "APP_INSTALLS":
      case "APP_INSTALLS_AND_OFFSITE_CONVERSIONS":
        return "install";
      case "PAGE_LIKES":
        return "page_like";
      case "POST_ENGAGEMENT":
        return "post_engagement";
      case "PROFILE_VISIT":
        return "profile_visit";
    }
  }
  const o = (objective ?? "").toUpperCase();
  if (o.includes("LEAD")) return "lead";
  if (o.includes("SALES") || o.includes("CONVERSIONS") || o.includes("PRODUCT_CATALOG")) return "purchase";
  if (o.includes("APP")) return "install";
  if (o.includes("MESSAGES")) return "conversation";
  return null;
}

/** KPI labels for an outcome: "Conversations" / "Cost / conversation". */
export function outcomeLabels(o: Outcome | null): { label: string; cost: string; costShort: string } {
  switch (o) {
    case "conversation":
      return { label: "Conversations", cost: "Cost / conversation", costShort: "Cost / conv." };
    case "lead":
      return { label: "Leads", cost: "Cost / lead", costShort: "Cost / lead" };
    case "install":
      return { label: "Installs", cost: "Cost / install", costShort: "Cost / install" };
    case "call":
      return { label: "Calls", cost: "Cost / call", costShort: "Cost / call" };
    case "page_like":
      return { label: "Page likes", cost: "Cost / like", costShort: "Cost / like" };
    case "post_engagement":
      return { label: "Post engagements", cost: "Cost / engagement", costShort: "Cost / eng." };
    case "profile_visit":
      return { label: "Profile visits", cost: "Cost / profile visit", costShort: "Cost / visit" };
    default:
      return { label: "Conversions", cost: "Cost / conversion", costShort: "Cost / conv." };
  }
}
