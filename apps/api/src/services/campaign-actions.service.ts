/**
 * Campaign actions that Advertix performs on the ad platform on the user's
 * behalf (plan B2): change a daily budget, pause / resume. Used by suggestion
 * Apply and Undo. Same rules as PUT /campaigns/:id — push to the platform
 * first and only then write locally, so our row never claims a change the
 * platform rejected.
 *
 * Meta and TikTok (phase 2): Google and LinkedIn are read-only syncs.
 */

import { Prisma, type Ad, type AdAccount, type AdSet, type Campaign, type Platform } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { metaService, type MetaScheduleBlock } from "./meta.service";
import { friendlyMetaError, isMetaError } from "../lib/meta-errors";
import { noteMetaWrite } from "./meta-security.service";
import { tiktokService, type TikTokLevel } from "./tiktok.service";
import { decryptToken } from "../lib/crypto";
import { ALL_HOURS, blocksFromDayparting, tiktokDayparting } from "../lib/schedule-grid";
import { tiktokFromAudience, tiktokTargetingBody, type TikTokTargeting } from "../lib/tiktok-audience";
import { metaEndTime, metaStartTime, tiktokSchedule } from "../lib/schedule-time";

export type CampaignWithAccount = Campaign & { adAccount: AdAccount };

/** Error with an HTTP status; the error handler passes `status` through. */
export class ActionError extends Error {
  constructor(
    public status: number,
    message: string,
    public detail?: string
  ) {
    super(message);
    this.name = "ActionError";
  }
}

const PLATFORM_NAME: Record<string, string> = { META: "Meta", TIKTOK: "TikTok", GOOGLE: "Google Ads", LINKEDIN: "LinkedIn" };
/** The platform in words: "Meta", "TikTok". */
export const platformName = (p: string) => PLATFORM_NAME[p] ?? p;
/** Platforms Advertix makes changes on; the rest are read-only syncs. */
export const canChange = (platform: string) => platform === "META" || platform === "TIKTOK";
/** Platforms rules, Autopilot and smart hours act on (the same ones). */
export const AUTOMATION_PLATFORMS: Platform[] = ["META", "TIKTOK"];
/** What the platform calls an ad set. */
const setWord = (c: { platform: string }) => (c.platform === "TIKTOK" ? "ad group" : "ad set");

/** Why Advertix can't change this campaign's status on the platform, or null if it can. */
export function statusBlocker(c: CampaignWithAccount): string | null {
  if (!canChange(c.platform)) return "Advertix can change campaigns on Meta and TikTok only for now.";
  if (!c.externalId) return `This campaign isn't live on ${platformName(c.platform)} yet.`;
  if (!c.adAccount.isActive) return "The ad account is disconnected. Reconnect it in Connections.";
  return null;
}

/* ── TikTok ──────────────────────────────────────────────────────────── */

/** An Upgraded Smart+ campaign (sync notes them): its changes go to /smart_plus/. */
export function isSmartPlus(c: CampaignWithAccount): boolean {
  const m = c.adAccount.metadata;
  if (!c.externalId || !m || typeof m !== "object" || Array.isArray(m)) return false;
  const ids = (m as Record<string, unknown>).tiktokSmartPlus;
  return Array.isArray(ids) && ids.includes(c.externalId);
}

/** A TikTok refusal in plain words. Nothing changed on TikTok when it refuses. */
export function tiktokError(err: unknown): ActionError {
  const raw = err instanceof Error ? err.message : String(err);
  if (/\(code: NETWORK\)/.test(raw)) return new ActionError(502, "TikTok didn't respond. Nothing was changed, so it's safe to try again.", raw);
  const said = raw.replace(/^TikTok API:\s*/, "").replace(/\s*\((code|status): [^)]*\)\s*$/, "").trim().replace(/\.$/, "");
  if (/access.?token|authori[sz]/i.test(said)) return new ActionError(409, "Advertix lost access to this TikTok account. Reconnect it in Connections.", raw);
  if (/too many|too frequent|rate.?limit|\bqps\b/i.test(said)) return new ActionError(502, "TikTok is busy right now. Nothing was changed. Try again in a minute.", raw);
  return new ActionError(400, `TikTok didn't accept this change: ${said || "it gave no reason"}. Nothing was changed.`, raw);
}

