import { Prisma, type HoursWindow } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { BILLING_SELECT, hasFeature, lockedWorkspaceIds } from "../lib/plans";
import { escapeHtml } from "../lib/email";
import { money } from "../lib/format";
import { hh, hourRange } from "../lib/schedule-grid";
import { changeLog } from "./change-log.service";
import { AUTOMATION_PLATFORMS, platformName, scheduleBlocker, setStatus, statusBlocker, type CampaignWithAccount } from "./campaign-actions.service";
import { cellsOf, daysWithSpend, EXPENSIVE, MIN_DAYS, recommend, type Cell, type Recommendation } from "./hours.service";
import { notifyMembers, notifyMembersMany } from "./notifications.service";
import { localDay } from "./rules.service";

/**
 * Smart hours on Autopilot (Meta and TikTok). Meta only takes an hour
 * schedule on a lifetime budget, and Advertix sets TikTok's dayparting only on
 * campaigns it published (one ad group). For the rest Advertix does it
 * itself: it switches the campaign off when its costly hours start and back
 * on when they end, every day, in the ad account's time zone. With the hours
 * off, the platform spends the daily budget in the hours that work.
 *
 * - **Who:** campaigns with Smart hours on, of clients on Autopilot (not "Ask
 *   first"), on a plan with automation, while automation isn't paused.
 *   Campaigns Advertix can schedule (Meta: lifetime budget, published from
 *   Advertix; TikTok: published from Advertix) use the platform's own
 *   schedule instead (the smart hours suggestion, applied by Autopilot).
 * - **Which hours:** the smart hours analysis (2–8 hours, 40%+ costlier than
 *   average, a clear shortfall, at most a third of the spend) once the
 *   campaign has 7 days and 100 conversions. Once set, the window stays until
 *   fresh evidence says the hours recovered: switched-off hours have no new
 *   data, so every 14 days they're left running for a day to re-check.
 * - **Safety:** it only switches back on what it switched off (if anyone or
 *   anything else changed the campaign meanwhile, it leaves it); someone
 *   switching it on or undoing a switch-off keeps it hands off for the rest of
 *   the day; anything that stops Autopilot switches the campaign back on; a
 *   switch-on that keeps failing is emailed. Each switch is in Activity; the
 *   team gets an email when a window is set or changed, and a weekly summary.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Fewer conversions than the Hours tab's suggestion needs: the window is re-checked, and undone, automatically. */
export const MIN_CONVERSIONS_AUTO = 100;
const PROBE_EVERY_DAYS = 14;
/** The window's hours are "recovered" once they cost under this much more than average. */
const RECOVERED = 1.2;

export const inWindow = (hour: number, from: number, to: number) => hourRange(from, to).includes(hour);
const hourIn = (tz: string | null | undefined, at: Date) => {
  try {
    const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz || "UTC", hour: "2-digit", hour12: false }).format(at));
    return h === 24 ? 0 : h;
  } catch {
    return at.getUTCHours();
  }
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

/* ── Deciding the window (pure) ──────────────────────────────────────────── */

export type WindowDecision = { action: "none" | "keep" | "retire" } | { action: "set"; rec: Recommendation };

/**
 * What to do with a campaign's window given its week of cells. An existing
 * window stays while its hours are still costly, or while there's too little
 * fresh data on them to tell (they were switched off); it goes when they've
 * recovered (or is replaced by a better run).
 */
