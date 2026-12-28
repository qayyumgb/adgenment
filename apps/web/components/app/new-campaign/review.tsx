"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { AlertCircle, Check, CircleDashed, ExternalLink, Info, Loader2, Sparkles } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import type { AdAccount, AnalyticsOverview, MetaPublishCheck, Platform } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { AiMark, ButtonLink, Card, PlatformBadge, type PlatformKey } from "@/components/app/ui";
import { CTA_OPTIONS, DESTINATIONS, buildPublishPayload } from "@/components/app/new-campaign/metaSteps";
import {
  GOALS,
  TIKTOK_AGES,
  TIKTOK_CTAS,
  TIKTOK_PIXEL_EVENTS,
  WIZARD_PLATFORMS,
  budgetFor,
  forecast,
  hasMeta,
  multiPlatform,
  scheduleCheck,
  strength,
  tiktokEvent,
  tiktokPublishes,
  todayStr,
  type Draft,
  type Floors,
  type LaunchMode,
} from "./model";

type Currencies = Partial<Record<Platform, string | null>>;
const platformName = (p: Platform) => WIZARD_PLATFORMS.find((x) => x.id === p)?.name ?? p;

const platformWord = (p: string) => WIZARD_PLATFORMS.find((x) => x.id === p)?.name ?? p;
/** "Meta", "Meta and TikTok". */
const joinWords = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
/** The platforms this draft publishes to from Advertix. */
export const publishTargets = (d: Draft) => d.platforms.filter((p) => (p === "META" ? true : p === "TIKTOK" ? tiktokPublishes(d) : false));
import { StepCard, fieldInput } from "./steps";
import { autoPauseSummary } from "@/components/app/campaign/AutoPauseFields";

const fmtDate = (iso: string) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—");
const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : Math.round(n).toLocaleString("en-US"));

function Row({ label, value, step, onEdit }: { label: string; value: ReactNode; step: number; onEdit: (s: number) => void }) {
  return (
    <div className="flex items-start gap-4 border-t border-line py-3 first:border-t-0">
      <span className="w-32 flex-none text-[13px] text-ink-2">{label}</span>
      <span className="min-w-0 flex-1 text-sm">{value}</span>
      <button type="button" onClick={() => onEdit(step)} className="flex-none text-[13px] font-semibold text-brand hover:text-brand-hover">
        Edit
      </button>
    </div>
  );
}

/** Wizard step that fixes a problem, by the name the server uses. */
export const FIX_STEP: Record<string, number> = { goal: 1, budget: 2, audience: 3, ads: 4 };
const STEP_NAME: Record<number, string> = { 1: "Goal", 2: "Budget", 3: "Audience", 4: "Ads" };
export const fixLabel = (n: number) => `Fix in ${STEP_NAME[n] ?? "the wizard"}`;

export type Preflight = { checking: boolean; result: MetaPublishCheck | null };

/**
 * The Review step asks the server what publishing would hit on the chosen ad
 * account (Page, audiences, pixel, image, overlapping locations), so a problem
 * shows with a Fix button before Publish instead of as a failure after it.
 * A check that can't run never blocks: publish reports the same problems.
 */
export function useMetaPreflight(draft: Draft, enabled: boolean): Preflight {
  const goal = GOALS.find((g) => g.id === draft.goal);
  const accountId = draft.accountIds.META;
  let body: string | null = null;
  if (enabled && accountId && goal) {
    const p = buildPublishPayload(draft.meta);
    body = JSON.stringify({ adAccountId: accountId, objective: goal.value, destination: p.destination, pageId: p.pageId || null, targeting: p.targeting, creative: p.creative });
  }
  const q = useApi((c) => (body ? c.metaPublishCheck(JSON.parse(body)) : Promise.resolve(null)), [body ?? ""], { key: "meta-publish-check" });
  return { checking: !!body && q.loading, result: body && !q.error ? q.data : null };
}

