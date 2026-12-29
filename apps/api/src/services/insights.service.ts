/**
 * AI Insights. Analyzes real campaign metrics (last 30 days, with week-over-
 * week deltas) and asks Claude (via aiService — native fetch, current model)
 * for specific, data-driven observations. Mirrors budgetOptimizerService:
 *   - Never fabricates — returns [] when there's no data to analyze.
 *   - "Apply" just marks an insight actioned; the user follows it manually.
 *   - Generation is rate-limited (1-hour refresh gate) so we don't spam Claude.
 */

import { Prisma, type Insight, type InsightType } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { converter } from "../lib/fx";
import { AI_MODELS, aiService } from "./ai.service";
import { trackAi } from "./ai-log.service";
import { suggestionsService } from "./suggestions.service";

const DAY_MS = 24 * 60 * 60 * 1000;
const INSIGHT_TTL_MS = 7 * DAY_MS;
const REFRESH_GATE_MS = 60 * 60 * 1000; // 1 hour
const VALID_TYPES: InsightType[] = [
  "OPPORTUNITY",
  "WARNING",
  "OPTIMIZATION",
  "ALERT",
];

interface AiInsight {
  type: string;
  title: string;
  message: string;
  impact?: string | null;
  impactType?: string | null;
  affectedCampaigns?: string[];
  platform?: string | null;
  priority?: number;
  confidence?: string;
}