type TikTokCall = (token: string, advertiserId: string, smartPlus: boolean) => Promise<void>;

/** One change on TikTok for this campaign's advertiser. */
async function onTikTok(c: CampaignWithAccount, what: string, call: TikTokCall): Promise<void> {
  try {
    await call(decryptToken(c.adAccount.accessToken), c.adAccount.accountId, isSmartPlus(c));
  } catch (err) {
    const e = tiktokError(err);
    console.error(`[campaign-actions] TikTok ${what} failed: ${e.detail ?? e.message}`);
    throw e;
  }
}

const tiktokSwitch = (status: "ACTIVE" | "PAUSED") => (status === "ACTIVE" ? "ENABLE" : "DISABLE");
const switchOn = (c: CampaignWithAccount, level: TikTokLevel, id: string, status: "ACTIVE" | "PAUSED") =>
  onTikTok(c, `${level} ${id} → ${status}`, (t, adv, sp) => tiktokService.setStatus(t, adv, level, id, tiktokSwitch(status), sp));

/**
 * A campaign edit on TikTok (PUT /campaigns/:id): name and budget on the
 * campaign, dates on its ad group, then the switch. Our row is written after.
 */
export async function editOnTikTok(
  c: CampaignWithAccount,
  e: { name?: string; budget?: number; status?: "ACTIVE" | "PAUSED"; schedule?: { adGroupId: string; start: string; end: string | null } }
): Promise<void> {
  await onTikTok(c, `edit ${c.id}`, async (t, adv, sp) => {
    // Published from Advertix → the budget is on the ad group we made (the campaign has none).
    const groupBudget = e.budget !== undefined && Boolean(c.externalAdSetId);
    if (e.name !== undefined || (e.budget !== undefined && !groupBudget)) {
      await tiktokService.updateCampaign(t, adv, c.externalId!, { name: e.name, budget: groupBudget ? undefined : e.budget }, sp);
    }
    if (groupBudget) await tiktokService.updateAdGroup(t, adv, c.externalAdSetId!, { budget: e.budget }, sp);
    if (e.schedule) await tiktokService.updateAdGroup(t, adv, e.schedule.adGroupId, { schedule: { start: e.schedule.start, end: e.schedule.end } }, sp);
    if (e.status) await tiktokService.setStatus(t, adv, "campaign", c.externalId!, tiktokSwitch(e.status), sp);
  });
  if (e.budget !== undefined && c.externalAdSetId) await keepAdGroupBudget(c, e.budget);
  if (e.status) await cascadeSwitch(c, e.status);
}

/**
 * Who a TikTok campaign reaches (a saved audience from Command or the
 * campaign page, or Undo): its one ad group's countries, ages and gender.
 * Returns the targeting written, in our terms, and the ad group it went to.
 * A Smart+ campaign made in TikTok keeps its own targeting (set in TikTok Ads
 * Manager); one published from Advertix (Sales, Leads) has only countries,
 * ages and gender, so those can change.
 */
export async function tiktokAudienceTarget(c: CampaignWithAccount): Promise<{ adSetId: string } | { blocker: string }> {
  if (isSmartPlus(c) && !c.publishedAt) return { blocker: "Smart+ campaigns pick their own audience. Change it in TikTok Ads Manager." };
  return datesAdSet(c, "audience");
}