export function decideWindow(existing: { from: number; to: number } | null, cells: Cell[], days: number): WindowDecision {
  const byHour = Array.from({ length: 24 }, (_, h) => ({ weekday: -1, hour: h, spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0 }));
  for (const c of cells) if (c.hour >= 0 && c.hour < 24) {
    const t = byHour[c.hour];
    t.spend += c.spend;
    t.impressions += c.impressions;
    t.clicks += c.clicks;
    t.conversions += c.conversions;
    t.revenue += c.revenue;
  }
  const total = byHour.reduce((t, c) => ({ ...t, spend: t.spend + c.spend, impressions: t.impressions + c.impressions, clicks: t.clicks + c.clicks, conversions: t.conversions + c.conversions, revenue: t.revenue + c.revenue }), { weekday: -1, hour: -1, spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0 });
  const enough = days >= MIN_DAYS && total.conversions >= MIN_CONVERSIONS_AUTO;
  const rec = enough ? recommend(byHour, total, days) : null;

  if (!existing) return rec ? { action: "set", rec } : { action: "none" };
  if (!(total.conversions > 0)) return { action: "keep" };
  const average = total.spend / total.conversions;
  let s = 0;
  let c = 0;
  for (const h of hourRange(existing.from, existing.to)) {
    s += byHour[h].spend;
    c += byHour[h].conversions;
  }
  const expected = s / average;
  if (expected < 10) return { action: "keep" }; // too little fresh data on those hours to change anything
  const stillCostly = c <= expected / RECOVERED;
  if (stillCostly) return rec && (rec.from !== existing.from || rec.to !== existing.to) && c > expected / EXPENSIVE ? { action: "set", rec } : { action: "keep" };
  return rec && (rec.from !== existing.from || rec.to !== existing.to) ? { action: "set", rec } : { action: "retire" };
}

/* ── Each hour (pure) ────────────────────────────────────────────────────── */

export type Move = "pause" | "resume" | "release" | "probe" | "skip" | "none";

/**
 * What to do this hour. `paused`: Advertix has it off. `active`: the campaign
 * is running. `overdue`: off for longer than the window allows (a missed
 * switch-on). `release`: someone switched it on meanwhile: stop tracking.
 */
export function nextMove(s: { eligible: boolean; inWin: boolean; paused: boolean; active: boolean; overdue: boolean; skipToday: boolean; probeDue: boolean; probeToday: boolean }): Move {
  if (s.paused) {
    if (s.active) return "release";
    if (!s.eligible || !s.inWin || s.overdue) return "resume";
    return "none";
  }
  if (!s.eligible || !s.inWin || !s.active || s.skipToday || s.probeToday) return "none";
  if (s.probeDue) return "probe";
  return "pause";
}

/* ── Windows (after the daily hourly report) ─────────────────────────────── */

type CampaignRow = CampaignWithAccount & { hoursWindow: HoursWindow | null; adAccount: CampaignWithAccount["adAccount"] & { client: { name: string; autopilot: boolean; askFirst: boolean } | null } };

/** A campaign Advertix switches on and off itself (one the platform's own schedule can't be set on from Advertix). */
const qualifies = (c: CampaignRow) => AUTOMATION_PLATFORMS.includes(c.platform) && c.smartHours && !!c.adAccount.client?.autopilot && !c.adAccount.client.askFirst && !!scheduleBlocker(c) && !statusBlocker(c);