class InsightsService {
  /** Generate fresh insights from real data. Returns the active insight set. */
  async generateInsights(workspaceId: string): Promise<Insight[]> {
    const now = Date.now();
    const thirty = new Date(now - 30 * DAY_MS);
    const seven = new Date(now - 7 * DAY_MS);
    const fourteen = new Date(now - 14 * DAY_MS);

    const campaigns = await prisma.campaign.findMany({
      where: { workspaceId, status: { in: ["ACTIVE", "PAUSED"] } },
      include: {
        adAccount: { select: { platform: true, currency: true } },
        metrics: { where: { date: { gte: thirty } }, orderBy: { date: "asc" } },
      },
    });

    const withMetrics = campaigns.filter((c) => c.metrics.length > 0);
    if (withMetrics.length === 0) {
      // No data to analyze — don't invent insights, don't burn a Claude call.
      await prisma.workspace.update({
        where: { id: workspaceId },
        data: { lastInsightGeneratedAt: new Date() },
      });
      return this.getInsights(workspaceId);
    }

    // Each campaign keeps its account's currency: money is never added up
    // across currencies (PKR and USD), only within one.
    const currencyOf = (c: (typeof withMetrics)[number]) => c.adAccount?.currency ?? "USD";
    const currencies = [...new Set(withMetrics.map(currencyOf))];
    // To pick the biggest campaigns fairly across currencies (sorting only).
    const fx = currencies.length > 1 ? await converter([...currencies, "USD"]) : null;

    const sum = <T>(rows: T[], pick: (r: T) => number) =>
      rows.reduce((s, r) => s + pick(r), 0);

    const campaignData = withMetrics
      .map((c) => {
        const all = c.metrics;
        const last7 = all.filter((m) => m.date >= seven);
        const prev7 = all.filter((m) => m.date >= fourteen && m.date < seven);
        const spend = sum(all, (m) => Number(m.spend));
        const revenue = sum(all, (m) => Number(m.revenue));
        const impressions = sum(all, (m) => m.impressions);
        const clicks = sum(all, (m) => m.clicks);
        const conversions = sum(all, (m) => m.conversions);
        const roasOf = (rows: typeof all) => {
          const s = sum(rows, (m) => Number(m.spend));
          return s > 0 ? sum(rows, (m) => Number(m.revenue)) / s : 0;
        };
        return {
          name: c.name,
          currency: currencyOf(c),
          spendUsdForSort: fx ? fx(spend, currencyOf(c), "USD") ?? 0 : spend,
          platform: c.adAccount?.platform ?? c.platform,
          status: c.status,
          dailyBudget: Number(c.budget),
          spend30d: +spend.toFixed(2),
          revenue30d: +revenue.toFixed(2),
          impressions,
          clicks,
          conversions,
          roas: spend > 0 ? +(revenue / spend).toFixed(2) : 0,
          ctrPct: impressions > 0 ? +((clicks / impressions) * 100).toFixed(2) : 0,
          last7: {
            spend: +sum(last7, (m) => Number(m.spend)).toFixed(2),
            roas: +roasOf(last7).toFixed(2),
          },
          prev7: {
            spend: +sum(prev7, (m) => Number(m.spend)).toFixed(2),
            roas: +roasOf(prev7).toFixed(2),
          },
        };
      })
      .sort((a, b) => b.spendUsdForSort - a.spendUsdForSort || b.spend30d - a.spend30d)
      .slice(0, 25)
      .map(({ spendUsdForSort: _sort, ...c }) => c);

    // Platform summary, per platform and currency.
    const platformMap = new Map<
      string,
      { platform: string; currency: string; spend: number; revenue: number; impressions: number; clicks: number }
    >();
    for (const c of campaignData) {
      const key = `${c.platform}|${c.currency}`;
      const p = platformMap.get(key) ?? {
        platform: c.platform,
        currency: c.currency,
        spend: 0,
        revenue: 0,
        impressions: 0,
        clicks: 0,
      };
      p.spend += c.spend30d;
      p.revenue += c.revenue30d;
      p.impressions += c.impressions;
      p.clicks += c.clicks;
      platformMap.set(key, p);
    }
    const platformSummary = [...platformMap.values()].map((p) => ({
      platform: p.platform,
      currency: p.currency,
      spend: +p.spend.toFixed(2),
      revenue: +p.revenue.toFixed(2),
      roas: p.spend > 0 ? +(p.revenue / p.spend).toFixed(2) : 0,
      ctrPct: p.impressions > 0 ? +((p.clicks / p.impressions) * 100).toFixed(2) : 0,
    }));

    const totals = currencies.map((cur) => {
      const mine = campaignData.filter((c) => c.currency === cur);
      const spend = mine.reduce((s, c) => s + c.spend30d, 0);
      const revenue = mine.reduce((s, c) => s + c.revenue30d, 0);
      return { currency: cur, spend: +spend.toFixed(2), revenue: +revenue.toFixed(2), avgRoas: spend > 0 ? +(revenue / spend).toFixed(2) : 0 };
    });

    const userMessage = JSON.stringify(
      {
        period: "last_30_days",
        currencies,
        ...(currencies.length > 1
          ? { note: "The ad accounts use different currencies. Each campaign's money is in its own currency; never add up or compare amounts across currencies." }
          : {}),
        totals,
        platformSummary,
        campaigns: campaignData,
      },
      null,
      2
    );

    let aiInsights: AiInsight[] = [];
    try {
      const { json } = await trackAi({ feature: "insights", workspaceId, input: `(automatic) insights for ${campaignData.length} campaigns`, model: AI_MODELS.text }, () => aiService.generateInsights(userMessage));
      const parsed = JSON.parse(json) as { insights?: AiInsight[] };
      aiInsights = Array.isArray(parsed.insights) ? parsed.insights : [];
    } catch (err) {
      const code = err instanceof Error ? err.message : "AI_API_ERROR";
      if (code === "AI_PARSE_ERROR") throw new Error("AI_PARSE_ERROR");
      throw new Error("AI_API_ERROR");
    }

    const expiresAt = new Date(now + INSIGHT_TTL_MS);
    for (const ai of aiInsights.slice(0, 8)) {
      const type = (VALID_TYPES as string[]).includes(ai.type)
        ? (ai.type as InsightType)
        : "OPTIMIZATION";
      const title = String(ai.title ?? "").slice(0, 120).trim();
      if (!title || !ai.message) continue;

      const data = {
        type,
        title,
        message: String(ai.message),
        impact: ai.impact ? String(ai.impact) : null,
        impactType: ai.impactType ? String(ai.impactType) : null,
        affectedCampaigns: (Array.isArray(ai.affectedCampaigns)
          ? ai.affectedCampaigns.filter((s) => typeof s === "string")
          : []) as unknown as Prisma.InputJsonValue,
        platform: ai.platform ? String(ai.platform) : null,
        priority: typeof ai.priority === "number" ? Math.round(ai.priority) : 5,
        confidence: ["HIGH", "MEDIUM", "LOW"].includes(String(ai.confidence))
          ? String(ai.confidence)
          : "MEDIUM",
        expiresAt,
      };

      // Dedup by (type, title). Skip if an identical insight was created in the
      // last 24h; refresh it if older; otherwise create.
      const existing = await prisma.insight.findFirst({
        where: { workspaceId, type, title, status: "ACTIVE" },
        orderBy: { createdAt: "desc" },
      });
      if (existing) {
        if (existing.createdAt.getTime() > now - DAY_MS) continue;
        await prisma.insight.update({ where: { id: existing.id }, data });
      } else {
        await prisma.insight.create({ data: { workspaceId, ...data } });
      }
    }

    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { lastInsightGeneratedAt: new Date() },
    });

    await suggestionsService.syncFromInsights(workspaceId);
    return this.getInsights(workspaceId);
  }

  /** Active, non-expired insights, priority then recency. Expires stale ones. */
  async getInsights(workspaceId: string): Promise<Insight[]> {
    await prisma.insight.updateMany({
      where: {
        workspaceId,
        status: "ACTIVE",
        expiresAt: { lt: new Date() },
      },
      data: { status: "EXPIRED" },
    });
    return prisma.insight.findMany({
      where: { workspaceId, status: "ACTIVE" },
      orderBy: [{ priority: "asc" }, { createdAt: "desc" }],
    });
  }

  async dismissInsight(id: string, workspaceId: string): Promise<Insight> {
    const found = await prisma.insight.findFirst({ where: { id, workspaceId } });
    if (!found) throw new Error("INSIGHT_NOT_FOUND");
    const updated = await prisma.insight.update({
      where: { id },
      data: { status: "DISMISSED", dismissedAt: new Date() },
    });
    await suggestionsService.syncFromInsights(workspaceId);
    return updated;
  }

  async applyInsight(id: string, workspaceId: string): Promise<Insight> {
    const found = await prisma.insight.findFirst({ where: { id, workspaceId } });
    if (!found) throw new Error("INSIGHT_NOT_FOUND");
    const updated = await prisma.insight.update({
      where: { id },
      data: { status: "APPLIED", appliedAt: new Date() },
    });
    await suggestionsService.syncFromInsights(workspaceId);
    return updated;
  }

  /** Restore a dismissed insight back to ACTIVE. */
  async restoreInsight(id: string, workspaceId: string): Promise<Insight> {
    const found = await prisma.insight.findFirst({ where: { id, workspaceId } });
    if (!found) throw new Error("INSIGHT_NOT_FOUND");
    const updated = await prisma.insight.update({
      where: { id },
      data: { status: "ACTIVE", dismissedAt: null },
    });
    await suggestionsService.syncFromInsights(workspaceId);
    return updated;
  }

  getDismissed(workspaceId: string): Promise<Insight[]> {
    return prisma.insight.findMany({
      where: { workspaceId, status: "DISMISSED" },
      orderBy: { dismissedAt: "desc" },
      take: 20,
    });
  }

  /**
   * Refresh: regenerate unless we generated within the last hour, in which
   * case return the existing set. Returns { insights, generated }.
   */
  async refreshInsights(
    workspaceId: string
  ): Promise<{ insights: Insight[]; generated: boolean }> {
    const ws = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { lastInsightGeneratedAt: true },
    });
    const last = ws?.lastInsightGeneratedAt?.getTime() ?? 0;
    if (Date.now() - last < REFRESH_GATE_MS) {
      return { insights: await this.getInsights(workspaceId), generated: false };
    }
    return { insights: await this.generateInsights(workspaceId), generated: true };
  }

  /** Would a refresh run the AI now (past the 1-hour gate)? Credits are only needed then. */
  async refreshDue(workspaceId: string): Promise<boolean> {
    const last = (await this.lastGeneratedAt(workspaceId))?.getTime() ?? 0;
    return Date.now() - last >= REFRESH_GATE_MS;
  }

  async lastGeneratedAt(workspaceId: string): Promise<Date | null> {
    const ws = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { lastInsightGeneratedAt: true },
    });
    return ws?.lastInsightGeneratedAt ?? null;
  }
}

export const insightsService = new InsightsService();