export async function setTikTokAudience(c: CampaignWithAccount, adGroupId: string, targeting: unknown): Promise<TikTokTargeting> {
  const { targeting: t, unknownCountries } = tiktokFromAudience(targeting);
  if (unknownCountries.length) throw new ActionError(409, `Advertix can't target ${unknownCountries.join(", ")} on TikTok yet.`);
  if (!t.locationIds.length) throw new ActionError(409, "This audience has no country TikTok can use. Add a country to it first.");
  await onTikTok(c, `audience ${c.id}`, (tok, adv, sp) => tiktokService.setAdGroupTargeting(tok, adv, adGroupId, tiktokTargetingBody(t), sp));
  await prisma.adSet.updateMany({ where: { campaignId: c.id, externalId: adGroupId }, data: { targeting: t as unknown as Prisma.InputJsonValue } });
  return t;
}

/** Keep the published ad group's row in step with a budget change. */
async function keepAdGroupBudget(c: CampaignWithAccount, amount: number): Promise<void> {
  const d = new Prisma.Decimal(amount.toFixed(2));
  await prisma.adSet.updateMany({
    where: { campaignId: c.id, externalId: c.externalAdSetId! },
    data: c.budgetType === "LIFETIME" ? { lifetimeBudget: d } : { dailyBudget: d },
  });
}

/** Turn the campaign on or off on TikTok (its ad groups and ads keep their own switches). */
export async function setTikTokCampaignStatus(c: CampaignWithAccount, status: "ACTIVE" | "PAUSED"): Promise<void> {
  await switchOn(c, "campaign", c.externalId!, status);
  await cascadeSwitch(c, status);
}

/**
 * How the campaign's ad groups and ads deliver now, until the next sync says
 * exactly: off with the campaign, or back on with it (an ad under an ad group
 * that's off stays off). Their own switches don't change.
 */
async function cascadeSwitch(c: CampaignWithAccount, status: "ACTIVE" | "PAUSED"): Promise<void> {
  if (status === "PAUSED") {
    await prisma.adSet.updateMany({ where: { campaignId: c.id, status: "ACTIVE" }, data: { status: "PAUSED", effectiveStatus: "CAMPAIGN_PAUSED" } });
    await prisma.ad.updateMany({ where: { campaignId: c.id, status: "ACTIVE" }, data: { status: "PAUSED", effectiveStatus: "CAMPAIGN_PAUSED" } });
    return;
  }
  await prisma.adSet.updateMany({ where: { campaignId: c.id, effectiveStatus: "CAMPAIGN_PAUSED" }, data: { status: "ACTIVE", effectiveStatus: "ACTIVE" } });
  await prisma.ad.updateMany({ where: { campaignId: c.id, effectiveStatus: "CAMPAIGN_PAUSED", adSet: { status: "ACTIVE" } }, data: { status: "ACTIVE", effectiveStatus: "ACTIVE" } });
  await prisma.ad.updateMany({ where: { campaignId: c.id, effectiveStatus: "CAMPAIGN_PAUSED" }, data: { effectiveStatus: "ADSET_PAUSED" } });
}

/** Delete the campaign on TikTok (its ad groups and ads go with it). */
export const deleteOnTikTok = (c: CampaignWithAccount) =>
  onTikTok(c, `delete ${c.id}`, (t, adv, sp) => tiktokService.setStatus(t, adv, "campaign", c.externalId!, "DELETE", sp));

/** Why Advertix can't change this campaign's daily budget on the platform, or null if it can. */
export function budgetBlocker(c: CampaignWithAccount): string | null {
  const s = statusBlocker(c);
  if (s) return s;
  if (c.budgetType !== "DAILY") return "Only daily budgets can be changed from Advertix.";
  // Published from Advertix → the budget is on the ad set we created. Synced
  // with a campaign budget (CBO) → we stored it, so it's on the campaign.
  // Otherwise each ad set has its own budget (Ad sets tab).
  if (!c.externalAdSetId && !(Number(c.budget) > 0)) {
    return `This campaign's budget is set on its ${setWord(c)}s. Change it per ${setWord(c)} in the Ad sets tab.`;
  }
  return null;
}

