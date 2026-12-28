import type { Campaign } from "@/lib/api";

/**
 * A campaign's dates in words, the same on the list, the header, the details
 * card and Settings: "24 Dec → no end date", "Ends in 3 days", "Ended 28 Dec".
 * Dates are calendar days (stored as UTC midnight), compared with today on the
 * person's own clock.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Today as YYYY-MM-DD on this device's clock. */
export function todayYmd(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** "2026-12-24…" → "24 Dec" (with the year when it isn't this year). */
export function dateWord(iso: string, today = todayYmd()): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}${String(y) !== today.slice(0, 4) ? ` ${y}` : ""}`;
}

/** Whole days from `a` to `b` (YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  const t = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((t(b.slice(0, 10)) - t(a.slice(0, 10))) / 86_400_000);
}

/** Results period on the Overview: a number of days, or the whole campaign. */
export type Range = 7 | 30 | 90 | "all";

export type ScheduleTone = "neutral" | "pos" | "warn" | "neg";
export type Schedule = {
  /** "24 Dec → 31 Dec", "From 24 Dec, no end date", "No dates set". */
  range: string;
  /** What that means today: "Ends in 3 days", "Ended 28 Dec", "Starts tomorrow"… or null. */
  note: string | null;
  tone: ScheduleTone;
  start: string | null;
  end: string | null;
};

type Dated = Pick<Campaign, "status" | "startDate" | "endDate" | "publishedAt">;

export function scheduleOf(c: Dated, today = todayYmd()): Schedule {
  // A published campaign without a start date started when it was published.
  const start = (c.startDate ?? (c.status !== "DRAFT" ? c.publishedAt : null))?.slice(0, 10) ?? null;
  const end = c.endDate?.slice(0, 10) ?? null;
  const w = (s: string) => dateWord(s, today);
  const range = start && end ? `${w(start)} → ${w(end)}` : start ? `From ${w(start)}, no end date` : end ? `Until ${w(end)}` : "No dates set";
  const out = (note: string | null, tone: ScheduleTone = "neutral"): Schedule => ({ range, note, tone, start, end });
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

  if (c.status === "DRAFT") {
    if (end && end < today) return out("The end date has passed. Set new dates before publishing.", "neg");
    if (start && start < today) return out("Starts when it's published (the start date has passed).", "warn");
    if (start && start > today) return out(`Starts ${daysBetween(today, start) === 1 ? "tomorrow" : `in ${plural(daysBetween(today, start), "day")}`} once published`);
    return out(end ? null : "Runs until you stop it");
  }
  if (c.status === "ENDED") return out(end && end <= today ? `Ended ${w(end)}` : "Ended", "neutral");
  if (start && start > today) {
    const n = daysBetween(today, start);
    return out(n === 1 ? "Starts tomorrow" : `Starts in ${plural(n, "day")}`, "pos");
  }
  if (!end) return out("Runs until you stop it");
  if (end < today) return out(`Ended ${w(end)}`, "neutral");
  const left = daysBetween(today, end);
  if (left === 0) return out("Ends today", "warn");
  if (left <= 7) return out(`Ends in ${plural(left, "day")}`, "warn");
  return out(`Ends ${w(end)}`);
}

/** Days since the campaign started (for "whole campaign" results), at least 1, at most 365. */
export function daysRunning(c: Pick<Campaign, "startDate" | "publishedAt" | "createdAt">, today = todayYmd()): number {
  const from = (c.startDate ?? c.publishedAt ?? c.createdAt).slice(0, 10);
  return Math.min(365, Math.max(1, daysBetween(from, today) + 1));
}
