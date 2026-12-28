"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { CalendarRange, CircleOff, PauseCircle, RefreshCw } from "lucide-react";
import { useAppRouter } from "@/hooks/useAppRouter";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type Campaign } from "@/lib/api";
import { fmtMoney } from "@/lib/money";
import { DataGrid, type GridColumn } from "@/components/app/grid";
import { AiMark, AiNote, AiSuggestion, Button, Card, KpiCard, Segmented, Skeleton } from "@/components/app/ui";
import { suggestionState, useSuggestions } from "@/components/app/suggestions/useSuggestions";
import { AskCampaign } from "./AskCampaign";
import { useAccess } from "@/components/app/team/access";
import type { CampaignStructureState } from "./structure";
import { OverviewStructure } from "./StructureViews";
import { DailyMetricChart, type ChartMarker } from "./DailyMetricChart";
import { campaignOutcome, costPerResult, ctr, dayLabel, isEngagement, outcomeLabels, pct, results, roas, sum, type Day, type Outcome, type Totals } from "./metrics";
import { DetailsCard, DraftChecklist } from "./DetailsCard";
import { platformWord } from "./structure";
import { dateWord, todayYmd, type Range } from "./schedule";

const RANGE_WORD = (r: Range) => (r === "all" ? "the whole campaign" : `the last ${r} days`);
const RANGES: { value: Range; label: string }[] = [
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days" },
  { value: "all", label: "Whole campaign" },
];

/**
 * Plain observations from the campaign's own numbers (carried over from the
 * old detail page). No AI call; they only say what the data shows.
 */
function observations(c: Campaign, t: Totals, days: Day[], currency: string | null, outcome: Outcome | null): string[] {
  const out: string[] = [];
  const money = (n: number) => fmtMoney(n, currency);
  const withData = days.filter((d) => d.spend > 0).length;
  const over = `over ${withData} day${withData === 1 ? "" : "s"}`;
  if (t.spend > 0 && results(t, outcome) === 0) {
    if (isEngagement(outcome)) {
      out.push(
        outcome === "page_like"
          ? `${money(t.spend)} spent ${over} and no new Page likes yet. Make sure the ad shows the Page name and gives people a reason to follow.`
          : outcome === "profile_visit"
            ? `${money(t.spend)} spent ${over} and no Instagram profile visits recorded yet. Give people a reason to look: new products, offers or a look behind the scenes on the profile.`
            : `${money(t.spend)} spent ${over} with no post engagement recorded. Try a stronger first line or image that invites a reaction or comment.`
      );
    } else if (outcome === "call") {
      out.push(`${money(t.spend)} spent ${over} and no calls yet. Check the number on the ad works, and set the Page's opening hours so Meta shows the ad when someone can answer.`);
    } else if (outcome === "conversation") {
      out.push(`${money(t.spend)} spent ${over} and no one started a conversation. Check the WhatsApp / Messenger button works and the ad says why to message.`);
    } else if (outcome === "purchase" || outcome === "lead") {
      out.push(
        `${money(t.spend)} spent with no ${outcome === "lead" ? "leads" : "purchases"} recorded ${over}. Either the offer isn't landing or the pixel isn't recording the event — check Events Manager before changing the budget.`
      );
    } else if (t.clicks > 0) {
      // Engagement, traffic, awareness: conversions aren't what it optimizes for.
      out.push(`This campaign optimizes for ${/TRAFFIC/i.test(c.objective ?? "") ? "clicks" : /AWARENESS|REACH/i.test(c.objective ?? "") ? "reach" : "engagement"}, not sales or leads, so judge it on CTR and cost per click: ${money(t.spend / t.clicks)} per click ${over}.`);
    }
  }
  const r = ctr(t);
  if (r !== null && r > 0 && r < 1) {
    out.push(
      `CTR is ${r.toFixed(2)}% (${t.clicks.toLocaleString("en-US")} clicks from ${t.impressions.toLocaleString("en-US")} impressions), under 1% for feed ads. The creative is usually the lever here: try a new opening line or image.`
    );
  }
  const budget = Number(c.budget) || 0;
  const latest = [...days].reverse().find((d) => d.spend > 0);
  if (budget > 0 && c.budgetType === "DAILY" && latest && latest.spend / budget > 0.9) {
    out.push(`${dayLabel(latest.date)} used ${money(latest.spend)} of the ${money(budget)} daily budget, so delivery is being capped — there may be more demand than the budget allows.`);
  }
  if (budget > 0 && c.budgetType === "LIFETIME" && t.spend / budget > 0.9) {
    out.push(`${money(t.spend)} of the ${money(budget)} lifetime budget is used. Delivery stops when it runs out.`);
  }
  return out.slice(0, 3);
}