/**
 * The Meta ad set that holds this campaign's dates (a Meta campaign's start
 * and end come from its ad sets). Published from Advertix → the one we made.
 * Synced from Ads Manager → its only ad set; with several, each has its own
 * dates (and audience), so there's no single change to make.
 */
export async function datesAdSet(c: CampaignWithAccount, what: "dates" | "audience" | "ads" = "dates"): Promise<{ adSetId: string } | { blocker: string }> {
  const s = statusBlocker(c);
  if (s) return { blocker: s };
  if (c.externalAdSetId) return { adSetId: c.externalAdSetId };
  const sets = await prisma.adSet.findMany({
    // Not "NOT in": that would also skip rows with no delivery state yet.
    where: { campaignId: c.id, OR: [{ effectiveStatus: null }, { effectiveStatus: { notIn: ["DELETED", "ARCHIVED"] } }] },
    select: { externalId: true },
    take: 2,
  });
  if (sets.length === 1) return { adSetId: sets[0].externalId };
  const word = setWord(c);
  const where = `${platformName(c.platform)} Ads Manager`;
  if (!sets.length) return { blocker: `Advertix hasn't loaded this campaign's ${word} yet. Sync the account (Connections → Sync now) and try again.` };
  return { blocker: what === "ads" ? `This campaign has several ${word}s. Add the ad to the one you want in ${where}.` : `This campaign has several ${word}s, each with its own ${what}. Change them per ${word} in ${where}.` };
}

function platformError(err: unknown): ActionError {
  if (isMetaError(err)) {
    const f = friendlyMetaError(err);
    return new ActionError(f.status, f.message, f.detail);
  }
  return new ActionError(
    502,
    "Couldn't make this change on Meta. Nothing was changed.",
    err instanceof Error ? err.message : String(err)
  );
}

export async function setDailyBudget(c: CampaignWithAccount, amount: number): Promise<void> {
  const blocker = budgetBlocker(c);
  if (blocker) throw new ActionError(409, blocker);
  if (!Number.isFinite(amount) || amount <= 0) throw new ActionError(400, "Budget must be a positive number.");
  const min = c.adAccount.minDailyBudget;
  if (min && amount < min) {
    throw new ActionError(400, `${platformName(c.platform)}'s minimum daily budget for this account is ${min}.`);
  }

  if (c.platform === "TIKTOK") {
    await onTikTok(c, `budget ${c.id} → ${amount}`, (t, adv, sp) =>
      c.externalAdSetId ? tiktokService.updateAdGroup(t, adv, c.externalAdSetId, { budget: amount }, sp) : tiktokService.updateCampaign(t, adv, c.externalId!, { budget: amount }, sp)
    );
    await prisma.campaign.update({ where: { id: c.id }, data: { budget: new Prisma.Decimal(amount.toFixed(2)) } });
    if (c.externalAdSetId) await keepAdGroupBudget(c, amount);
    return;
  }
  const token = metaService.decryptToken(c.adAccount.accessToken);
  try {
    if (c.externalAdSetId) {
      await metaService.updateAdSet(token, c.externalAdSetId, { dailyBudget: amount });
    } else {
      await metaService.updateCampaign(token, c.externalId!, { dailyBudget: amount });
    }
  } catch (err) {
    const e = platformError(err);
    await noteMetaWrite(c.adAccount, err);
    console.error(`[campaign-actions] budget ${c.id} → ${amount} failed: ${e.detail ?? e.message}`);
    throw e;
  }
  // A write that worked clears an earlier Meta security-check flag.
  await noteMetaWrite(c.adAccount, null);

  await prisma.campaign.update({
    where: { id: c.id },
    data: { budget: new Prisma.Decimal(amount.toFixed(2)) },
  });
  // Keep the synced ad set row in step (B4).
  if (c.externalAdSetId) {
    await prisma.adSet.updateMany({ where: { campaignId: c.id, externalId: c.externalAdSetId }, data: { dailyBudget: new Prisma.Decimal(amount.toFixed(2)) } });
  }
}