/** Set, keep or retire the workspace's windows from the latest hourly data. Emails the team when one is set or changed. */
export async function refreshWindows(workspaceId: string, now = new Date()) {
  const campaigns = (await prisma.campaign.findMany({
    where: { workspaceId, platform: { in: AUTOMATION_PLATFORMS }, OR: [{ smartHours: true }, { hoursWindow: { isNot: null } }] },
    include: { hoursWindow: true, adAccount: { include: { client: { select: { name: true, autopilot: true, askFirst: true } } } } },
  })) as unknown as CampaignRow[];
  if (!campaigns.length) return 0;
  const days = await daysWithSpend(campaigns.map((c) => c.id), now);
  const told: { key: string; clientId: string | null; line: string }[] = [];
  let set = 0;
  for (const c of campaigns) {
    const w = c.hoursWindow;
    const keep = (c.status === "ACTIVE" || (c.status === "PAUSED" && w?.pausedAt)) && qualifies(c);
    if (!keep) {
      if (w && !w.retire) await prisma.hoursWindow.update({ where: { id: w.id }, data: { retire: true } });
      continue;
    }
    const cells = cellsOf(await prisma.hourlyStat.findMany({ where: { campaignId: c.id } }));
    const d = decideWindow(w && !w.retire ? { from: w.from, to: w.to } : null, cells, days.get(c.id) ?? 0);
    if (d.action === "retire" && w) await prisma.hoursWindow.update({ where: { id: w.id }, data: { retire: true } });
    if (d.action !== "set") continue;
    const r = d.rec;
    const detail = { pctMore: r.pctMore, spendShare: r.spendShare, conversionShare: r.conversionShare, savedPerWeek: r.savedPerWeek, average: r.average } as Prisma.InputJsonValue;
    const today = localDay(c.adAccount.timezone, now);
    if (w) await prisma.hoursWindow.update({ where: { id: w.id }, data: { from: r.from, to: r.to, detail, decidedAt: now, retire: false } });
    else await prisma.hoursWindow.create({ data: { workspaceId, campaignId: c.id, from: r.from, to: r.to, detail, decidedAt: now, probeDay: today } });
    set++;
    const range = `${hh(r.from)}–${hh(r.to)}`;
    const why = r.pctMore >= 999 ? "brought no conversions for their spend" : `cost ${r.pctMore}% more per conversion than average`;
    told.push({
      key: `hours-window:${c.id}:${r.from}-${r.to}`,
      clientId: c.adAccount.clientId,
      line: `<strong>${escapeHtml(c.name)}</strong> will be switched off ${range} every day (${escapeHtml(c.adAccount.timezone ?? "UTC")}): those hours ${why} over the last 45 days${r.savedPerWeek >= 1 ? `, about ${money(r.savedPerWeek, c.adAccount.currency)} a week` : ""}.`,
    });
  }
  if (told.length) {
    await notifyMembersMany(workspaceId, (m) => m.role === "OWNER" || m.role === "MEDIA_BUYER", "SAFETY", told, (n) => (n === 1 ? "Autopilot set smart hours for a campaign" : `Autopilot set smart hours for ${n} campaigns`), "Autopilot will switch these campaigns off during their costly hours and back on after, so the daily budget goes to the hours that work. Turn Smart hours off on a campaign's Hours tab to stop it:", { label: "Open Automation", path: "/automation" }).catch((err) => console.error("[dayparting] email:", err instanceof Error ? err.message : err));
  }
  return set;
}

/* ── The hourly switch ───────────────────────────────────────────────────── */

type WindowRow = HoursWindow & { campaign: CampaignRow };

async function lastStatusEntry(campaignId: string) {
  return prisma.changeLog.findFirst({ where: { campaignId, action: "campaign.status", revertOfId: null }, orderBy: { createdAt: "desc" } });
}