function CampaignSuggestions({ campaignId, onChanged, hideEmpty = false }: { campaignId: string; onChanged: () => void; hideEmpty?: boolean }) {
  const router = useAppRouter();
  const sg = useSuggestions({ clientId: null, campaignId, onChanged });
  const canEdit = useAccess().can("edit");
  const open = sg.list.filter((s) => s.status === "OPEN").length;
  // Nothing to suggest on a campaign without results: leave the space to what is there.
  if (hideEmpty && !sg.loading && sg.list.length === 0) return null;
  return (
    <Card padded={false} className="flex flex-col gap-2.5 px-5 pb-2 pt-5">
      <div className="flex items-center gap-2.5">
        <AiMark size={32} />
        <span className="flex flex-1 flex-col leading-tight">
          <span className="text-base font-semibold">Advertix suggests</span>
          <span className="text-xs text-ink-2">{sg.loading ? "Loading…" : `${open} open`}</span>
        </span>
      </div>
      {sg.loading ? (
        <Skeleton className="mb-3 h-24" />
      ) : sg.list.length === 0 ? (
        <div className="mb-3 rounded-xl bg-surface-2 p-4 text-sm text-ink-2">Nothing to change on this campaign right now.</div>
      ) : (
        <div className="pb-1">
          {sg.list.map((s) => (
            <AiSuggestion
              key={s.id}
              kind={s.kind}
              title={s.title}
              reason={s.reason}
              impact={s.impact ?? undefined}
              actionLabel={s.actionLabel}
              doneLabel={s.doneLabel ?? undefined}
              mode={s.executable && canEdit ? "apply" : "review"}
              state={suggestionState(s)}
              busy={sg.busy === s.id}
              onApply={() => void sg.apply(s)}
              // Review on this campaign means "change it yourself": open Settings.
              onReview={() =>
                router.push(!s.reviewHref || s.reviewHref.startsWith(`/campaigns/${campaignId}`) ? `/campaigns/${campaignId}?tab=settings` : s.reviewHref)
              }
              onSnooze={() => void sg.snooze(s)}
              onUndo={sg.canUndo(s) ? () => void sg.undo(s) : undefined}
            />
          ))}
        </div>
      )}
    </Card>
  );
}