/**
 * The smallest daily budget automation (rules, Autopilot) may cut to. Meta:
 * the account's minimum. TikTok in US dollars: $20 on an ad group (where
 * Advertix-published campaigns keep their budget), $50 on a campaign budget.
 */
export function automationBudgetFloor(c: CampaignWithAccount, onAdGroup: boolean): number {
  const min = c.adAccount.minDailyBudget ?? 0;
  if (c.platform !== "TIKTOK" || (c.adAccount.currency ?? "USD").toUpperCase() !== "USD") return min;
  return Math.max(min, onAdGroup || c.externalAdSetId ? 20 : 50);
}

/**
 * Why Advertix can't set this campaign's hours (smart hours, C7), or null if
 * it can. Meta: an hour schedule needs a lifetime budget. TikTok: dayparting
 * on the campaign's ad group, any budget.
 */
export function scheduleBlocker(c: CampaignWithAccount): string | null {
  const s = statusBlocker(c);
  if (s) return s;
  if (c.platform === "TIKTOK") {
    return c.externalAdSetId ? null : "This campaign wasn't published from Advertix, so set its hours on each ad group in TikTok Ads Manager (Dayparting).";
  }
  if (c.platform !== "META") return "Smart hours works on Meta and TikTok campaigns for now.";
  if (!c.externalAdSetId) return "This campaign wasn't published from Advertix, so set its hours on each ad set in Ads Manager.";
  if (c.budgetType !== "LIFETIME") return "Meta allows hour schedules only on a total (lifetime) budget.";
  return null;
}

/** The hours our single ad set runs in (no blocks = around the clock). */
export async function getAdSchedule(c: CampaignWithAccount): Promise<MetaScheduleBlock[]> {
  const blocker = scheduleBlocker(c);
  if (blocker) throw new ActionError(409, blocker);
  if (c.platform === "TIKTOK") {
    let parting: string | undefined;
    let found = false;
    await onTikTok(c, `read hours ${c.id}`, async (t, adv, sp) => {
      const g = await tiktokService.getAdGroup(t, adv, c.externalAdSetId!, sp);
      found = !!g;
      parting = g?.dayparting;
    });
    if (!found) throw new ActionError(409, "TikTok doesn't have this campaign's ad group any more. Sync the account and try again.");
    return blocksFromDayparting(parting);
  }
  try {
    return (await metaService.getAdSetSchedule(metaService.decryptToken(c.adAccount.accessToken), c.externalAdSetId!)).schedule;
  } catch (err) {
    throw platformError(err);
  }
}

/** Set the hours our single ad set runs in, on Meta. */
export async function setAdSchedule(c: CampaignWithAccount, schedule: MetaScheduleBlock[]): Promise<void> {
  const blocker = scheduleBlocker(c);
  if (blocker) throw new ActionError(409, blocker);
  if (c.platform === "TIKTOK") {
    // No blocks = around the clock, written out (every half-hour on).
    const parting = tiktokDayparting(schedule.length ? schedule : ALL_HOURS);
    await onTikTok(c, `hours ${c.id}`, (t, adv, sp) => tiktokService.setAdGroupDayparting(t, adv, c.externalAdSetId!, parting, sp));
    return;
  }
  try {
    await metaService.updateAdSet(metaService.decryptToken(c.adAccount.accessToken), c.externalAdSetId!, { schedule });
  } catch (err) {
    const e = platformError(err);
    await noteMetaWrite(c.adAccount, err);
    console.error(`[campaign-actions] schedule ${c.id} failed: ${e.detail ?? e.message}`);
    throw e;
  }
  // A write that worked clears an earlier Meta security-check flag.
  await noteMetaWrite(c.adAccount, null);
}

