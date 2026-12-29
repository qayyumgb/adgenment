"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useApi } from "@/hooks/useApi";
import toast from "react-hot-toast";
import { ImageIcon, Layers, MoreHorizontal, Pause, Pencil, Play, RefreshCw } from "lucide-react";
import { useApiClient, type Campaign, type CampaignAdSet } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { CellText, DataGrid, type GridColumn } from "@/components/app/grid";
import { Button, Card, EmptyState, IconButton, Menu, MenuItem, Pill, PLATFORM_META, Skeleton, Toggle, type PlatformKey } from "@/components/app/ui";
import { AdSetBudgetDialog } from "./AdSetBudgetDialog";
import { AdTile } from "./AdTile";
import { DELIVERY_TONE, adSetRead, ctrOf, deliveryLabel, platformWord, roasOf, type CampaignStructureState } from "./structure";
import { campaignOutcome, isEngagement, outcomeLabels } from "./metrics";

/** What an ad set counts as a result (its own goal, else the campaign's objective), and how many. */
function resultOf(s: CampaignAdSet, objective: string | null | undefined) {
  const o = campaignOutcome(objective, [s.optimizationGoal]);
  const n = isEngagement(o) ? s.totals.engagements ?? 0 : s.totals.conversions;
  return { o, n, cost: n > 0 ? s.totals.spend / n : null };
}

/**
 * Campaign detail ad sets and ads (plan B4, guide §5.3): the ad-set grid and
 * ad tiles on Overview, one card per ad set on the Ad sets tab, and every ad
 * on the Ads tab. Meta and TikTok (its ad groups are our ad sets); other
 * platforms and unpublished campaigns get an honest empty state.
 */

const roasText = (v: number | null) => (v === null ? "—" : `${v.toFixed(2)}x`);

function budgetText(s: CampaignAdSet, currency: string | null, campaignBudget: boolean) {
  if (s.dailyBudget) return `${fmtMoney(s.dailyBudget, currency, { whole: Number.isInteger(s.dailyBudget) || s.dailyBudget >= 1000 })}/day`;
  if (s.lifetimeBudget) return `${fmtMoney(s.lifetimeBudget, currency, { whole: true })} lifetime`;
  return campaignBudget ? "Campaign budget" : "—";
}