/** One window this hour. Returns a failure line to email, if any. */
async function stepWindow(w: WindowRow, ws: { ok: boolean }, now: Date): Promise<{ key: string; clientId: string | null; line: string } | null> {
  const c = w.campaign;
  const tz = c.adAccount.timezone;
  const today = localDay(tz, now);
  const hour = hourIn(tz, now);
  const len = hourRange(w.from, w.to).length;
  const eligible = ws.ok && !w.retire && qualifies(c) && c.adAccount.isActive;
  const undoneToday = !w.pausedAt
    ? await prisma.changeLog.findFirst({ where: { campaignId: c.id, actorType: "RULE", action: "campaign.status", undoneAt: { gte: new Date(now.getTime() - 24 * HOUR) }, after: { path: ["rule"], equals: "HOURS" } }, select: { undoneAt: true } })
    : null;
  const skipToday = w.skipDay === today || Boolean(undoneToday && localDay(tz, undoneToday.undoneAt!) === today);
  const move = nextMove({
    eligible,
    inWin: inWindow(hour, w.from, w.to),
    paused: !!w.pausedAt,
    active: c.status === "ACTIVE",
    overdue: !!w.pausedAt && now.getTime() - w.pausedAt.getTime() > (len + 2) * HOUR,
    skipToday,
    probeDue: !w.probeDay || daysBetween(w.probeDay, today) >= PROBE_EVERY_DAYS,
    probeToday: w.probeDay === today,
  });
  const range = `${hh(w.from)}–${hh(w.to)}`;
  const log = { workspaceId: w.workspaceId, campaignId: c.id, campaignName: c.name, clientId: c.adAccount.clientId, actorType: "RULE" as const, platformPushed: true, action: "campaign.status" };

  if (move === "probe") {
    await prisma.hoursWindow.update({ where: { id: w.id }, data: { probeDay: today } });
  } else if (move === "release") {
    // Someone (or something) switched it on during the window: theirs for the rest of the day.
    await prisma.hoursWindow.update({ where: { id: w.id }, data: { pausedAt: null, skipDay: today } });
  } else if (skipToday && w.skipDay !== today && !w.pausedAt) {
    await prisma.hoursWindow.update({ where: { id: w.id }, data: { skipDay: today } });
  } else if (move === "pause") {
    await setStatus(c, "PAUSED");
    await changeLog.record({ ...log, before: { status: "ACTIVE" }, after: { status: "PAUSED", rule: "HOURS", from: w.from, to: w.to, day: today }, note: `(smart hours, Autopilot: off ${range})` });
    await prisma.hoursWindow.update({ where: { id: w.id }, data: { pausedAt: now, alertedAt: null } });
  } else if (move === "resume") {
    const last = await lastStatusEntry(c.id);
    const a = (last?.after ?? {}) as Record<string, unknown>;
    const ours = c.status === "PAUSED" && last?.actorType === "RULE" && a.rule === "HOURS" && a.status === "PAUSED" && !last.undoneAt;
    if (ours) {
      try {
        await setStatus(c, "ACTIVE");
      } catch (err) {
        console.error(`[dayparting] switch on ${c.id}:`, err instanceof Error ? err.message : err);
        // Keep tracking it (next hour tries again); tell the team once it's late.
        if (now.getTime() - w.pausedAt!.getTime() > (len + 3) * HOUR && !w.alertedAt) {
          await prisma.hoursWindow.update({ where: { id: w.id }, data: { alertedAt: now } });
          return { key: `hours-stuck:${w.id}:${w.pausedAt!.toISOString()}`, clientId: c.adAccount.clientId, line: `<strong>${escapeHtml(c.name)}</strong> should have been switched back on at ${hh(w.to)} but ${platformName(c.platform)} refused. It's still off; Advertix keeps trying every hour. Switch it on in Advertix or ${c.platform === "TIKTOK" ? "TikTok Ads Manager" : "Ads Manager"} if it doesn't recover.` };
        }
        return null;
      }
      await changeLog.record({ ...log, before: { status: "PAUSED" }, after: { status: "ACTIVE", rule: "HOURS", resumed: true, from: w.from, to: w.to, day: today }, note: `(smart hours, Autopilot: on after ${range})` });
    }
    // Not ours any more (someone or another rule changed it): leave it as it is.
    if (w.retire) await prisma.hoursWindow.delete({ where: { id: w.id } });
    else await prisma.hoursWindow.update({ where: { id: w.id }, data: { pausedAt: null } });
  } else if (!w.pausedAt && w.retire) {
    await prisma.hoursWindow.delete({ where: { id: w.id } });
  }
  return null;
}

let running = false;