/**
 * New start / end days (Undo of a schedule change), as PUT /campaigns/:id
 * sends them: on the campaign's ad set (Meta) or ad group (TikTok) first,
 * then locally. A null end means it runs until stopped.
 */
export async function setDates(c: CampaignWithAccount, start: Date | null, end: Date | null): Promise<void> {
  const startChanged = (start?.getTime() ?? null) !== (c.startDate?.getTime() ?? null);
  const endChanged = (end?.getTime() ?? null) !== (c.endDate?.getTime() ?? null);
  if (!startChanged && !endChanged) return;
  if (!end && c.budgetType === "LIFETIME") throw new ActionError(409, "A lifetime budget needs an end date, so this can't go back to none.");
  const d = await datesAdSet(c, "dates");
  if ("blocker" in d) throw new ActionError(409, d.blocker);
  const tz = c.adAccount.timezone;
  if (c.platform === "TIKTOK") {
    const group = await prisma.adSet.findFirst({ where: { campaignId: c.id, externalId: d.adSetId }, select: { startTime: true, endTime: true } });
    const s = tiktokSchedule(startChanged ? start : (group?.startTime ?? c.startDate), endChanged ? end : (group?.endTime ?? null), tz);
    await onTikTok(c, `dates ${c.id}`, (t, adv, sp) => tiktokService.updateAdGroup(t, adv, d.adSetId, { schedule: s }, sp));
    const at = (x: string) => new Date(`${x.replace(" ", "T")}Z`);
    await prisma.adSet.updateMany({
      where: { campaignId: c.id, externalId: d.adSetId },
      data: { ...(startChanged ? { startTime: at(s.start) } : {}), ...(endChanged ? { endTime: s.end ? at(s.end) : null } : {}) },
    });
  } else {
    const token = metaService.decryptToken(c.adAccount.accessToken);
    try {
      await metaService.updateAdSet(token, d.adSetId, {
        ...(startChanged ? { startTime: metaStartTime(start, tz) } : {}),
        // "0" takes the end date off (a daily budget runs on).
        ...(endChanged ? { endTime: metaEndTime(end, tz) ?? "0" } : {}),
      });
    } catch (err) {
      const e = platformError(err);
      await noteMetaWrite(c.adAccount, err);
      console.error(`[campaign-actions] dates ${c.id} failed: ${e.detail ?? e.message}`);
      throw e;
    }
    await noteMetaWrite(c.adAccount, null);
    await prisma.adSet.updateMany({
      where: { campaignId: c.id, externalId: d.adSetId },
      data: { ...(startChanged ? { startTime: start } : {}), ...(endChanged ? { endTime: end } : {}) },
    });
  }
  await prisma.campaign.update({ where: { id: c.id }, data: { ...(startChanged ? { startDate: start } : {}), ...(endChanged ? { endDate: end } : {}) } });
}

/** Rename on Meta (campaign + our single ad set, as PUT /campaigns/:id does), then locally. */
export async function setName(c: CampaignWithAccount, name: string): Promise<void> {
  const blocker = statusBlocker(c);
  if (blocker) throw new ActionError(409, blocker);
  if (c.platform === "TIKTOK") {
    await onTikTok(c, `rename ${c.id}`, (t, adv, sp) => tiktokService.updateCampaign(t, adv, c.externalId!, { name }, sp));
    await prisma.campaign.update({ where: { id: c.id }, data: { name } });
    return;
  }
  const token = metaService.decryptToken(c.adAccount.accessToken);
  try {
    await metaService.updateCampaign(token, c.externalId!, { name });
    if (c.externalAdSetId) await metaService.updateAdSet(token, c.externalAdSetId, { name: `${name} — Ad Set` });
  } catch (err) {
    const e = platformError(err);
    await noteMetaWrite(c.adAccount, err);
    console.error(`[campaign-actions] rename ${c.id} failed: ${e.detail ?? e.message}`);
    throw e;
  }
  // A write that worked clears an earlier Meta security-check flag.
  await noteMetaWrite(c.adAccount, null);
  await prisma.campaign.update({ where: { id: c.id }, data: { name } });
}

