"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { Clock, Gauge, PauseCircle, RefreshCw, Target as TargetIcon } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type AutopilotClient, type PilotMode, type TargetResult } from "@/lib/api";
import { cn } from "@/lib/cn";
import { currencySymbol, fmtMoney } from "@/lib/money";
import { useAccess } from "@/components/app/team/access";
import { usePlan } from "@/components/app/billing/plan";
import { UpgradeNote } from "@/components/app/billing/Upgrade";
import { Button, Card, Dialog, Pill, Segmented, Skeleton, useConfirm } from "@/components/app/ui";

/**
 * Autopilot (Meta and TikTok): a target per client (cost per result and/or ROAS),
 * suggestions against it every hour, and per client how far Advertix may go
 * on its own: Suggest only, Small changes (auto-apply) or Autopilot. Members
 * who can edit set targets; owners pick the mode and the limit.
 */

export const RESULTS: { value: TargetResult; label: string; one: string }[] = [
  { value: "purchase", label: "Purchases", one: "purchase" },
  { value: "lead", label: "Leads", one: "lead" },
  { value: "conversation", label: "Conversations (WhatsApp, Messenger, DM)", one: "conversation" },
  { value: "call", label: "Calls", one: "call" },
  { value: "registration", label: "Registrations", one: "registration" },
  { value: "install", label: "App installs", one: "install" },
];

const MODES: { value: PilotMode; label: string }[] = [
  { value: "OFF", label: "Suggest only" },
  { value: "SMALL", label: "Small changes" },
  { value: "AUTOPILOT", label: "Autopilot" },
];

const hh = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
const field = "h-10 w-full rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:cursor-not-allowed disabled:bg-surface-2";

function targetText(c: AutopilotClient) {
  const parts = [
    c.targetCpa != null && c.targetResult ? `${fmtMoney(c.targetCpa, c.currency)} per ${RESULTS.find((r) => r.value === c.targetResult)?.one ?? "result"}` : null,
    c.targetRoas != null ? `ROAS ${c.targetRoas}x` : null,
  ].filter(Boolean);
  return parts.length ? `Target: ${parts.join(" · ")}` : null;
}

