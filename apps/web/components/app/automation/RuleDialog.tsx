"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import { Plus, Sparkles, X } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type AutomationRule, type AutomationRuleInput, type RuleAction, type RuleLevel, type RuleMetric, type RulePreview } from "@/lib/api";
import { cn } from "@/lib/cn";
import { currencySymbol } from "@/lib/money";
import { useClientScope } from "@/components/app/shell/ClientContext";
import { useAccess } from "@/components/app/team/access";
import { usePlan } from "@/components/app/billing/plan";
import { Button, Checkbox, Dialog, IconButton, Segmented } from "@/components/app/ui";
import { ACTIONS, COOLDOWNS, LEVELS, LEVEL_WORD, METRICS, MONEY_METRICS, WINDOWS, describeRule, isBudget, windowWord } from "./rules";

/**
 * The rule builder: start from a template or blank, set the conditions and the
 * action, and see what it would do right now and how often it would have
 * acted in the last 30 days before saving. Meta and TikTok (TikTok calls ad
 * sets ad groups).
 */

type Cond = { metric: RuleMetric; op: "gt" | "lt"; value: string };
export type RuleForm = {
  name: string;
  /** "" = all clients. */
  clientId: string;
  level: RuleLevel;
  campaignIds: string[];
  conditions: Cond[];
  windowDays: number;
  action: RuleAction;
  actionPct: string;
  budgetLimit: string;
  cooldownHours: number;
  enabled: boolean;
};

const BLANK: RuleForm = { name: "", clientId: "", level: "AD_SET", campaignIds: [], conditions: [{ metric: "spend", op: "gt", value: "" }], windowDays: 3, action: "PAUSE", actionPct: "20", budgetLimit: "", cooldownHours: 24, enabled: true };

export const TEMPLATES: { key: string; title: string; body: string; form: Partial<RuleForm> }[] = [
  {
    key: "stop-loss",
    title: "Stop losers",
    body: "Pause ad sets that spent but brought no results in 3 days.",
    form: { name: "Stop losers", level: "AD_SET", conditions: [{ metric: "spend", op: "gt", value: "" }, { metric: "results", op: "lt", value: "1" }], windowDays: 3, action: "PAUSE", cooldownHours: 24 },
  },
  {
    key: "expensive",
    title: "Cut expensive ad sets",
    body: "Lower the budget 20% while cost per result runs above your target.",
    form: { name: "Cut expensive ad sets", level: "AD_SET", conditions: [{ metric: "cost_per_result", op: "gt", value: "" }], windowDays: 3, action: "BUDGET_DOWN", actionPct: "20", budgetLimit: "", cooldownHours: 48 },
  },
  {
    key: "scale",
    title: "Scale winners",
    body: "Raise the budget 15% while ROAS stays high, up to a limit you set.",
    form: { name: "Scale winners", level: "AD_SET", conditions: [{ metric: "roas", op: "gt", value: "3" }, { metric: "results", op: "gt", value: "2" }], windowDays: 3, action: "BUDGET_UP", actionPct: "15", budgetLimit: "", cooldownHours: 72 },
  },
  {
    key: "tired",
    title: "Pause tired ads",
    body: "Pause ads people have seen too often once their click-through drops.",
    form: { name: "Pause tired ads", level: "AD", conditions: [{ metric: "frequency", op: "gt", value: "4" }, { metric: "ctr", op: "lt", value: "0.8" }], windowDays: 7, action: "PAUSE", cooldownHours: 24 },
  },
  {
    key: "watch",
    title: "Watch costs",
    body: "Email the team when a campaign's cost per result passes a limit. Changes nothing.",
    form: { name: "Watch costs", level: "CAMPAIGN", conditions: [{ metric: "cost_per_result", op: "gt", value: "" }], windowDays: 1, action: "NOTIFY", cooldownHours: 24 },
  },
];

const field = "h-10 w-full rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:cursor-not-allowed disabled:bg-surface-2";
const num = (s: string) => (s.trim() === "" ? NaN : Number(s));

const fromRule = (r: AutomationRule): RuleForm => ({
  name: r.name,
  clientId: r.clientId ?? "",
  level: r.level,
  campaignIds: r.campaigns.filter((c) => c.name !== "Deleted campaign").map((c) => c.id),
  conditions: r.conditions.map((c) => ({ metric: c.metric, op: c.op, value: String(c.value) })),
  windowDays: r.windowDays,
  action: r.action,
  actionPct: r.actionPct != null ? String(r.actionPct) : "20",
  budgetLimit: r.budgetLimit != null ? String(r.budgetLimit) : "",
  cooldownHours: r.cooldownHours,
  enabled: r.enabled,
});