export async function setStatus(c: CampaignWithAccount, status: "ACTIVE" | "PAUSED"): Promise<void> {
  const blocker = statusBlocker(c);
  if (blocker) throw new ActionError(409, blocker);

  if (c.platform === "TIKTOK") {
    await setTikTokCampaignStatus(c, status);
    await prisma.campaign.update({ where: { id: c.id }, data: { status } });
    return;
  }
  const token = metaService.decryptToken(c.adAccount.accessToken);
  try {
    await metaService.updateCampaign(token, c.externalId!, { status });
    // Our publishes create one ad set per campaign; keep it in step (mirrors PUT /campaigns/:id).
    if (c.externalAdSetId) await metaService.updateAdSet(token, c.externalAdSetId, { status });
  } catch (err) {
    const e = platformError(err);
    await noteMetaWrite(c.adAccount, err);
    console.error(`[campaign-actions] status ${c.id} → ${status} failed: ${e.detail ?? e.message}`);
    throw e;
  }
  // A write that worked clears an earlier Meta security-check flag.
  await noteMetaWrite(c.adAccount, null);

  await prisma.campaign.update({ where: { id: c.id }, data: { status } });
  if (c.externalAdSetId) {
    await prisma.adSet.updateMany({ where: { campaignId: c.id, externalId: c.externalAdSetId }, data: { status } });
  }
}

/* ── Ad sets and ads (plan B4; TikTok's ad groups are our ad sets) ───── */

/**
 * The ad set's / ad's own on-off switch, which can differ from how it
 * delivers: Meta reports CAMPAIGN_PAUSED / ADSET_PAUSED for one that is on but
 * whose parent is off. Pause / resume and their undo compare against this.
 */
export function ownStatus(row: { status: string; effectiveStatus: string | null }): string {
  if (row.effectiveStatus === "PAUSED") return "PAUSED";
  if (row.effectiveStatus === "ACTIVE" || row.effectiveStatus === "CAMPAIGN_PAUSED" || row.effectiveStatus === "ADSET_PAUSED") return "ACTIVE";
  return row.status;
}

/** Why Advertix can't change this ad set's daily budget, or null if it can. */
export function adSetBudgetBlocker(c: CampaignWithAccount, s: AdSet): string | null {
  const blocker = statusBlocker(c);
  if (blocker) return blocker;
  const word = setWord(c);
  if (s.status === "ENDED") return `This ${word} has ended.`;
  if (s.dailyBudget === null) {
    if (s.lifetimeBudget !== null) return `This ${word} has a lifetime budget. Change it in ${platformName(c.platform)} Ads Manager.`;
    return `This campaign shares one budget across its ${word}s. Change it on the campaign.`;
  }
  return null;
}

/** Why Advertix can't pause / resume this ad set or ad, or null if it can. */
export function childStatusBlocker(c: CampaignWithAccount, row: { status: string }): string | null {
  const blocker = statusBlocker(c);
  if (blocker) return blocker;
  if (row.status === "ENDED") return `It has ended or was deleted on ${platformName(c.platform)}.`;
  if (row.status === "DRAFT") return `${platformName(c.platform)} is still reviewing it, or it needs attention in Ads Manager.`;
  return null;
}