function PreflightPanel({ preflight, onEdit }: { preflight: Preflight; onEdit: (s: number) => void }) {
  const { checking, result } = preflight;
  if (checking) {
    return (
      <p className="flex items-center gap-2 text-[13px] text-ink-2">
        <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Checking everything with Meta…
      </p>
    );
  }
  if (!result) return null;
  const n = result.merged.length;
  return (
    <>
      {result.securityCheck && (
        <div role="alert" className="rounded-card border border-l-4 border-neg/30 border-l-neg bg-neg-soft p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <AlertCircle size={18} className="flex-none text-neg" aria-hidden="true" />
            Meta asked for a security check on this ad account
          </p>
          <p className="mt-1.5 pl-[26px] text-[13px] text-ink-2">
            Since {new Date(result.securityCheck.since).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, Meta has refused new ads here until the person who connected the account confirms it&apos;s them in Ads Manager (&ldquo;Authenticate your account&rdquo;). If that&apos;s done, publish as usual; if not, publishing will fail.
          </p>
          <a href={result.securityCheck.url} target="_blank" rel="noopener noreferrer" className="mt-2 ml-[26px] inline-flex items-center gap-1 text-[13px] font-semibold text-brand no-underline hover:text-brand-hover">
            Open Ads Manager <ExternalLink size={12} aria-hidden="true" />
          </a>
        </div>
      )}
      {result.issues.length > 0 && (
        <div role="alert" className="rounded-card border border-l-4 border-warn/30 border-l-warn bg-warn-soft p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <AlertCircle size={18} className="flex-none text-warn" aria-hidden="true" />
            {result.issues.length === 1 ? "One thing to fix before publishing" : `${result.issues.length} things to fix before publishing`}
          </p>
          <ul className="mt-2 flex flex-col gap-2 pl-[26px]">
            {result.issues.map((i, k) => {
              const to = FIX_STEP[i.step] ?? 4;
              return (
                <li key={k} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-2">
                  <span className="min-w-0 flex-1">{i.message}</span>
                  <button type="button" onClick={() => onEdit(to)} className="flex-none font-semibold text-brand hover:text-brand-hover">
                    {fixLabel(to)}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {n > 0 && (
        <p className="flex items-start gap-2 rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
          <Info size={15} className="mt-0.5 flex-none" aria-hidden="true" />
          <span>
            {result.merged.join(", ")} {n === 1 ? "is" : "are"} already covered by a wider location you picked, so {n === 1 ? "it's" : "they're"} left out at publish. Same people, and Meta accepts it.
          </span>
        </p>
      )}
    </>
  );
}

/* ── 5 · Review & launch ────────────────────────────────────────────────── */

export function ReviewStep({
  draft,
  patch,
  onEdit,
  accounts,
  minDailyBudget,
  currency,
  currencies,
  preflight,
}: {
  draft: Draft;
  patch: (p: Partial<Draft>) => void;
  onEdit: (step: number) => void;
  accounts: AdAccount[];
  minDailyBudget: Floors;
  currency: string | null;
  /** Each platform's account currency (several platforms each spend their own budget). */
  currencies: Currencies;
  /** The server's pre-publish check (Meta, not draft). */
  preflight: Preflight;
}) {
  const s = scheduleCheck(draft, minDailyBudget);
  const goal = GOALS.find((g) => g.id === draft.goal);
  const m = draft.meta;
  const meta = hasMeta(draft);
  const tiktok = tiktokPublishes(draft);
  const t = draft.tiktok;
  const targets = publishTargets(draft);
  const publishing = targets.length > 0;
  const on = joinWords(targets.map(platformWord));
  const others = draft.platforms.filter((p) => !targets.includes(p));
  const asset = m.creativeType === "CAROUSEL" && m.carouselCards.length >= 2 ? `Carousel · ${m.carouselCards.length} cards` : m.videoId || m.videoUrl ? "Video" : m.imageHash || m.imageUrl ? "Image" : "—";
  const geo = [...m.countries, ...m.cities.map((c) => c.name)];
  const future = draft.startDate > todayStr();
  const launchOpts: { id: LaunchMode; label: string; sub: string }[] = [
    {
      id: "paused",
      label: "Publish paused",
      sub: future ? `Created on ${on}, but it won't start on ${fmtDate(draft.startDate)} until you turn it on.` : `Created on ${on}, nothing spends until you start it. Recommended.`,
    },
    {
      id: "start",
      label: future ? `Publish and start on ${fmtDate(draft.startDate)}` : "Publish and start now",
      sub: targets.length > 1 ? "Delivery begins after each platform's review, usually within an hour." : `Delivery begins after ${on}'s review, usually within an hour.`,
    },
    { id: "draft", label: "Save as draft", sub: "Saved in Advertix only. Publish it later from the campaign." },
  ];

  return (
    <div className="flex flex-col gap-4">
      {meta && draft.launch !== "draft" && <PreflightPanel preflight={preflight} onEdit={onEdit} />}
      <StepCard title="Review and launch" sub="Check everything once more. You can change budget and status any time after publishing.">
        <div>
          <Row label="Goal" step={1} onEdit={onEdit} value={goal?.name ?? "—"} />
          <div className="flex items-center gap-4 border-t border-line py-3">
            <label htmlFor="review-name" className="w-32 flex-none text-[13px] text-ink-2">
              Name
            </label>
            <input id="review-name" value={draft.name} maxLength={200} onChange={(e) => patch({ name: e.target.value, nameTouched: true })} className={cn(fieldInput, "h-9 flex-1")} />
          </div>
          <Row
            label="Platforms"
            step={2}
            onEdit={onEdit}
            value={
              <span className="flex flex-wrap gap-2">
                {draft.platforms.map((p) => (
                  <span key={p} className="inline-flex items-center gap-1.5">
                    <PlatformBadge platform={p as PlatformKey} size={20} />
                    {WIZARD_PLATFORMS.find((x) => x.id === p)?.name}
                    <span className="text-xs text-ink-3">· {accounts.find((a) => a.id === draft.accountIds[p])?.accountName}</span>
                  </span>
                ))}
              </span>
            }
          />
          <Row
            label="Budget"
            step={2}
            onEdit={onEdit}
            value={`${
              multiPlatform(draft)
                ? draft.platforms.map((p) => `${fmtMoney(budgetFor(draft, p), currencies[p] ?? null)} on ${platformName(p)}`).join(" + ")
                : fmtMoney(s.amount, currency)
            } ${draft.budgetType === "DAILY" ? "per day" : "in total"} · from ${fmtDate(draft.startDate)}${draft.runContinuously ? ", no end date" : ` to ${fmtDate(draft.endDate)}`}`}
          />
          {meta && (
            <>
              <Row label="Auto-pause" step={2} onEdit={onEdit} value={autoPauseSummary(draft.autoPause, (n) => fmtMoney(n, currency, { whole: n >= 100 }))} />
              <Row
                label="Smart hours"
                step={2}
                onEdit={onEdit}
                value={draft.smartHours ? (draft.budgetType === "LIFETIME" ? "On: Advertix suggests hour changes once it has enough data" : "On, with steps instead of one click (daily budget)") : "Off"}
              />
              <Row
                label="Audience"
                step={3}
                onEdit={onEdit}
                value={`${geo.length ? geo.slice(0, 4).join(", ") + (geo.length > 4 ? ` +${geo.length - 4}` : "") : "Saved / custom audience"} · ages ${m.ageMin}–${m.ageMax}${m.genders.length ? (m.genders[0] === 1 ? " · men" : " · women") : ""}${m.interests.length ? ` · ${m.interests.length} interest${m.interests.length === 1 ? "" : "s"}` : ""}`}
              />
              <Row label="Page" step={4} onEdit={onEdit} value={m.pageName || "—"} />
              <Row
                label="Ad"
                step={4}
                onEdit={onEdit}
                value={
                  <span className="flex flex-col gap-0.5">
                    <span>
                      {asset} ·{" "}
                      {(m.destination ?? "WEBSITE") === "WEBSITE" ? CTA_OPTIONS.find((c) => c.value === m.callToAction)?.label : DESTINATIONS[m.destination!].button ?? "Post (no button)"}
                    </span>
                    {m.headline && m.destination !== "ON_POST" && <span className="font-semibold">{m.headline}</span>}
                    <span className="line-clamp-2 text-ink-2">{m.message}</span>
                    <span className="truncate text-xs text-ink-3">{(m.destination ?? "WEBSITE") === "WEBSITE" ? m.linkUrl : m.destination === "CALL" && m.phone ? `Calls ${m.phone}` : `Sends people to: ${DESTINATIONS[m.destination!].label}`}</span>
                  </span>
                }
              />
            </>
          )}
          {tiktok && (
            <>
              <Row
                label="TikTok audience"
                step={3}
                onEdit={onEdit}
                value={`${t.countries.length ? t.countries.slice(0, 5).join(", ") + (t.countries.length > 5 ? ` +${t.countries.length - 5}` : "") : "—"} · ${
                  t.ages.length ? `ages ${TIKTOK_AGES.filter((a) => t.ages.includes(a.id)).map((a) => a.label).join(", ")}` : "18+"
                }${t.gender === "FEMALE" ? " · women" : t.gender === "MALE" ? " · men" : ""}`}
              />
              <Row
                label="TikTok ad"
                step={4}
                onEdit={onEdit}
                value={
                  <span className="flex flex-col gap-0.5">
                    <span>
                      {t.adKind === "video"
                        ? `Video${t.video?.name ? ` · ${t.video.name}` : ""}${t.identity ? ` · as ${t.identity.displayName}` : ""}`
                        : `Spark Ad${t.post?.accountName ? ` · @${t.post.accountName}` : ""}`}
                      {t.landingUrl.trim() ? ` · ${TIKTOK_CTAS.find((c) => c.id === t.callToAction)?.label ?? "Learn more"}` : ""}
                    </span>
                    <span className="line-clamp-2 text-ink-2">{(t.adKind === "video" ? t.adText.trim() : t.post?.text) || "No caption"}</span>
                    {t.landingUrl.trim() && <span className="truncate text-xs text-ink-3">{t.landingUrl}</span>}
                    {(draft.goal === "conversions" || draft.goal === "leads") && (
                      <span className="text-xs text-ink-2">
                        Smart+ · aims for {TIKTOK_PIXEL_EVENTS[draft.goal].find((e) => e.id === tiktokEvent(draft.goal, t.optimizationEvent))?.label ?? "the pixel event"}
                      </span>
                    )}
                  </span>
                }
              />
            </>
          )}
        </div>
      </StepCard>

      <StepCard title="How should it launch?">
        {publishing ? (
          <div role="radiogroup" aria-label="Launch" className="grid gap-3 min-[700px]:grid-cols-3">
            {launchOpts.map((o) => {
              const on = draft.launch === o.id;
              return (
                <button
                  key={o.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => patch({ launch: o.id })}
                  className={cn(
                    "flex flex-col gap-1 rounded-menu border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-soft",
                    on ? "border-brand bg-brand-soft" : "border-line bg-surface hover:bg-surface-2"
                  )}
                >
                  <span className="font-semibold">{o.label}</span>
                  <span className="text-[13px] text-ink-2">{o.sub}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="text-[13px] text-ink-2">These platforms are saved as drafts in Advertix. Nothing is created on the platforms yet.</p>
        )}
        {publishing && others.length > 0 && (
          <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
            {joinWords(others.map(platformWord))} will be saved as draft{others.length === 1 ? "" : "s"}. Publishing{others.includes("TIKTOK") ? ` ${goal?.name ?? "this goal"} campaigns` : ""} comes to {others.length === 1 ? "it" : "them"} later.
          </p>
        )}
      </StepCard>
    </div>
  );
}

/* ── Side panel: forecast + setup strength + tip ────────────────────────── */

/** One tip per step; the Audience and Ads tips follow the platforms picked. */
function tipFor(step: number, draft: Draft): string {
  const meta = draft.platforms.includes("META");
  const tiktok = draft.platforms.includes("TIKTOK");
  const both = meta && tiktok;
  switch (step) {
    case 1:
      return "Website visits work without a pixel, which makes them the safest place to start.";
    case 2:
      return "Start with one platform and a budget you'd be fine spending for a week while it learns.";
    case 3:
      return both
        ? "Broad audiences give Meta and TikTok room to learn. Narrow down only when you're sure it matters."
        : tiktok
          ? "TikTok finds buyers well on its own: start with countries and leave ages open unless the product is for a set age."
          : "Broad audiences give Meta room to learn. Add interests only when you're sure they matter.";
    case 4:
      return both
        ? "Keep Meta's headline under 40 characters. For TikTok, use a vertical video that hooks people in the first 2 seconds."
        : tiktok
          ? "Use a vertical (9:16) video with sound, hook people in the first 2 seconds, and keep the ad text short."
          : "Keep the headline under 40 characters and put the offer in the first line of the text.";
    default:
      return "Publishing paused lets you check the ad in Ads Manager before anything spends.";
  }
}

export function SidePanel({
  draft,
  step,
  minDailyBudget,
  currency,
  currencies,
  history,
  historyLabel,
}: {
  draft: Draft;
  step: number;
  minDailyBudget: Floors;
  currency: string | null;
  currencies: Currencies;
  history: AnalyticsOverview | null;
  historyLabel: string;
}) {
  const f = forecast(draft, minDailyBudget, history, currencies);
  const spendLabel = draft.runContinuously ? "Spend / 30 days" : "Total spend";
  // Accounts in different currencies can't be added up: one tile per platform instead.
  const spendTiles = f.mixed
    ? f.parts.map((x) => ({ label: `${spendLabel} · ${platformName(x.platform)}`, value: x.total > 0 ? fmtMoney(x.total, x.currency, { whole: true }) : "—" }))
    : [{ label: spendLabel, value: f.total > 0 ? fmtMoney(f.total, currency, { whole: true }) : "—" }];
  const split = !f.mixed && f.parts.length > 1 && f.total > 0 ? f.parts.map((x) => `${fmtMoney(x.total, x.currency, { whole: true })} on ${platformName(x.platform)}`).join(" + ") : null;
  const st = strength(draft, minDailyBudget);
  const goal = draft.goal;
  const tiles: { label: string; value: string }[] = f.based
    ? [
        ...spendTiles,
        { label: "Est. reach / day", value: `${compact(f.reachPerDay)} people` },
        goal === "conversions" && f.roas !== null
          ? { label: "Est. ROAS", value: `${f.roas.toFixed(2)}x` }
          : { label: goal === "leads" || goal === "conversions" ? "Est. results / day" : "Est. clicks / day", value: compact(goal === "leads" || goal === "conversions" ? f.conversionsPerDay : f.clicksPerDay) },
        { label: "Cost / 1,000 views", value: fmtMoney(f.cpm, currency) },
      ]
    : spendTiles;

  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-center gap-2.5">
        <AiMark size={32} />
        <span className="flex flex-col leading-tight">
          <span className="font-semibold">Forecast</span>
          <span className="text-xs text-ink-2">Updates as you build</span>
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 tabular-nums">
        {tiles.map((t) => (
          <span key={t.label} className="flex flex-col rounded-menu bg-surface-2 p-3">
            <span className="text-xs text-ink-2">{t.label}</span>
            <span className="text-lg font-semibold">{t.value}</span>
          </span>
        ))}
      </div>
      {split && <p className="-mt-2 text-xs text-ink-2 tabular-nums">{split}</p>}
      <p className="-mt-1 text-xs text-ink-3">
        {f.mixed
          ? "Each platform spends its own budget in its own currency. Reach estimates need one currency, so they're left out."
          : f.based
          ? `Based on ${historyLabel}'s last 30 days. Estimates, not promises.`
          : !(f.daily > 0)
            ? "Add a budget to see reach and results estimates."
            : "No delivery history yet, so there's nothing honest to estimate reach from. It appears after your first campaigns run."}
      </p>

      <div className="flex flex-col gap-1.5">
        <span className="flex justify-between text-xs text-ink-2">
          <span>Setup strength</span>
          <span className="font-semibold text-ink">{st.score}%</span>
        </span>
        <span className="h-2 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuenow={st.score} aria-valuemin={0} aria-valuemax={100} aria-label="Setup strength">
          <span className="block h-full rounded-full bg-[image:var(--grad)] transition-[width] duration-300" style={{ width: `${st.score}%` }} />
        </span>
        {st.missing.length > 0 && (
          <ul className="mt-1 flex flex-col gap-1">
            {st.missing.slice(0, 3).map((m) => (
              <li key={m} className="flex items-center gap-2 text-xs text-ink-2">
                <CircleDashed size={12} className="flex-none text-ink-3" aria-hidden="true" />
                {m}
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="rounded-menu bg-brand-soft px-3.5 py-3 text-[13px] [text-wrap:pretty]">
        <span className="font-semibold text-brand-ink">Tip:</span> {tipFor(step, draft)}
      </p>
    </Card>
  );
}

/* ── Done ───────────────────────────────────────────────────────────────── */

export type LaunchResult = { campaignId: string; platform: string; name: string; state: "published-paused" | "published-live" | "draft"; adsManagerUrl?: string }[];

export function DoneScreen({ result }: { result: LaunchResult }) {
  const published = result.some((r) => r.state !== "draft");
  const live = result.some((r) => r.state === "published-live");
  const first = result.find((r) => r.state !== "draft") ?? result[0];
  const on = joinWords([...new Set(result.filter((r) => r.state !== "draft").map((r) => platformWord(r.platform)))]);
  return (
    <div className="flex justify-center px-[clamp(16px,4vw,32px)] py-12">
      <Card className="flex w-full max-w-[560px] flex-col items-start gap-[18px] p-9">
        <span className="flex h-[52px] w-[52px] items-center justify-center rounded-[16px] bg-pos-soft text-pos">
          <Check size={26} strokeWidth={2.5} aria-hidden="true" />
        </span>
        <div>
          <div className="text-2xl font-semibold tracking-[-0.02em]">{live ? "Your campaign is starting" : published ? `Your campaign is on ${on}` : "Saved as a draft"}</div>
          <div className="mt-1 text-ink-2">
            {live
              ? `${on} review${on.includes(" and ") ? "" : "s"} new ads before delivery, usually within an hour.`
              : published
                ? "It's paused and not spending anything. Start it from the campaign when you're happy with it."
                : "Nothing was created on the platforms. Open it to publish when you're ready."}
          </div>
        </div>
        <div className="flex w-full flex-col gap-2">
          {result.map((r) => (
            <div key={r.campaignId} className="flex items-center gap-2.5 rounded-menu bg-surface-2 px-3 py-2.5">
              <PlatformBadge platform={r.platform as PlatformKey} size={24} />
              <span className="min-w-0 flex-1 truncate font-medium">{r.name}</span>
              <span className={cn("rounded-full px-2 py-px text-xs font-semibold", r.state === "published-live" ? "bg-pos-soft text-pos" : r.state === "published-paused" ? "bg-warn-soft text-warn" : "bg-surface-3 text-ink-2")}>
                {r.state === "published-live" ? "In review" : r.state === "published-paused" ? `Paused on ${platformWord(r.platform)}` : "Draft"}
              </span>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <ButtonLink href={`/campaigns/${first.campaignId}`} variant="primary">
            Open campaign
          </ButtonLink>
          {first.adsManagerUrl && (
            <ButtonLink href={first.adsManagerUrl} target="_blank" rel="noopener noreferrer" variant="secondary" icon={<ExternalLink size={16} />}>
              Ads Manager
            </ButtonLink>
          )}
          <Link href="/campaigns" className="inline-flex h-10 items-center px-2 text-sm font-semibold text-brand hover:text-brand-hover">
            All campaigns
          </Link>
        </div>
        <p className="flex items-center gap-1.5 text-xs text-ink-3">
          <Sparkles size={12} aria-hidden="true" /> Results show up after the first sync, usually within a day of delivery.
        </p>
      </Card>
    </div>
  );
}