/** One line on smart hours for a client, shown whether or not any campaign has an off window yet. */
function smartHoursNote(c: AutopilotClient, needs: { days: number; conversions: number }, active: boolean) {
  const n = c.smartHoursOn;
  const on = `${n} campaign${n === 1 ? "" : "s"} with Smart hours on`;
  if (!active) {
    return n
      ? `${on}. On Autopilot, Advertix switches their costly hours off and back on every day.`
      : "Switch Smart hours on in a campaign's Hours tab; on Autopilot, Advertix then switches its costly hours off and back on every day.";
  }
  if (!n) return "No campaign has Smart hours on yet. Switch it on in a campaign's Hours tab and Autopilot switches its costly hours off and back on every day.";
  const w = c.hours.length;
  const waiting = n - w;
  return [
    on,
    w ? `${w} with an off window` : null,
    waiting > 0 ? `${waiting} gathering data (each needs ${needs.days} days and ${needs.conversions} conversions, and a clear run of costly hours)` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function modeNote(c: AutopilotClient, autoApplyMaxPct: number, maxPct: number) {
  if (c.askFirst) return "“Ask first” is on for this client, so Advertix only suggests. Turn it off in Settings › Approvals to let it act.";
  if (c.mode === "OFF") return "Advertix suggests; someone clicks Apply.";
  if (c.mode === "SMALL") return `AI budget suggestions within ${autoApplyMaxPct}% apply on their own; everything else waits for a click.`;
  return `Applies the target suggestions (budget moves up to ${maxPct}%, pausing clear losers) and A/B test winners on its own, switches costly hours off and on for campaigns with Smart hours on, plus small changes.${targetText(c) ? "" : " Set a target so it knows what good looks like."}`;
}

export function AutopilotCard({ clientId }: { clientId: string | null }) {
  const api = useApiClient();
  const access = useAccess();
  const plan = usePlan();
  const allowed = plan.has("automation");
  const canEdit = access.can("edit");
  const isOwner = access.can("workspace");
  const q = useApi((c) => c.getAutopilot(), [], { key: "autopilot" });
  const [editing, setEditing] = useState<AutopilotClient | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [limit, setLimit] = useState("");
  const { confirm, dialog } = useConfirm();
  useEffect(() => {
    if (q.data) setLimit(String(q.data.maxPct));
  }, [q.data]);

  if (q.error && !q.data) {
    return (
      <Card className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-neg">Couldn’t load Autopilot: {q.error}</span>
        <Button variant="secondary" size="sm" onClick={() => void q.refetch()}>
          Try again
        </Button>
      </Card>
    );
  }
  if (!q.data) return <Skeleton className="h-56 rounded-card" />;
  const s = q.data;
  const clients = s.clients.filter((c) => c.hasAccounts && (!clientId || c.id === clientId));

  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
      if (done) toast.success(done);
      await q.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "That didn't work");
    } finally {
      setBusy(null);
    }
  };
  const setMode = async (c: AutopilotClient, mode: PilotMode) => {
    if (mode === c.mode) return;
    if (mode === "AUTOPILOT") {
      const ok = await confirm({
        title: `Put ${c.name} on Autopilot?`,
        body: `Advertix will pause clear losers, move daily budgets by up to ${s.maxPct}% at a time toward ${targetText(c) ? "the target" : "what works"}, switch off costly hours on campaigns with smart hours, and scale A/B test winners, on its own. Each change is emailed and can be undone for 7 days in Activity.`,
        confirmLabel: "Turn on Autopilot",
      });
      if (!ok) return;
    }
    await run(`mode:${c.id}`, () => api.saveAutopilot({ clients: [{ id: c.id, mode }] }), mode === "AUTOPILOT" ? `${c.name} is on Autopilot` : mode === "SMALL" ? `${c.name}: small changes on their own` : `${c.name}: suggestions only`);
  };
  const n = Number(limit);
  const limitOk = Number.isInteger(n) && n >= 5 && n <= 50;

  return (
    <Card padded={false} className="flex flex-col gap-4 p-[22px]">
      <div className="flex flex-wrap items-start gap-3">
        <span className="mt-0.5 inline-flex h-8 w-8 flex-none items-center justify-center rounded-full bg-brand-soft text-brand" aria-hidden="true">
          <Gauge size={16} />
        </span>
        <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-0.5">
          <span className="text-base font-semibold">Autopilot</span>
          <span className="text-[13px] text-ink-2 [text-wrap:pretty]">
            Give each client a target. Every hour Advertix checks its active Meta and TikTok campaigns and ad sets (TikTok: ad groups) against it over the last 7 days and suggests pausing clear losers, cutting what runs above target and raising what beats it while it spends its budget. On Autopilot it applies them on its own. Every change is in{" "}
            <Link href="/activity" className="font-medium text-brand no-underline hover:underline">
              Activity
            </Link>{" "}
            with Undo for 7 days.
          </span>
        </div>
        {canEdit && (
          <Button variant="ghost" size="sm" icon={<RefreshCw size={14} />} loading={busy === "refresh"} onClick={() =>
              void run("refresh", async () => {
                // Say what the check found, not just that it ran.
                const s = await api.refreshAutopilot();
                const n = s.clients.reduce((sum, c) => sum + (c.targetCpa != null || c.targetRoas != null ? c.openCount : 0), 0);
                toast.success(n ? `Checked against the targets: ${n} change${n === 1 ? "" : "s"} suggested.` : "Checked against the targets: nothing to change right now. Campaigns are on target or don't have enough results yet.");
              })
            }>
            Check now
          </Button>
        )}
      </div>

      {!allowed && <UpgradeNote feature="automation" why="Targets and suggestions work on every plan. Small changes and Autopilot, where Advertix acts on its own, come with the Agency plan." />}
      {s.automationPaused && (
        <div className="flex items-start gap-2.5 rounded-ctl border border-warn/40 bg-warn-soft px-3.5 py-2.5 text-[13px]">
          <PauseCircle size={15} className="mt-0.5 flex-none text-warn" aria-hidden="true" />
          <span>All automation is paused in Settings, so Autopilot only suggests for now.</span>
        </div>
      )}

      {clients.length === 0 ? (
        <p className="m-0 rounded-ctl bg-surface-2 px-4 py-3 text-[13px] text-ink-2">
          No client with a Meta or TikTok ad account yet.{" "}
          <Link href="/connections" className="font-semibold text-brand no-underline hover:underline">
            Connect one
          </Link>
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-0 overflow-hidden rounded-ctl border border-line p-0">
          {clients.map((c) => {
            const target = targetText(c);
            return (
              <li key={c.id} className="flex flex-col gap-2.5 border-t border-line px-4 py-3.5 first:border-t-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span className="flex min-w-0 flex-[1_1_220px] flex-col">
                    <span className="truncate text-sm font-semibold">{c.name}</span>
                    <span className={cn("text-xs", target ? "text-ink-2" : "text-ink-3")}>
                      {target ?? "No target yet"}
                      {canEdit && (
                        <>
                          {" · "}
                          <button type="button" className="font-semibold text-brand hover:underline" onClick={() => setEditing(c)}>
                            {target ? "Change" : "Set target"}
                          </button>
                        </>
                      )}
                    </span>
                  </span>
                  <Segmented<PilotMode>
                    size="sm"
                    label={`What Advertix may do for ${c.name}`}
                    value={c.askFirst ? "OFF" : c.mode}
                    onChange={(m) => void setMode(c, m)}
                    options={MODES.map((m) => ({ value: m.value, label: m.label, disabled: !isOwner || busy !== null || (m.value !== "OFF" && (c.askFirst || !allowed)) }))}
                  />
                </div>
                <span className="text-xs text-ink-2 [text-wrap:pretty]">
                  {modeNote(c, s.autoApplyMaxPct, s.maxPct)}
                  {c.actions7d > 0 && (
                    <>
                      {" "}
                      <Link href="/activity" className="font-semibold text-brand no-underline hover:underline">
                        {c.actions7d} change{c.actions7d === 1 ? "" : "s"} by Autopilot this week
                      </Link>
                    </>
                  )}
                </span>
                {c.hasAccounts && (
                  <span className="flex items-start gap-1.5 text-xs text-ink-2 [text-wrap:pretty]">
                    <Clock size={12} className="mt-0.5 flex-none text-ink-3" aria-hidden="true" />
                    <span>
                      <strong className="font-semibold text-ink">Smart hours:</strong>{" "}
                      {smartHoursNote(c, s.hoursNeeds, c.mode === "AUTOPILOT" && !c.askFirst && allowed)}{" "}
                      <Link href={`/campaigns?client=${c.id}`} className="font-semibold text-brand no-underline hover:underline">
                        Campaigns
                      </Link>
                    </span>
                  </span>
                )}
                {c.hours.length > 0 && (
                  <div className="flex flex-col gap-1 rounded-lg bg-surface-2 px-3 py-2">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-2">
                      <Clock size={12} aria-hidden="true" /> Smart hours
                    </span>
                    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                      {c.hours.map((h) => (
                        <li key={h.campaignId} className="flex items-baseline gap-2 text-[13px]">
                          <Link href={`/campaigns/${h.campaignId}?tab=hours`} className="min-w-0 flex-1 truncate text-ink no-underline hover:underline">
                            {h.campaignName}
                          </Link>
                          <span className="flex-none text-xs text-ink-3">
                            off {hh(h.from)}–{hh(h.to)} daily{h.off ? " · off now" : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {c.openCount > 0 && (
                  <div className="flex flex-col gap-1 rounded-lg bg-surface-2 px-3 py-2">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-2">
                      <TargetIcon size={12} aria-hidden="true" /> {c.openCount} against the target now{c.mode === "AUTOPILOT" && !c.askFirst && allowed && !s.automationPaused ? " · Autopilot applies them once today's sync is in" : ""}
                    </span>
                    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                      {c.open.slice(0, 3).map((o) => (
                        <li key={o.id} className="flex items-baseline gap-2 text-[13px]">
                          <span className="min-w-0 flex-1 truncate">{o.title}</span>
                          {o.impact && <span className="flex-none text-xs text-ink-3">{o.impact}</span>}
                        </li>
                      ))}
                    </ul>
                    <Link href={`/dashboard?client=${c.id}#suggestions`} className="self-start text-xs font-semibold text-brand no-underline hover:underline">
                      Review in Suggestions
                    </Link>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
        Autopilot moves a daily budget by at most
        <span className="inline-flex items-center gap-1.5">
          <input
            type="number"
            inputMode="numeric"
            min={5}
            max={50}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            disabled={!isOwner || !allowed}
            aria-label="Autopilot limit, percent"
            aria-invalid={!limitOk}
            className={cn("h-9 w-20 rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:cursor-not-allowed disabled:bg-surface-2", !limitOk && "border-neg")}
          />
          %
        </span>
        at a time, once a day per campaign or ad set, never within 3 days of another budget change and never past a client&apos;s monthly budget.
        {isOwner && allowed && String(s.maxPct) !== limit && (
          <Button variant="secondary" size="sm" disabled={!limitOk} loading={busy === "limit"} onClick={() => void run("limit", () => api.saveAutopilot({ maxPct: n }), "Autopilot limit saved")}>
            Save
          </Button>
        )}
      </div>
      {!isOwner && <span className="text-xs text-ink-3">{access.why("workspace")}</span>}

      <TargetDialog client={editing} onClose={() => setEditing(null)} onSaved={() => void q.refetch()} />
      {dialog}
    </Card>
  );
}

function TargetDialog({ client, onClose, onSaved }: { client: AutopilotClient | null; onClose: () => void; onSaved: () => void }) {
  const api = useApiClient();
  const [result, setResult] = useState<TargetResult>("purchase");
  const [cpa, setCpa] = useState("");
  const [roas, setRoas] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!client) return;
    setResult(client.targetResult ?? "purchase");
    setCpa(client.targetCpa != null ? String(client.targetCpa) : "");
    setRoas(client.targetRoas != null ? String(client.targetRoas) : "");
  }, [client]);

  const c = cpa.trim() === "" ? null : Number(cpa);
  const r = roas.trim() === "" ? null : Number(roas);
  const why = c !== null && !(c > 0) ? "The cost per result must be a positive amount." : r !== null && !(r > 0) ? "The ROAS must be a positive number, e.g. 3." : null;
  const sym = currencySymbol(client?.currency ?? null);
  const one = RESULTS.find((x) => x.value === result)?.one ?? "result";

  const save = async () => {
    if (!client || why) return;
    setBusy(true);
    try {
      await api.saveClientTarget(client.id, { targetResult: c !== null ? result : null, targetCpa: c, targetRoas: r });
      toast.success(c === null && r === null ? "Target removed" : "Target saved. Suggestions are up to date.");
      onSaved();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save the target");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={!!client}
      onClose={() => !busy && onClose()}
      width={560}
      title={client ? `Target for ${client.name}` : "Target"}
      sub="What good looks like for this client. Advertix compares each active Meta and TikTok campaign and ad set (TikTok: ad group) that aims for this result against it. Leave a field empty to not use it."
      footer={
        <>
          {why && <span className="mr-auto text-xs text-neg">{why}</span>}
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} loading={busy} disabled={!!why}>
            Save target
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            A result is a
            <select value={result} onChange={(e) => setResult(e.target.value as TargetResult)} className={field}>
              {RESULTS.map((x) => (
                <option key={x.value} value={x.value}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Cost per {one}, at most
            <span className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">{sym}</span>
              <input type="number" inputMode="decimal" min={0} step="any" value={cpa} onChange={(e) => setCpa(e.target.value)} placeholder="e.g. 500" className={field} style={{ paddingLeft: `calc(${sym.length}ch + 1.25rem)` }} />
            </span>
          </label>
        </div>
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          ROAS, at least (purchase campaigns)
          <span className="relative max-w-[200px]">
            <input type="number" inputMode="decimal" min={0} step="any" value={roas} onChange={(e) => setRoas(e.target.value)} placeholder="e.g. 3" className={cn(field, "pr-8")} />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">x</span>
          </span>
          <span className="text-xs font-normal text-ink-2">Sales value ÷ spend. When set, purchase campaigns are judged by ROAS instead of cost per purchase.</span>
        </label>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-[13px] text-ink-2">
          <li>
            <strong className="text-ink">Pause</strong> when something spends over 3x the target cost per {one} without one (ROAS: 3 days of budget without a sale).
          </li>
          <li>
            <strong className="text-ink">Lower the budget</strong> when it runs 30% or more over the target cost (ROAS 30% under).
          </li>
          <li>
            <strong className="text-ink">Raise the budget</strong> when it beats the target by 20% or more (ROAS by 25%), has at least 3 results and spends 80% of its budget.
          </li>
          <li>Only things that delivered on at least 5 of the last 7 days, and not within 3 days of a budget change.</li>
        </ul>
        {client && <Pill tone="neutral" className="self-start">{`Money in ${client.currency ?? "the ad account's currency"}`}</Pill>}
      </div>
    </Dialog>
  );
}