export async function setAdSetStatus(c: CampaignWithAccount, s: AdSet, status: "ACTIVE" | "PAUSED"): Promise<void> {
  const blocker = childStatusBlocker(c, s);
  if (blocker) throw new ActionError(409, blocker);
  if (c.platform === "TIKTOK") await switchOn(c, "adgroup", s.externalId, status);
  else {
    const token = metaService.decryptToken(c.adAccount.accessToken);
    try {
      await metaService.updateAdSet(token, s.externalId, { status });
    } catch (err) {
      const e = platformError(err);
      await noteMetaWrite(c.adAccount, err);
      console.error(`[campaign-actions] ad set ${s.id} → ${status} failed: ${e.detail ?? e.message}`);
      throw e;
    }
    // A write that worked clears an earlier Meta security-check flag.
    await noteMetaWrite(c.adAccount, null);
  }
  // A resumed ad set still doesn't deliver while its campaign is paused.
  const effectiveStatus = status === "ACTIVE" && c.status !== "ACTIVE" ? "CAMPAIGN_PAUSED" : status;
  await prisma.adSet.update({ where: { id: s.id }, data: { status: effectiveStatus === status ? status : "PAUSED", effectiveStatus } });
}

export async function setAdSetDailyBudget(c: CampaignWithAccount, s: AdSet, amount: number): Promise<void> {
  const blocker = adSetBudgetBlocker(c, s);
  if (blocker) throw new ActionError(409, blocker);
  if (!Number.isFinite(amount) || amount <= 0) throw new ActionError(400, "Budget must be a positive number.");
  const min = c.adAccount.minDailyBudget;
  if (min && amount < min) throw new ActionError(400, `${platformName(c.platform)}'s minimum daily budget for this account is ${min}.`);
  if (c.platform === "TIKTOK") {
    await onTikTok(c, `ad group budget ${s.id} → ${amount}`, (t, adv, sp) => tiktokService.updateAdGroup(t, adv, s.externalId, { budget: amount }, sp));
  } else {
    const token = metaService.decryptToken(c.adAccount.accessToken);
    try {
      await metaService.updateAdSet(token, s.externalId, { dailyBudget: amount });
    } catch (err) {
      const e = platformError(err);
      await noteMetaWrite(c.adAccount, err);
      console.error(`[campaign-actions] ad set budget ${s.id} → ${amount} failed: ${e.detail ?? e.message}`);
      throw e;
    }
    // A write that worked clears an earlier Meta security-check flag.
    await noteMetaWrite(c.adAccount, null);
  }
  const value = new Prisma.Decimal(amount.toFixed(2));
  await prisma.adSet.update({ where: { id: s.id }, data: { dailyBudget: value } });
  // Advertix publishes one ad set per campaign and shows its budget as the campaign's.
  if (c.externalAdSetId === s.externalId) await prisma.campaign.update({ where: { id: c.id }, data: { budget: value } });
}

export async function setAdStatus(c: CampaignWithAccount, ad: Ad, status: "ACTIVE" | "PAUSED"): Promise<void> {
  const blocker = childStatusBlocker(c, ad);
  if (blocker) throw new ActionError(409, blocker);
  if (c.platform === "TIKTOK") await switchOn(c, "ad", ad.externalId, status);
  else {
    const token = metaService.decryptToken(c.adAccount.accessToken);
    try {
      await metaService.updateAdStatus(token, ad.externalId, status);
    } catch (err) {
      const e = platformError(err);
      await noteMetaWrite(c.adAccount, err);
      console.error(`[campaign-actions] ad ${ad.id} → ${status} failed: ${e.detail ?? e.message}`);
      throw e;
    }
    // A write that worked clears an earlier Meta security-check flag.
    await noteMetaWrite(c.adAccount, null);
  }
  // A resumed ad still doesn't deliver while its ad set or campaign is off.
  const parent = await prisma.adSet.findUnique({ where: { id: ad.adSetId }, select: { status: true, effectiveStatus: true } });
  const effectiveStatus =
    status !== "ACTIVE" ? status : c.status !== "ACTIVE" ? "CAMPAIGN_PAUSED" : parent && ownStatus(parent) !== "ACTIVE" ? "ADSET_PAUSED" : status;
  await prisma.ad.update({ where: { id: ad.id }, data: { status: effectiveStatus === status ? status : "PAUSED", effectiveStatus } });
}
