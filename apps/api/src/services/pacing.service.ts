import { prisma } from "../lib/prisma";
import { clientMark, ensureClients } from "../lib/clients";
import { converter } from "../lib/fx";

/**
 * Monthly pacing per client (B1; shared by GET /budgets/pacing and the pacing
 * email alerts, A14). Month-to-date spend against each client's monthly
 * budget, with a straight-line projection. Months are UTC calendar months.
 * Spend is summed per account currency and converted into the budget's
 * currency at today's rate (`converted`); when no rate can be had the client
 * gets status CURRENCY instead of a sum of PKR and USD.
 */

/** Above this share of the budget (projected) a client is "ahead". */
const AHEAD = 1.03;
/** Below this share (projected) a client is "behind". */
const BEHIND = 0.9;

export type PacingStatus = "ON_TRACK" | "AHEAD" | "BEHIND" | "NO_BUDGET" | "NO_SPEND" | "CURRENCY";

export class PacingError extends Error {}

export async function computePacing(workspaceId: string, scope: string | null, monthParam?: unknown, now = new Date()) {
  await ensureClients(workspaceId);

  const m = typeof monthParam === "string" ? /^(\d{4})-(\d{2})$/.exec(monthParam) : null;
  const year = m ? Number(m[1]) : now.getUTCFullYear();
  const month = m ? Number(m[2]) - 1 : now.getUTCMonth();
  if (month < 0 || month > 11) throw new PacingError("month must be YYYY-MM");
  const monthStart = new Date(Date.UTC(year, month, 1));
  const nextMonth = new Date(Date.UTC(year, month + 1, 1));
  const daysInMonth = Math.round((nextMonth.getTime() - monthStart.getTime()) / 86_400_000);
  const isCurrent = year === now.getUTCFullYear() && month === now.getUTCMonth();
  const isFuture = monthStart > now;
  const dayOfMonth = isFuture ? 0 : isCurrent ? now.getUTCDate() : daysInMonth;

  const clients = await prisma.client.findMany({
    where: { workspaceId, ...(scope ? { id: scope } : {}) },
    include: { adAccounts: { select: { id: true, platform: true, currency: true, isActive: true } } },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
  });
  const accountInfo = new Map<string, { clientId: string; currency: string | null }>();
  for (const c of clients) for (const a of c.adAccounts) accountInfo.set(a.id, { clientId: c.id, currency: a.currency?.toUpperCase() ?? null });

  // clientId → account currency → spend
  const spendByClient = new Map<string, Map<string | null, number>>();
  if (accountInfo.size && !isFuture) {
    const campaigns = await prisma.campaign.findMany({
      where: { workspaceId, adAccountId: { in: [...accountInfo.keys()] } },
      select: { id: true, adAccountId: true },
    });
    const campaignAccount = new Map(campaigns.map((c) => [c.id, accountInfo.get(c.adAccountId)!]));
    if (campaignAccount.size) {
      const grouped = await prisma.campaignMetrics.groupBy({
        by: ["campaignId"],
        where: { campaignId: { in: [...campaignAccount.keys()] }, date: { gte: monthStart, lt: nextMonth } },
        _sum: { spend: true },
      });
      for (const g of grouped) {
        const a = campaignAccount.get(g.campaignId);
        const amount = Number(g._sum.spend ?? 0);
        if (!a || !amount) continue;
        const byCur = spendByClient.get(a.clientId) ?? spendByClient.set(a.clientId, new Map()).get(a.clientId)!;
        byCur.set(a.currency, (byCur.get(a.currency) ?? 0) + amount);
      }
    }
  }

  const budgetCurrency = (c: (typeof clients)[number]) => {
    const accountCurrencies = [...new Set(c.adAccounts.map((a) => a.currency?.toUpperCase()).filter((x): x is string => !!x))];
    return c.currency?.toUpperCase() ?? (accountCurrencies.length === 1 ? accountCurrencies[0] : null) ?? [...(spendByClient.get(c.id)?.keys() ?? [])].find((x): x is string => !!x) ?? null;
  };
  const fx = await converter(clients.flatMap((c) => [budgetCurrency(c), ...(spendByClient.get(c.id)?.keys() ?? [])]));

  const expectedPct = daysInMonth ? dayOfMonth / daysInMonth : 0;
  const rows = clients.map((c) => {
    const currency = budgetCurrency(c);
    const byCur = spendByClient.get(c.id) ?? new Map<string | null, number>();
    const native = [...byCur.entries()].map(([cur, amount]) => ({ currency: cur, amount: Math.round(amount * 100) / 100 }));
    let total = 0;
    let unconvertible = false;
    for (const n of native) {
      const v = fx(n.amount, n.currency, currency);
      if (v == null) unconvertible = true;
      else total += v;
    }
    const converted = native.some((n) => n.currency && currency && n.currency !== currency);
    const budget = c.monthlyBudget == null ? null : Number(c.monthlyBudget);
    const spent = Math.round(total * 100) / 100;
    const dailyRate = dayOfMonth > 0 ? spent / dayOfMonth : 0;
    const projected = Math.round(dailyRate * daysInMonth * 100) / 100;
    let status: PacingStatus;
    if (budget == null || budget <= 0) status = "NO_BUDGET";
    else if (unconvertible) status = "CURRENCY";
    else if (spent === 0) status = "NO_SPEND";
    else if (projected > budget * AHEAD) status = "AHEAD";
    else if (projected < budget * BEHIND) status = "BEHIND";
    else status = "ON_TRACK";
    // Spent past the budget already: there's no "runs out" day left to name.
    const overBudget = status === "AHEAD" && spent >= budget!;
    // Day of the month the budget runs out at the current rate (AHEAD, still under budget).
    const runOutDay = status === "AHEAD" && !overBudget && dailyRate > 0 ? Math.min(daysInMonth, Math.max(dayOfMonth, Math.floor(budget! / dailyRate))) : null;
    const accountCurrencies = [...new Set(c.adAccounts.map((a) => a.currency?.toUpperCase()).filter((x): x is string => !!x))];
    return {
      clientId: c.id,
      name: c.name,
      short: c.short ?? clientMark(c.name),
      monthlyBudget: budget,
      currency,
      /** The client's ad accounts use more than one currency. */
      mixedCurrency: accountCurrencies.length > 1,
      accountCurrencies,
      /** Some spend was converted into `currency` at today's rate. */
      converted,
      /** Spend in each account currency, before conversion. */
      spentNative: native,
      spent,
      spentPct: budget ? Math.round((spent / budget) * 1000) / 10 : null,
      projected,
      projectedPct: budget ? Math.round((projected / budget) * 1000) / 10 : null,
      status,
      overBudget,
      runOutDay,
      unspentProjected: budget && status === "BEHIND" ? Math.round((budget - projected) * 100) / 100 : null,
      platforms: [...new Set(c.adAccounts.filter((a) => a.isActive).map((a) => a.platform))],
    };
  });

  return {
    month: `${year}-${String(month + 1).padStart(2, "0")}`,
    daysInMonth,
    dayOfMonth,
    expectedPct: Math.round(expectedPct * 1000) / 10,
    clients: rows,
  };
}

export type ClientPacingRow = Awaited<ReturnType<typeof computePacing>>["clients"][number];

/** " (PKR 1,077 spent, converted to USD at today's rate.)" when spend was converted, else "". */
export function convertedNote(c: Pick<ClientPacingRow, "converted" | "spentNative" | "currency">): string {
  if (!c.converted || !c.currency) return "";
  const fmt = (n: number, cur: string | null) => {
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: cur ?? "USD", currencyDisplay: "code", maximumFractionDigits: 0 }).format(n).replace(/\u00a0/g, " ");
    } catch {
      return `${cur ?? ""} ${Math.round(n)}`.trim();
    }
  };
  const parts = c.spentNative.filter((n) => n.currency && n.currency !== c.currency).map((n) => fmt(n.amount, n.currency));
  return parts.length ? ` ${parts.join(" + ")} spent, converted to ${c.currency} at today's rate.` : "";
}