/** Every hour, on the hour: switch campaigns off and on (the "smart-hours-switch" job, or the timer). */
export async function daypartTick(now = new Date()) {
  if (running) return;
  running = true;
  try {
    const windows = (await prisma.hoursWindow.findMany({
      include: { campaign: { include: { hoursWindow: true, adAccount: { include: { client: { select: { name: true, autopilot: true, askFirst: true } } } } } } },
    })) as unknown as WindowRow[];
    if (!windows.length) return;
    const locked = new Set(await lockedWorkspaceIds(now));
    const wsIds = [...new Set(windows.map((w) => w.workspaceId))];
    const wss = await prisma.workspace.findMany({ where: { id: { in: wsIds } }, select: { id: true, automationPaused: true, ...BILLING_SELECT } });
    const ok = new Map(wss.map((w) => [w.id, !locked.has(w.id) && !w.automationPaused && hasFeature(w, "automation", now)]));
    const failures = new Map<string, { key: string; clientId: string | null; line: string }[]>();
    for (const w of windows) {
      try {
        const f = await stepWindow(w, { ok: ok.get(w.workspaceId) ?? false }, now);
        if (f) failures.set(w.workspaceId, [...(failures.get(w.workspaceId) ?? []), f]);
      } catch (err) {
        console.error(`[dayparting] window ${w.id}:`, err instanceof Error ? err.message : err);
      }
    }
    for (const [workspaceId, items] of failures) {
      await notifyMembersMany(workspaceId, (m) => m.role === "OWNER" || m.role === "MEDIA_BUYER", "SAFETY", items, () => "A campaign didn't switch back on", "Smart hours couldn't switch these campaigns back on:", { label: "Open Campaigns", path: "/campaigns" }).catch((err) =>
        console.error("[dayparting] email:", err instanceof Error ? err.message : err)
      );
    }
    await weeklySummaries(windows, now).catch((err) => console.error("[dayparting] weekly:", err instanceof Error ? err.message : err));
  } finally {
    running = false;
  }
}

/** Monday mornings (UTC): one email per workspace with each campaign's hours off and the estimated saving. */
async function weeklySummaries(windows: WindowRow[], now: Date) {
  if (now.getUTCDay() !== 1 || now.getUTCHours() < 6) return;
  const week = (() => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
    const y = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return `${d.getUTCFullYear()}-W${String(Math.ceil(((d.getTime() - y.getTime()) / DAY + 1) / 7)).padStart(2, "0")}`;
  })();
  const by = new Map<string, WindowRow[]>();
  for (const w of windows) if (!w.retire) by.set(w.workspaceId, [...(by.get(w.workspaceId) ?? []), w]);
  for (const [workspaceId, list] of by) {
    const since = new Date(now.getTime() - 7 * DAY);
    const items = [];
    for (const w of list) {
      const offs = await prisma.changeLog.count({ where: { campaignId: w.campaignId, actorType: "RULE", action: "campaign.status", createdAt: { gte: since }, undoneAt: null, after: { path: ["rule"], equals: "HOURS" } } });
      const days = Math.ceil(offs / 2);
      if (!days) continue;
      const saved = Number(((w.detail ?? {}) as Record<string, unknown>).savedPerWeek) || 0;
      items.push({
        key: `hours-week:${week}:${w.campaignId}`,
        clientId: w.campaign.adAccount.clientId,
        line: `<strong>${escapeHtml(w.campaign.name)}</strong>: off ${hh(w.from)}–${hh(w.to)} on ${days} day${days === 1 ? "" : "s"}${saved >= 1 ? `, about ${money((saved * Math.min(7, days)) / 7, w.campaign.adAccount.currency)} kept out of costly hours` : ""}`,
      });
    }
    await notifyMembersMany(workspaceId, (m) => m.role === "OWNER" || m.role === "MEDIA_BUYER", "SAFETY", items, () => "Smart hours this week", "Autopilot kept these campaigns out of their costly hours over the last 7 days:", { label: "Open Automation", path: "/automation" });
  }
}

let handle: NodeJS.Timeout | null = null;
/** Fallback timer: a minute past every hour. Disable with SMART_HOURS_SWITCH_ENABLED=false. */
export function startDaypartScheduler() {
  if ((process.env.SMART_HOURS_SWITCH_ENABLED ?? "true").toLowerCase() === "false" || handle) return;
  const next = 60_000 - (Date.now() % HOUR) + HOUR;
  setTimeout(() => {
    void daypartTick();
    handle = setInterval(() => void daypartTick(), HOUR);
  }, next % HOUR || HOUR);
  console.log("[dayparting] smart hours switch scheduled hourly");
}

/** For the Hours tab and the Automation page. */
export async function windowFor(campaignId: string) {
  return prisma.hoursWindow.findUnique({ where: { campaignId } });
}
export const _test = { stepWindow };