/** The first problem with the form, in words (null: ready). */
function problem(f: RuleForm, limited: boolean): string | null {
  if (!f.name.trim()) return "Give the rule a name.";
  if (limited && !f.clientId) return "Pick one of your clients.";
  for (const c of f.conditions) {
    const v = num(c.value);
    if (!Number.isFinite(v) || v < 0) return `Set a number for ${METRICS.find((m) => m.value === c.metric)?.label.toLowerCase()}.`;
    if (c.metric === "ctr" && v > 100) return "CTR is a percentage, between 0 and 100.";
  }
  if (isBudget(f.action)) {
    const p = num(f.actionPct);
    if (!Number.isInteger(p) || p < 1 || p > 50) return "Change the budget by 1% to 50% at a time.";
    const l = num(f.budgetLimit);
    if (f.action === "BUDGET_UP" && !(l > 0)) return "Set the highest daily budget the rule may raise to.";
    if (f.budgetLimit.trim() && !(l > 0)) return "The budget limit must be a positive amount.";
  }
  return null;
}

function toInput(f: RuleForm): AutomationRuleInput {
  const budget = isBudget(f.action);
  return {
    name: f.name.trim(),
    clientId: f.clientId || null,
    level: f.level,
    campaignIds: f.campaignIds,
    conditions: f.conditions.map((c) => ({ metric: c.metric, op: c.op, value: Number(c.value) })),
    windowDays: f.windowDays,
    action: f.action,
    actionPct: budget ? Number(f.actionPct) : null,
    budgetLimit: budget && f.budgetLimit.trim() ? Number(f.budgetLimit) : null,
    cooldownHours: f.cooldownHours,
    enabled: f.enabled,
  };
}