export function OverviewTab({
  campaign: c,
  current,
  previous,
  loading,
  onChanged,
  structure,
  range,
  onRange,
  clientName,
}: {
  campaign: Campaign;
  /** The chosen period, oldest first. */
  current: Day[];
  /** The same number of days before it (empty for the whole campaign). */
  previous: Day[];
  loading: boolean;
  onChanged: () => void;
  /** Ad sets and ads (B4); the grid and tiles show once they have synced. */
  structure: CampaignStructureState;
  range: Range;
  onRange: (r: Range) => void;
  clientName: string | null;
}) {
  const api = useApiClient();
  const [syncing, setSyncing] = useState(false);
  const currency = c.adAccount?.currency ?? null;
  const t = sum(current);
  const p = sum(previous);
  const hasData = current.some((d) => d.spend > 0 || d.impressions > 0);
  // A fair comparison needs the previous period to have run too: a campaign
  // that started two days before it would show "+2,000%" spend.
  const ran = (days: Day[]) => days.filter((d) => d.spend > 0 || d.impressions > 0).length;
  const hadData = ran(previous) >= Math.min(7, Math.max(1, ran(current)));
  const money = (n: number) => fmtMoney(n, currency, { whole: n >= 1000 });
  const d = (cur: number | null, prev: number | null) => (hadData ? pct(cur, prev) : undefined);
  // What this campaign counts as a result (conversations for WhatsApp ads, …).
  const outcome = campaignOutcome(c.objective, (structure.data?.adSets ?? []).map((s) => s.optimizationGoal));
  const lbl = outcomeLabels(outcome);
  const cpr = (x: Totals) => costPerResult(x, outcome);
  const notes = hasData ? observations(c, t, current, currency, outcome) : [];
  // Ever had results (any day, not just this period).
  const everRan = (c.totals?.spend ?? 0) > 0 || (c.totals?.impressions ?? 0) > 0;
  const draft = !c.externalId;
  const where = platformWord(c.platform);
  const sync = async () => {
    setSyncing(true);
    try {
      if (c.platform === "META") await api.syncMeta();
      else await api.syncAdAccount(c.adAccountId);
      toast.success(`Synced with ${where}`);
      onChanged();
      void structure.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  };
  // Budget / status / publish events from the change log, as chart markers.
  const log = useApi((a) => a.getChangeLog({ campaignId: c.id, limit: 30 }), [c.id], { key: "change-log" });
  const markers: ChartMarker[] = (log.data?.entries ?? [])
    .filter((e) => !e.revertOfId && !e.undoneAt)
    .flatMap((e): ChartMarker[] => {
      const date = e.createdAt.slice(0, 10);
      if (e.action === "campaign.budget") {
        const b = Number(e.after?.budget);
        return Number.isFinite(b) ? [{ date, label: `Budget → ${fmtMoney(b, currency, { whole: true })}${e.after?.budgetType === "LIFETIME" ? "" : "/day"}` }] : [];
      }
      if (e.action === "campaign.status" && (e.after?.status === "PAUSED" || e.after?.status === "ACTIVE")) {
        return [{ date, label: e.after.status === "PAUSED" ? "Paused" : "Resumed" }];
      }
      if (e.action === "campaign.publish") return [{ date, label: "Published" }];
      return [];
    });

  const rows = [...current].reverse().filter((x) => x.spend > 0 || x.impressions > 0);
  const columns: GridColumn<Day>[] = [
    { id: "date", label: "Date", width: 110, grow: 1, sortValue: (x) => x.date, render: (x) => dayLabel(x.date) },
    { id: "spend", label: "Spend", width: 100, align: "right", sortValue: (x) => x.spend, render: (x) => fmtMoney(x.spend, currency), footer: fmtMoney(t.spend, currency) },
    { id: "revenue", label: "Revenue", width: 100, align: "right", sortValue: (x) => x.revenue, render: (x) => (x.revenue ? fmtMoney(x.revenue, currency) : "—"), footer: t.revenue ? fmtMoney(t.revenue, currency) : "—" },
    { id: "roas", label: "ROAS", width: 76, align: "right", sortValue: (x) => roas(x), render: (x) => (roas(x) === null ? "—" : `${roas(x)!.toFixed(2)}x`), footer: roas(t) === null ? "—" : `${roas(t)!.toFixed(2)}x` },
    { id: "conv", label: lbl.label, width: 96, align: "right", sortValue: (x) => results(x, outcome), render: (x) => results(x, outcome).toLocaleString("en-US"), footer: results(t, outcome).toLocaleString("en-US") },
    { id: "cpa", label: lbl.costShort, width: 100, align: "right", sortValue: (x) => cpr(x), render: (x) => (cpr(x) === null ? "—" : fmtMoney(cpr(x)!, currency)), footer: cpr(t) === null ? "—" : fmtMoney(cpr(t)!, currency) },
    { id: "ctr", label: "CTR", width: 72, align: "right", sortValue: (x) => ctr(x), render: (x) => (ctr(x) === null ? "—" : `${ctr(x)!.toFixed(2)}%`), footer: ctr(t) === null ? "—" : `${ctr(t)!.toFixed(2)}%` },
    { id: "clicks", label: "Clicks", width: 80, align: "right", defaultHidden: true, sortValue: (x) => x.clicks, render: (x) => x.clicks.toLocaleString("en-US"), footer: t.clicks.toLocaleString("en-US") },
    { id: "impr", label: "Impressions", width: 104, align: "right", defaultHidden: true, sortValue: (x) => x.impressions, render: (x) => x.impressions.toLocaleString("en-US"), footer: t.impressions.toLocaleString("en-US") },
  ];

  const details = <DetailsCard campaign={c} structure={structure} clientName={clientName} />;

  // A draft has no results to show: what is saved and what is left to do.
  if (draft) {
    return (
      <div className="flex flex-col gap-5">
        <DraftChecklist campaign={c} />
        {details}
      </div>
    );
  }

  const today = todayYmd();
  const lifetime = c.totals?.spend ?? 0;
  const rangeBar = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <span className="mr-auto text-sm text-ink-2">
        Results for {RANGE_WORD(range)}
        {range === "all" && c.startDate ? ` (since ${dateWord(c.startDate, today)})` : ""}
        {range !== "all" && hasData ? ", compared with the period before" : ""}
      </span>
      <Segmented size="sm" label="Results period" options={RANGES} value={range} onChange={onRange} />
    </div>
  );

  // Published, nothing reported in this period: one message for the state it is in.
  if (!loading && !hasData) {
    const startsLater = !!c.startDate && c.startDate.slice(0, 10) > today;
    const ended = c.status === "ENDED" || (!!c.endDate && c.endDate.slice(0, 10) < today);
    const before = everRan ? ` It spent ${fmtMoney(lifetime, currency)} in total before that.` : "";
    const [Icon, title, body] = ended
      ? [CircleOff, `No delivery in ${RANGE_WORD(range)}`, everRan ? `The campaign has ended.${before}` : "The campaign ended without delivering."]
      : c.status === "PAUSED"
        ? [PauseCircle, `Paused, nothing delivered in ${RANGE_WORD(range)}`, everRan ? `Turn it back on with Resume at the top.${before}` : "It hasn't delivered yet. Use Resume at the top to start it."]
        : startsLater
          ? [CalendarRange, `Starts ${dateWord(c.startDate!, today)}`, `It is published and will start delivering then. Results show here a few hours after.`]
          : [
              RefreshCw,
              range === "all" || !everRan ? "No results reported yet" : `No delivery in ${RANGE_WORD(range)}`,
              `${where} reports results a few hours after delivery starts. If it has been on for more than a day, check the ads below aren't in review or rejected.${before}`,
            ];
    return (
      <div className="flex flex-col gap-5">
        {rangeBar}
        <Card className="flex flex-wrap items-center gap-4">
          <span className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-surface-2 text-ink-2">
            <Icon size={20} aria-hidden="true" />
          </span>
          <span className="flex min-w-[220px] flex-1 flex-col gap-0.5">
            <span className="text-base font-semibold">{title}</span>
            <span className="text-sm text-ink-2">{body}</span>
          </span>
          <span className="flex flex-wrap gap-2">
            {everRan && range !== "all" && (
              <Button variant="secondary" size="sm" icon={<CalendarRange size={14} />} onClick={() => onRange("all")}>
                Show whole campaign
              </Button>
            )}
            {!ended && (
              <Button variant="ghost" size="sm" icon={<RefreshCw size={14} />} loading={syncing} onClick={() => void sync()}>
                Sync now
              </Button>
            )}
          </span>
        </Card>
        {details}
        <div className="grid gap-4 empty:hidden lg:grid-cols-2">
          <CampaignSuggestions campaignId={c.id} onChanged={onChanged} hideEmpty />
          {everRan && <AskCampaign campaignId={c.id} campaignName={c.name} />}
        </div>
        <OverviewStructure campaign={c} st={structure} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {rangeBar}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
        <KpiCard label="Spend" loading={loading} value={hasData ? money(t.spend) : "—"} delta={d(t.spend, p.spend)} />
        <KpiCard label="Revenue" loading={loading} value={t.revenue ? money(t.revenue) : "—"} delta={d(t.revenue || null, p.revenue || null)} />
        <KpiCard
          label="ROAS"
          loading={loading}
          value={roas(t) === null ? "—" : `${roas(t)!.toFixed(2)}x`}
          delta={!hadData ? undefined : roas(t) !== null && roas(p) !== null ? roas(t)! - roas(p)! : null}
          deltaFormat={(v) => Math.abs(v).toFixed(2)}
        />
        <KpiCard label={lbl.label} loading={loading} value={hasData ? results(t, outcome).toLocaleString("en-US") : "—"} delta={d(results(t, outcome), results(p, outcome))} />
        <KpiCard label={lbl.cost} loading={loading} value={cpr(t) === null ? "—" : fmtMoney(cpr(t)!, currency)} delta={d(cpr(t), cpr(p))} higherIsBetter={false} />
        <KpiCard
          label="CTR"
          loading={loading}
          value={ctr(t) === null ? "—" : `${ctr(t)!.toFixed(2)}%`}
          delta={!hadData ? undefined : ctr(t) !== null && ctr(p) !== null ? ctr(t)! - ctr(p)! : null}
          deltaFormat={(v) => `${Math.abs(v).toFixed(2)} pts`}
        />
      </div>

      {notes.length > 0 && (
        <AiNote>
          <ul className="flex list-disc flex-col gap-1 pl-4">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </AiNote>
      )}

      <div className="flex flex-wrap items-start gap-4">
        <DailyMetricChart days={current} currency={currency} markers={markers} loading={loading} className="min-w-0 flex-[1.6_1_520px]" />
        <aside className="flex min-w-0 flex-[1_1_320px] flex-col gap-4">
          <CampaignSuggestions campaignId={c.id} onChanged={onChanged} />
          <AskCampaign campaignId={c.id} campaignName={c.name} />
        </aside>
      </div>

      {details}

      <OverviewStructure campaign={c} st={structure} />

      {hasData && (
        <DataGrid
          tableId="campaign-daily"
          label="Daily breakdown"
          rows={rows}
          getRowId={(x) => x.date}
          columns={columns}
          defaultSort={{ id: "date", dir: "desc" }}
          defaultDensity="compact"
          footerLabel="Total"
          filters={
            <div className="mr-auto flex flex-col leading-tight">
              <span className="text-base font-semibold">Daily breakdown</span>
              <span className="text-[13px] text-ink-2">
                {rows.length} day{rows.length === 1 ? "" : "s"} with delivery in {RANGE_WORD(range)}
              </span>
            </div>
          }
        />
      )}
    </div>
  );
}