/** Why there's nothing to show, with the one action that helps. */
export function StructureEmpty({ campaign: c, kind, onSynced }: { campaign: Campaign; kind: "adsets" | "ads"; onSynced: () => void }) {
  const api = useApiClient();
  const [syncing, setSyncing] = useState(false);
  const icon = kind === "adsets" ? <Layers size={22} /> : <ImageIcon size={22} />;
  const what = kind === "adsets" ? "Ad sets" : "Ads";
  if (c.platform !== "META" && c.platform !== "TIKTOK") {
    const name = PLATFORM_META[c.platform as PlatformKey]?.name ?? c.platform;
    return <EmptyState icon={icon} title={`${what} for ${name} aren’t synced yet`} body={`Advertix syncs Meta ad sets and ads first. ${name} campaigns show their campaign-level results for now.`} />;
  }
  if (!c.externalId) {
    if (kind === "ads") return <DraftAds campaign={c} icon={icon} />;
    return <EmptyState icon={icon} title={c.platform === "TIKTOK" ? "Publish to see ad groups and ads" : "Publish to see ad sets and ads"} body={`Once this campaign is on ${platformWord(c.platform)}, its ${c.platform === "TIKTOK" ? "ad groups" : "ad sets"} and ads show up here with their results.`} />;
  }
  const where = platformWord(c.platform);
  const sync = async () => {
    setSyncing(true);
    try {
      if (c.platform === "META") await api.syncMeta();
      else await api.syncAdAccount(c.adAccountId);
      toast.success(`Synced with ${where}`);
      onSynced();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  };
  return (
    <EmptyState
      icon={icon}
      title={`${what} show up after the next sync`}
      body={`Advertix pulls ${c.platform === "TIKTOK" ? "ad groups" : "ad sets"}, ads and their daily results with every ${where} sync. Run one now to bring this campaign’s in.`}
      action={
        <Button variant="secondary" icon={<RefreshCw size={16} className={syncing ? "animate-spin motion-reduce:animate-none" : undefined} />} onClick={sync} disabled={syncing}>
          {syncing ? "Syncing…" : "Sync now"}
        </Button>
      }
    />
  );
}

/** A creative's picture: its image, a video's poster, or a carousel's first card. */
export function creativeThumb(content: unknown): string | null {
  const c = (content ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" && v && !v.startsWith("asset:") ? v : null);
  const card = Array.isArray(c.cards) ? ((c.cards[0] ?? {}) as Record<string, unknown>) : null;
  return s(c.imageUrl) ?? s(c.url) ?? s(c.thumbnailUrl) ?? (card ? s(card.imageUrl) ?? s(card.url) : null);
}

const KIND_WORD: Record<string, string> = { IMAGE: "Image", VIDEO: "Video", CAROUSEL: "Carousel", TEXT: "Text" };

/**
 * A draft's Ads tab: there are no ads until it's published, but a creative
 * linked to it (from Command or the wizard) becomes its ad then. Show that.
 */
function DraftAds({ campaign: c, icon }: { campaign: Campaign; icon: ReactNode }) {
  const linked = useApi((api) => api.getCreatives({ campaignId: c.id, limit: 10 }), [c.id]);
  const list = linked.data?.creatives ?? [];
  const empty = <EmptyState icon={icon} title={c.platform === "TIKTOK" ? "Publish to see ad groups and ads" : "Publish to see ad sets and ads"} body={`Once this campaign is on ${platformWord(c.platform)}, its ${c.platform === "TIKTOK" ? "ad groups" : "ad sets"} and ads show up here with their results.`} />;
  if (linked.loading && !linked.data) return <Skeleton className="h-40 rounded-card" />;
  if (!list.length) return empty;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-[13px] text-ink-2">
        This draft isn&apos;t on Meta yet, so it has no ads. {list.length === 1 ? "This creative becomes its ad" : "These creatives are ready for it"} when you publish it.
      </p>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        {list.map((cr) => {
          const thumb = creativeThumb(cr.content);
          const cards = Array.isArray((cr.content as { cards?: unknown[] } | null)?.cards) ? (cr.content as { cards: unknown[] }).cards.length : 0;
          return (
            <Card key={cr.id} className="overflow-hidden p-0">
              <div className="relative aspect-[4/5] bg-surface-2">
                {thumb ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={thumb} alt="" className="h-full w-full object-cover" />
                ) : (
                  <span className="flex h-full items-center justify-center text-ink-3">
                    <ImageIcon size={28} aria-hidden="true" />
                  </span>
                )}
                <span className="absolute left-2 top-2 rounded-full bg-surface/90 px-2 py-0.5 text-[11px] font-semibold text-ink">Creative for launch</span>
              </div>
              <div className="flex flex-col gap-0.5 px-3.5 py-3">
                <span className="truncate text-sm font-semibold text-ink">{cr.name}</span>
                <span className="text-xs text-ink-2">
                  {KIND_WORD[cr.type] ?? cr.type}
                  {cr.type === "CAROUSEL" && cards ? ` · ${cards} cards` : ""}
                </span>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

/** Ad-set grid (Overview). */
export function AdSetsGrid({ campaign: c, st, onBudget }: { campaign: Campaign; st: CampaignStructureState; onBudget: (s: CampaignAdSet) => void }) {
  const data = st.data;
  const currency = c.adAccount?.currency ?? null;
  const sets = data?.adSets ?? [];
  const totalDaily = sets.reduce((a, s) => a + (s.status !== "ENDED" ? s.dailyBudget ?? 0 : 0), 0);
  const t = sets.reduce(
    (a, s) => ({ ...a, spend: a.spend + s.totals.spend, revenue: a.revenue + s.totals.revenue, conversions: a.conversions + s.totals.conversions, impressions: a.impressions + s.totals.impressions, clicks: a.clicks + s.totals.clicks }),
    { spend: 0, revenue: 0, conversions: 0, impressions: 0, clicks: 0, landingPageViews: 0, addToCart: 0 }
  );
  // Results by each ad set's own goal (a like and a sale are never added together
  // unless every ad set counts the same thing).
  const res = (s: CampaignAdSet) => resultOf(s, c.objective);
  const kinds = new Set(sets.map((s) => res(s).o));
  const lbl = kinds.size <= 1 ? outcomeLabels(sets.length ? res(sets[0]).o : null) : { label: "Results", costShort: "Cost / result" };
  const totalResults = kinds.size <= 1 ? sets.reduce((a, s) => a + res(s).n, 0) : null;
  const totalCost = totalResults ? t.spend / totalResults : null;
  const columns: GridColumn<CampaignAdSet>[] = [
    { id: "name", label: "Ad set", width: 220, grow: 2, sortValue: (s) => s.name, render: (s) => <CellText strong sub={s.audience || undefined} title={s.audience ? `${s.name}\n${s.audience}` : s.name}>{s.name}</CellText> },
    {
      id: "status",
      label: "Status",
      width: 140,
      render: (s) => {
        const l = deliveryLabel(s);
        return <Pill tone={DELIVERY_TONE[l] ?? "neutral"}>{l}</Pill>;
      },
    },
    {
      id: "budget",
      label: "Budget",
      width: 170,
      grow: 1,
      sortValue: (s) => s.dailyBudget || s.lifetimeBudget || 0,
      render: (s) => (
        <span className="flex w-full items-center gap-2.5">
          {!!s.dailyBudget && totalDaily > 0 && (
            <span className="relative h-1.5 flex-1 rounded-full bg-surface-3">
              <span className="absolute inset-y-0 left-0 rounded-full bg-brand" style={{ width: `${Math.round(((s.dailyBudget ?? 0) / totalDaily) * 100)}%` }} />
            </span>
          )}
          <span className="flex-none text-right tabular-nums">{budgetText(s, currency, Boolean(data?.campaignBudget))}</span>
        </span>
      ),
    },
    { id: "spend", label: "Spend", width: 96, align: "right", sortValue: (s) => s.totals.spend, render: (s) => (s.totals.spend > 0 ? fmtMoney(s.totals.spend, currency) : "—"), footer: t.spend > 0 ? fmtMoney(t.spend, currency) : "—" },
    { id: "roas", label: "ROAS", width: 80, align: "right", sortValue: (s) => roasOf(s.totals), render: (s) => <span className="font-semibold">{roasText(roasOf(s.totals))}</span>, footer: roasText(roasOf({ ...t })) },
    { id: "cpa", label: lbl.costShort, width: 100, align: "right", sortValue: (s) => res(s).cost, render: (s) => (res(s).cost === null ? "—" : fmtMoney(res(s).cost!, currency)), footer: totalCost === null ? "—" : fmtMoney(totalCost, currency) },
    { id: "conv", label: lbl.label, width: 100, align: "right", defaultHidden: true, sortValue: (s) => res(s).n, render: (s) => res(s).n.toLocaleString("en-US"), footer: totalResults === null ? "—" : totalResults.toLocaleString("en-US") },
    { id: "ctr", label: "CTR", width: 72, align: "right", defaultHidden: true, sortValue: (s) => ctrOf(s.totals), render: (s) => (ctrOf(s.totals) === null ? "—" : `${ctrOf(s.totals)!.toFixed(2)}%`) },
    { id: "freq", label: "Frequency", width: 92, align: "right", sortValue: (s) => s.frequency30d, render: (s) => (s.frequency30d > 0 ? s.frequency30d.toFixed(1) : "—") },
  ];
  return (
    <DataGrid
      tableId="campaign-adsets"
      label="Ad sets"
      rows={sets}
      getRowId={(s) => s.id}
      columns={columns}
      defaultSort={{ id: "spend", dir: "desc" }}
      footerLabel="Total"
      loading={st.loading}
      // Two actions (pause / resume, budget) → the ⋯ menu; a blocked one says why.
      action={{
        width: 64,
        render: (s) => (
          <span className="flex w-full justify-end">
            <Menu
              align="end"
              width={240}
              trigger={(p) => (
                <IconButton {...p} label={`Actions for ${s.name}`} size={32} disabled={st.busy(s.id)}>
                  <MoreHorizontal size={16} />
                </IconButton>
              )}
            >
              {(close) => (
                <>
                  <MenuItem icon={s.switchOn ? <Pause size={15} /> : <Play size={15} />} disabled={Boolean(s.statusBlocker)} hint={s.statusBlocker ?? undefined} onSelect={() => (close(), void st.toggleAdSet(s))}>
                    {s.switchOn ? `Pause on ${platformWord(c.platform)}` : `Resume on ${platformWord(c.platform)}`}
                  </MenuItem>
                  <MenuItem icon={<Pencil size={15} />} disabled={Boolean(s.budgetBlocker)} hint={s.budgetBlocker ?? undefined} onSelect={() => (close(), onBudget(s))}>
                    Change daily budget
                  </MenuItem>
                </>
              )}
            </Menu>
          </span>
        ),
      }}
      filters={
        <div className="mr-auto flex flex-col leading-tight">
          <span className="text-base font-semibold">Ad sets</span>
          <span className="text-[13px] text-ink-2">Last {data?.days ?? 30} days</span>
        </div>
      }
    />
  );
}

/** Overview: ad-set grid + the top ads, when the campaign has synced ad sets. */
export function OverviewStructure({ campaign: c, st }: { campaign: Campaign; st: CampaignStructureState }) {
  const [budgetFor, setBudgetFor] = useState<CampaignAdSet | null>(null);
  const data = st.data;
  if (!data || data.adSets.length === 0) return null;
  const currency = c.adAccount?.currency ?? null;
  const names = new Map(data.adSets.map((s) => [s.id, s.name]));
  const ads = [...data.ads].filter((a) => a.status !== "ENDED").sort((a, b) => b.totals.spend - a.totals.spend);
  return (
    <>
      <AdSetsGrid campaign={c} st={st} onBudget={setBudgetFor} />
      {ads.length > 0 && (
        <section className="flex flex-col gap-3" aria-label="Ads">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <span className="text-base font-semibold">Ads</span>
            <span className="text-[13px] text-ink-2">
              The bar under each ad shows frequency against 5.0, where most audiences tune out.{" "}
              {ads.length > 4 && (
                <Link href={`/campaigns/${c.id}?tab=ads`} scroll={false} className="font-semibold text-brand no-underline hover:text-brand-hover">
                  All {ads.length} ads
                </Link>
              )}
            </span>
          </div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
            {ads.slice(0, 4).map((a) => (
              <AdTile key={a.id} ad={a} campaignId={c.id} currency={currency} platform={c.platform} adSetName={data.adSets.length > 1 ? names.get(a.adSetId) : undefined} />
            ))}
          </div>
        </section>
      )}
      <AdSetBudgetDialog adSet={budgetFor} currency={currency} minDailyBudget={c.adAccount?.minDailyBudget ?? null} onClose={() => setBudgetFor(null)} onSave={st.setAdSetBudget} />
    </>
  );
}

/** Ad sets tab: one card per ad set with a plain read, results and controls. */
export function AdSetsTab({ campaign: c, st, onSynced }: { campaign: Campaign; st: CampaignStructureState; onSynced: () => void }) {
  const [budgetFor, setBudgetFor] = useState<CampaignAdSet | null>(null);
  const data = st.data;
  const currency = c.adAccount?.currency ?? null;
  if (st.loading) return <Skeleton className="h-48 rounded-card" />;
  if (!data || data.adSets.length === 0) return <StructureEmpty campaign={c} kind="adsets" onSynced={onSynced} />;
  const sets = [...data.adSets].sort((a, b) => Number(a.status === "ENDED") - Number(b.status === "ENDED") || b.totals.spend - a.totals.spend);
  return (
    <div className="flex flex-col gap-4">
      {data.campaignBudget && (
        <p className="text-[13px] text-ink-2">This campaign shares one budget across its {c.platform === "TIKTOK" ? "ad groups" : "ad sets"} (campaign budget). Change it in Settings; {platformWord(c.platform)} spreads it to the ones doing best.</p>
      )}
      {sets.map((s) => {
        const l = deliveryLabel(s);
        const r = roasOf(s.totals);
        const result = resultOf(s, c.objective);
        return (
          <Card key={s.id} className={cn("flex flex-wrap gap-6 p-[22px]", s.status === "ENDED" && "opacity-70")}>
            <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-2">
              <span className="text-lg font-semibold leading-tight tracking-[-0.015em]">{s.name}</span>
              <span className="flex flex-wrap items-center gap-2">
                <Pill tone={DELIVERY_TONE[l] ?? "neutral"}>{l}</Pill>
                {s.audience && <span className="text-[13px] text-ink-2">{s.audience}</span>}
              </span>
              <span className="text-sm text-ink-2 [text-wrap:pretty]">{adSetRead(s, data.adSets, currency)}</span>
              <span className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-2 pt-1 text-[13px]">
                <span className="flex items-center gap-2" title={s.statusBlocker ?? undefined}>
                  <Toggle checked={s.switchOn} onChange={() => void st.toggleAdSet(s)} label={`${s.switchOn ? "Pause" : "Resume"} ${s.name}`} disabled={st.busy(s.id) || Boolean(s.statusBlocker)} />
                  <span className="text-ink-2">{s.switchOn ? "On" : "Off"} on {platformWord(c.platform)}</span>
                </span>
                {s.adCount > 0 && (
                  <Link href={`/campaigns/${c.id}?tab=ads&adset=${s.id}`} scroll={false} className="font-semibold text-brand no-underline hover:text-brand-hover">
                    {s.adCount} ad{s.adCount === 1 ? "" : "s"}
                  </Link>
                )}
              </span>
            </div>
            <div className="grid min-w-0 flex-[2_1_420px] grid-cols-2 gap-2 self-start tabular-nums min-[560px]:grid-cols-4">
              <span className="flex flex-col rounded-xl bg-surface-2 px-3.5 py-3">
                <span className="flex items-center justify-between gap-1 text-xs text-ink-2">
                  {s.dailyBudget !== null ? "Budget / day" : "Budget"}
                  {!s.budgetBlocker && (
                    <button type="button" onClick={() => setBudgetFor(s)} className="font-semibold text-brand hover:text-brand-hover">
                      Edit
                    </button>
                  )}
                </span>
                <span className="text-xl font-semibold" title={s.budgetBlocker ?? undefined}>
                  {budgetText(s, currency, data.campaignBudget).replace("/day", "")}
                </span>
              </span>
              <span className="flex flex-col rounded-xl bg-surface-2 px-3.5 py-3">
                <span className="text-xs text-ink-2">Spend</span>
                <span className="text-xl font-semibold">{s.totals.spend > 0 ? fmtMoney(s.totals.spend, currency, { whole: s.totals.spend >= 1000 }) : "—"}</span>
              </span>
              <span className="flex flex-col rounded-xl bg-surface-2 px-3.5 py-3">
                <span className="text-xs text-ink-2">ROAS</span>
                <span className="text-xl font-semibold">{roasText(r)}</span>
              </span>
              <span className="flex flex-col rounded-xl bg-surface-2 px-3.5 py-3">
                <span className="text-xs text-ink-2">{outcomeLabels(result.o).label}</span>
                <span className="text-xl font-semibold">{result.n > 0 ? result.n.toLocaleString("en-US") : "—"}</span>
              </span>
            </div>
          </Card>
        );
      })}
      <p className="text-xs text-ink-3">Results cover the last {data.days} days. Pausing or changing a budget here changes it on {platformWord(c.platform)}; Undo is in the Change log for 7 days.</p>
      <AdSetBudgetDialog adSet={budgetFor} currency={currency} minDailyBudget={c.adAccount?.minDailyBudget ?? null} onClose={() => setBudgetFor(null)} onSave={st.setAdSetBudget} />
    </div>
  );
}

/** Ads tab: every ad, filterable by ad set, fatigued ones flagged. */
export function AdsTab({ campaign: c, st, adSetFilter, onSynced }: { campaign: Campaign; st: CampaignStructureState; adSetFilter: string | null; onSynced: () => void }) {
  const [filter, setFilter] = useState<string | null>(adSetFilter);
  const data = st.data;
  const currency = c.adAccount?.currency ?? null;
  if (st.loading) return <Skeleton className="h-72 rounded-card" />;
  if (!data || data.ads.length === 0) return <StructureEmpty campaign={c} kind="ads" onSynced={onSynced} />;
  const names = new Map(data.adSets.map((s) => [s.id, s.name]));
  const shown = data.ads
    .filter((a) => !filter || a.adSetId === filter)
    .sort((a, b) => Number(a.status === "ENDED") - Number(b.status === "ENDED") || b.totals.spend - a.totals.spend);
  const fatigued = data.ads.filter((a) => a.fatigue.level === "fatigued" && a.status !== "ENDED").length;
  const withAds = data.adSets.filter((s) => s.adCount > 0);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {withAds.length > 1 &&
          [{ id: null as string | null, name: "All ad sets" }, ...withAds.map((s) => ({ id: s.id as string | null, name: s.name }))].map((o) => (
            <button
              key={o.id ?? "all"}
              type="button"
              aria-pressed={filter === o.id}
              onClick={() => setFilter(o.id)}
              className={cn(
                "max-w-[240px] truncate rounded-full border px-3 py-1.5 text-[13px] font-semibold transition-colors",
                filter === o.id ? "border-brand bg-brand-soft text-brand-ink" : "border-line bg-surface text-ink-2 hover:text-ink"
              )}
            >
              {o.name}
            </button>
          ))}
        <span className="ml-auto text-[13px] text-ink-2">
          {fatigued > 0 ? `${fatigued} fatigued · ` : ""}Last {data.days} days
        </span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
        {shown.map((a) => (
          <AdTile key={a.id} ad={a} campaignId={c.id} currency={currency} platform={c.platform} adSetName={withAds.length > 1 ? names.get(a.adSetId) : undefined} full busy={st.busy(a.id)} onToggle={() => void st.toggleAd(a)} />
        ))}
      </div>
    </div>
  );
}