export function RuleDialog({ open, onClose, rule, template, onSaved }: { open: boolean; onClose: () => void; rule: AutomationRule | null; template: string | null; onSaved: () => void }) {
  const api = useApiClient();
  const access = useAccess();
  const plan = usePlan();
  const allowed = plan.has("automation");
  const { clients, clientId: scopeClientId } = useClientScope();
  const [form, setForm] = useState<RuleForm>(BLANK);
  const [busy, setBusy] = useState(false);
  const [showCampaigns, setShowCampaigns] = useState(false);

  // Fresh form on each open: the rule being edited, else a template, else blank (scoped to the client picked in the header).
  useEffect(() => {
    if (!open) return;
    setShowCampaigns(Boolean(rule?.campaigns.length));
    if (rule) return setForm(fromRule(rule));
    const t = TEMPLATES.find((x) => x.key === template);
    const clientId = scopeClientId ?? (access.limited ? clients[0]?.id ?? "" : "");
    setForm({ ...BLANK, ...(t?.form ?? {}), clientId, enabled: allowed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rule, template]);

  const set = (p: Partial<RuleForm>) => setForm((f) => ({ ...f, ...p }));
  const setCond = (i: number, p: Partial<Cond>) => set({ conditions: form.conditions.map((c, j) => (j === i ? { ...c, ...p } : c)) });

  // Campaigns to narrow the rule to: the client's Meta and TikTok campaigns that are live there.
  const campaignsQ = useApi((c) => (open ? c.getCampaigns({ platform: "META,TIKTOK", limit: 200, clientId: form.clientId || undefined }) : Promise.resolve(null)), [open, form.clientId], { key: "rule-campaigns" });
  const campaigns = useMemo(() => (campaignsQ.data?.campaigns ?? []).filter((c) => c.externalId && (c.status === "ACTIVE" || c.status === "PAUSED" || form.campaignIds.includes(c.id))), [campaignsQ.data, form.campaignIds]);
  const currencies = [...new Set(campaigns.map((c) => c.adAccount?.currency).filter((x): x is string => !!x))];
  const currency = currencies.length === 1 ? currencies[0] : null;

  const why = problem(form, access.limited);
  const input = why ? null : toInput(form);

  // Live preview, a moment after the last change.
  const [preview, setPreview] = useState<{ data: RulePreview | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: false });
  const seq = useRef(0);
  const key = input ? JSON.stringify({ ...input, enabled: false, name: "x" }) : null;
  useEffect(() => {
    if (!open || !input) return setPreview({ data: null, error: null, loading: false });
    const n = ++seq.current;
    setPreview((p) => ({ ...p, loading: true }));
    const t = window.setTimeout(() => {
      const { enabled: _enabled, ...draft } = input;
      api
        .previewRule(draft)
        .then((data) => n === seq.current && setPreview({ data, error: null, loading: false }))
        .catch((err) => n === seq.current && setPreview({ data: null, error: err instanceof Error ? err.message : "Couldn't check the rule", loading: false }));
    }, 600);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key]);

  const close = () => {
    if (!busy) onClose();
  };
  const save = async () => {
    if (!input) return;
    setBusy(true);
    try {
      if (rule) await api.updateRule(rule.id, input);
      else await api.createRule(input);
      toast.success(rule ? "Rule saved" : input.enabled ? "Rule saved and on. Advertix checks it every hour." : "Rule saved (off)");
      onSaved();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save the rule");
    } finally {
      setBusy(false);
    }
  };

  const budget = isBudget(form.action);
  const sym = currency ? currencySymbol(currency) : null;
  const moneyHint = currency ? null : "In each ad account's own currency.";

  return (
    <Dialog
      open={open}
      onClose={close}
      width={760}
      title={rule ? "Edit rule" : "New automation rule"}
      sub="Advertix checks the rule every hour on completed days (each ad account's time zone) and acts on active Meta and TikTok campaigns, ad sets (TikTok: ad groups) or ads. Every change is in Activity with Undo for 7 days."
      footer={
        <>
          {why && <span className="mr-auto text-xs text-ink-2">{why}</span>}
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} loading={busy} disabled={!input}>
            {rule ? "Save rule" : form.enabled ? "Save and turn on" : "Save rule"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {!rule && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Start from a template">
            {TEMPLATES.map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setForm((f) => ({ ...BLANK, ...t.form, clientId: f.clientId, campaignIds: f.campaignIds, enabled: f.enabled }))}
                title={t.body}
                className={cn("rounded-full border px-3 py-1 text-xs font-semibold transition-colors", form.name === t.form.name ? "border-brand bg-brand-soft text-brand-ink" : "border-line-2 bg-surface text-ink-2 hover:border-brand hover:text-ink")}
              >
                {t.title}
              </button>
            ))}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Name
            <input value={form.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Stop losers" className={field} />
          </label>
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Client
            <select value={form.clientId} onChange={(e) => set({ clientId: e.target.value, campaignIds: [] })} className={field}>
              {!access.limited && <option value="">All clients</option>}
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-col gap-1.5 text-sm font-medium">
          Looks at
          <Segmented<RuleLevel>
            label="Looks at"
            value={form.level}
            onChange={(level) => set({ level, ...(level === "AD" && budget ? { action: "PAUSE" as const } : {}) })}
            options={LEVELS.map((l) => ({ value: l.value, label: l.label }))}
          />
          <span className="text-xs font-normal text-ink-2">
            {showCampaigns ? (
              <>Only the campaigns picked below.</>
            ) : (
              <>
                Every active Meta and TikTok campaign{form.clientId ? " of this client" : ""}, including new ones.{" "}
                <button type="button" className="font-semibold text-brand hover:underline" onClick={() => setShowCampaigns(true)}>
                  Pick campaigns
                </button>
              </>
            )}
          </span>
          {showCampaigns && (
            <div className="flex flex-col gap-1 rounded-ctl border border-line p-2">
              {campaignsQ.loading && !campaignsQ.data ? (
                <span className="px-1 py-1 text-[13px] font-normal text-ink-3">Loading campaigns…</span>
              ) : campaigns.length === 0 ? (
                <span className="px-1 py-1 text-[13px] font-normal text-ink-3">No Meta or TikTok campaigns live{form.clientId ? " for this client" : ""} yet.</span>
              ) : (
                <ul className="m-0 flex max-h-[168px] list-none flex-col gap-0.5 overflow-y-auto p-0">
                  {campaigns.map((c) => (
                    <li key={c.id}>
                      <Checkbox
                        checked={form.campaignIds.includes(c.id)}
                        onChange={(on) => set({ campaignIds: on ? [...form.campaignIds, c.id] : form.campaignIds.filter((x) => x !== c.id) })}
                        label={
                          <span className="text-[13px] font-normal">
                            {c.name}
                            {c.status !== "ACTIVE" && <span className="text-ink-3"> ({c.status.toLowerCase()})</span>}
                          </span>
                        }
                      />
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                className="self-start px-1 text-xs font-semibold text-brand hover:underline"
                onClick={() => {
                  set({ campaignIds: [] });
                  setShowCampaigns(false);
                }}
              >
                Use all campaigns instead
              </button>
            </div>
          )}
        </div>

        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1.5 text-sm font-medium">When, over {windowWord(form.windowDays)}</legend>
          {form.conditions.map((c, i) => {
            const meta = METRICS.find((m) => m.value === c.metric);
            const unit = MONEY_METRICS.includes(c.metric) ? sym : c.metric === "ctr" ? "%" : c.metric === "roas" ? "x" : null;
            return (
              <div key={i} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  {i > 0 && <span className="w-9 text-xs font-semibold uppercase text-ink-3">and</span>}
                  <select aria-label="Metric" value={c.metric} onChange={(e) => setCond(i, { metric: e.target.value as RuleMetric })} className={cn(field, "w-auto min-w-[180px] flex-1")}>
                    {METRICS.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <select aria-label="Comparison" value={c.op} onChange={(e) => setCond(i, { op: e.target.value as "gt" | "lt" })} className={cn(field, "w-auto")}>
                    <option value="gt">is more than</option>
                    <option value="lt">is less than</option>
                  </select>
                  <span className="relative w-[150px]">
                    {unit && unit !== "%" && unit !== "x" && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">{unit}</span>}
                    <input
                      aria-label="Value"
                      type="number"
                      inputMode="decimal"
                      min={0}
                      step="any"
                      value={c.value}
                      onChange={(e) => setCond(i, { value: e.target.value })}
                      placeholder={MONEY_METRICS.includes(c.metric) ? "amount" : "number"}
                      className={cn(field, (unit === "%" || unit === "x") && "pr-7")}
                      // Room for the currency, however long ("$", "PKR", "CHF").
                      style={unit && unit !== "%" && unit !== "x" ? { paddingLeft: `calc(${unit.length}ch + 1.25rem)` } : undefined}
                    />
                    {(unit === "%" || unit === "x") && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">{unit}</span>}
                  </span>
                  {form.conditions.length > 1 && (
                    <IconButton label="Remove condition" size={32} onClick={() => set({ conditions: form.conditions.filter((_, j) => j !== i) })}>
                      <X size={14} />
                    </IconButton>
                  )}
                </div>
                {(meta?.hint || (MONEY_METRICS.includes(c.metric) && moneyHint)) && <span className={cn("text-xs text-ink-3", i > 0 && "sm:pl-11")}>{[meta?.hint, MONEY_METRICS.includes(c.metric) ? moneyHint : null].filter(Boolean).join(" ")}</span>}
              </div>
            );
          })}
          {form.conditions.length < 5 && (
            <Button variant="ghost" size="sm" icon={<Plus size={14} />} className="self-start" onClick={() => set({ conditions: [...form.conditions, { metric: "results", op: "lt", value: "" }] })}>
              Add condition
            </Button>
          )}
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Segmented<number> size="sm" label="Over" value={form.windowDays} onChange={(windowDays) => set({ windowDays })} options={WINDOWS.map((d) => ({ value: d, label: d === 1 ? "Yesterday" : `${d} days` }))} />
            <span className="text-xs text-ink-2">Completed days only. Anything with no impressions in that time is left alone.</span>
          </div>
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Then
            <select value={form.action} onChange={(e) => set({ action: e.target.value as RuleAction, ...(isBudget(e.target.value as RuleAction) && form.cooldownHours < 24 ? { cooldownHours: 24 } : {}) })} className={field}>
              {ACTIONS.filter((a) => !(form.level === "AD" && isBudget(a.value))).map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
            {form.level === "AD" && <span className="text-xs font-normal text-ink-2">Ads have no budget of their own; use ad sets or campaigns to change budgets.</span>}
          </label>
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Then wait before acting on the same {LEVEL_WORD[form.level]} again
            <select value={form.cooldownHours} onChange={(e) => set({ cooldownHours: Number(e.target.value) })} className={field}>
              {COOLDOWNS.filter((c) => !budget || c.value >= 24).map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {budget && (
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              By
              <span className="relative">
                <input type="number" inputMode="numeric" min={1} max={50} value={form.actionPct} onChange={(e) => set({ actionPct: e.target.value })} className={cn(field, "pr-8")} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">%</span>
              </span>
              <span className="text-xs font-normal text-ink-2">1% to 50% per change. One automatic budget change per {LEVEL_WORD[form.level]} a day, across all automation.</span>
            </label>
            <label className="flex flex-col gap-1.5 text-sm font-medium">
              {form.action === "BUDGET_UP" ? "Never above (daily)" : "Never below (daily, optional)"}
              <span className="relative">
                {sym && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">{sym}</span>}
                <input type="number" inputMode="decimal" min={0} step="any" value={form.budgetLimit} onChange={(e) => set({ budgetLimit: e.target.value })} placeholder={form.action === "BUDGET_UP" ? "required" : "platform minimum"} className={field} style={sym ? { paddingLeft: `calc(${sym.length}ch + 1.25rem)` } : undefined} />
              </span>
              <span className="text-xs font-normal text-ink-2">{form.action === "BUDGET_UP" ? "The highest daily budget this rule may set, so it can't keep raising." : "Without a floor, budgets stop at the ad account's minimum (TikTok in US dollars: $20 an ad group, $50 a campaign)."} {moneyHint}</span>
            </label>
          </div>
        )}

        <PreviewBox preview={preview} input={input} why={why} currency={currency} />

        <Checkbox
          checked={form.enabled}
          disabled={!allowed}
          onChange={(enabled) => set({ enabled })}
          label={
            <span className="text-sm">
              {rule ? "Rule is on" : "Turn the rule on when saved"}
              {!allowed && <span className="text-ink-3"> (needs the Agency plan; you can save it switched off)</span>}
            </span>
          }
        />
      </div>
    </Dialog>
  );
}

function PreviewBox({ preview, input, why, currency }: { preview: { data: RulePreview | null; error: string | null; loading: boolean }; input: AutomationRuleInput | null; why: string | null; currency: string | null }) {
  const p = preview.data;
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-brand-soft px-4 py-3" aria-live="polite">
      <span className="flex items-center gap-1.5 text-xs font-semibold text-brand-ink">
        <Sparkles size={13} aria-hidden="true" /> What it would do
        {preview.loading && <span className="font-normal text-ink-3">· checking…</span>}
      </span>
      {!input ? (
        <span className="text-[13px] text-ink-2">{why}</span>
      ) : preview.error ? (
        <span className="text-[13px] text-neg">{preview.error}</span>
      ) : !p ? (
        <span className="text-[13px] text-ink-2">Checking your campaigns…</span>
      ) : (
        <>
          <span className="text-[13px] text-ink [text-wrap:pretty]">{describeRule(input, currency)}</span>
          <span className="text-[13px] text-ink [text-wrap:pretty]">
            {p.targets === 0
              ? `Nothing to check right now: no active ${LEVEL_WORD[input.level]}s on Meta or TikTok in this rule's scope.`
              : `${p.matchCount ? `Matches ${p.matchCount} of ${p.targets} active ${LEVEL_WORD[input.level]}s now.` : `Matches none of the ${p.targets} active ${LEVEL_WORD[input.level]}s now.`} In the last ${p.history.days} days it would have acted ${p.history.firings} time${p.history.firings === 1 ? "" : "s"}${p.history.firings ? ` on ${p.history.targets} of them` : ""}.`}
          </span>
          {p.matches.length > 0 && (
            <ul className="m-0 flex max-h-[180px] list-none flex-col gap-1 overflow-y-auto p-0">
              {p.matches.map((m) => (
                <li key={m.id} className="flex flex-col rounded-lg bg-surface px-3 py-2 text-[13px]">
                  <span className="truncate font-semibold">
                    {m.name}
                    {m.level !== "CAMPAIGN" && <span className="font-normal text-ink-3"> · {m.campaignName}</span>}
                  </span>
                  <span className="text-xs text-ink-2">
                    {m.valuesText} → <strong className={cn("font-semibold", m.would.startsWith("Can't") ? "text-neg" : "text-ink")}>{m.would}</strong>
                  </span>
                </li>
              ))}
              {p.matchCount > p.matches.length && <li className="text-xs text-ink-3">…and {p.matchCount - p.matches.length} more</li>}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
