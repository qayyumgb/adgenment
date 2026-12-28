"use client";

import { useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { History, PauseCircle, Pencil, Plus, Trash2, Zap } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type AutomationRule, type RuleFiring } from "@/lib/api";
import { cn } from "@/lib/cn";
import { timeAgo } from "@/lib/time";
import { PageBody, PageHeader } from "@/components/app/shell/PageHeader";
import { useClientScope } from "@/components/app/shell/ClientContext";
import { useAccess } from "@/components/app/team/access";
import { usePlan } from "@/components/app/billing/plan";
import { UpgradeNote } from "@/components/app/billing/Upgrade";
import { Button, Card, Drawer, EmptyState, Pill, Skeleton, Toggle, useConfirm, type PillTone } from "@/components/app/ui";
import { RuleDialog, TEMPLATES } from "@/components/app/automation/RuleDialog";
import { describeRule } from "@/components/app/automation/rules";
import { AutopilotCard } from "@/components/app/automation/AutopilotCard";

/**
 * Automation (Meta and TikTok): rules someone writes ("when an ad set's spend is
 * above X with no results over 3 days, pause it"), checked every hour. Each
 * rule shows what it does, when it last acted and its history; changes are in
 * Activity with Undo for 7 days. Owners and media buyers make rules; switching
 * one on needs the Agency plan.
 */

const OUTCOME: Record<RuleFiring["outcome"], { label: string; tone: PillTone }> = {
  DONE: { label: "Changed", tone: "pos" },
  NOTIFIED: { label: "Told the team", tone: "brand" },
  SKIPPED: { label: "Skipped", tone: "muted" },
  FAILED: { label: "Failed", tone: "neg" },
};

function FiringRow({ f, showRule }: { f: RuleFiring; showRule: boolean }) {
  const o = OUTCOME[f.outcome];
  return (
    <li className="flex flex-col gap-1 border-t border-line px-4 py-3 first:border-t-0">
      <span className="flex flex-wrap items-center gap-2 text-[13px]">
        <Pill tone={o.tone}>{o.label}</Pill>
        <span className="min-w-0 truncate font-semibold">{f.targetName}</span>
        {showRule && <span className="text-ink-3">· {f.ruleName}</span>}
        <span className="flex-1" />
        <span className="text-xs text-ink-3">{timeAgo(f.createdAt)}</span>
      </span>
      <span className="text-xs text-ink-2 [text-wrap:pretty]">
        {f.detail}
        {f.changeLogId && (
          <>
            {" "}
            <Link href="/activity" className="font-semibold text-brand no-underline hover:underline">
              Undo in Activity
            </Link>
          </>
        )}
      </span>
    </li>
  );
}

function RuleCard({ r, canEdit, allowed, busy, onToggle, onEdit, onHistory, onDelete, showClient }: { r: AutomationRule; canEdit: boolean; allowed: boolean; busy: boolean; onToggle: (on: boolean) => void; onEdit: () => void; onHistory: () => void; onDelete: () => void; showClient: boolean }) {
  const scope = [showClient ? (r.clientName ?? "All clients") : null, r.campaigns.length ? `${r.campaigns.length} campaign${r.campaigns.length === 1 ? "" : "s"}: ${r.campaigns.map((c) => c.name).slice(0, 2).join(", ")}${r.campaigns.length > 2 ? "…" : ""}` : "All active Meta and TikTok campaigns"].filter(Boolean);
  const status = !r.enabled ? "Off" : r.lastFiredAt ? `Last acted ${timeAgo(r.lastFiredAt)}` : r.lastRunAt ? `Checked ${timeAgo(r.lastRunAt)}, nothing matched yet` : "On, first check within the hour";
  const blockOn = !r.enabled && !allowed;
  return (
    <Card className={cn("flex flex-col gap-3", !r.enabled && "bg-surface-2")}>
      <div className="flex items-start gap-3">
        <Toggle checked={r.enabled} onChange={onToggle} label={`${r.name}: ${r.enabled ? "on" : "off"}`} disabled={!canEdit || busy || blockOn} className="mt-0.5" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-semibold">{r.name}</span>
          <span className="text-[13px] text-ink-2">{scope.join(" · ")}</span>
        </div>
        {r.firings7d > 0 && <Pill tone="brand">{r.firings7d}× this week</Pill>}
      </div>
      <p className="m-0 text-[13px] text-ink [text-wrap:pretty]">{describeRule(r, r.currency ?? null)}</p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-3">{status}</span>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" icon={<History size={14} />} onClick={onHistory}>
          History
        </Button>
        {canEdit && (
          <>
            <Button variant="ghost" size="sm" icon={<Pencil size={14} />} onClick={onEdit}>
              Edit
            </Button>
            <Button variant="ghost" size="sm" icon={<Trash2 size={14} />} onClick={onDelete} disabled={busy}>
              Delete
            </Button>
          </>
        )}
      </div>
    </Card>
  );
}

export default function AutomationPage() {
  const api = useApiClient();
  const { clientId, client, hasMultiple } = useClientScope();
  const access = useAccess();
  const canEdit = access.can("edit");
  const plan = usePlan();
  const allowed = plan.has("automation");
  const rulesQ = useApi((c) => c.getRules(), [], { key: "automation-rules" });
  const historyQ = useApi((c) => c.getRuleHistory({ limit: 30 }), [], { key: "automation-rule-history" });
  const safetyQ = useApi((c) => c.getSafetySettings(), [], { key: "safety-settings" });
  const [editing, setEditing] = useState<{ rule: AutomationRule | null; template: string | null } | null>(null);
  const [historyOf, setHistoryOf] = useState<AutomationRule | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  // A client picked in the header shows its rules and the ones for all clients.
  const rules = (rulesQ.data ?? []).filter((r) => !clientId || !r.clientId || r.clientId === clientId);
  const on = rules.filter((r) => r.enabled).length;
  const scopeName = client ? client.name : hasMultiple ? "All clients" : "Your workspace";
  const paused = safetyQ.data?.automationPaused ?? false;
  const refresh = () => Promise.all([rulesQ.refetch(), historyQ.refetch()]);

  const act = async (id: string, fn: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(id);
    try {
      await fn();
      if (done) toast.success(done);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "That didn't work");
    } finally {
      setBusy(null);
    }
  };
  const onDelete = async (r: AutomationRule) => {
    if (!(await confirm({ title: `Delete “${r.name}”?`, body: "The rule and its history go. Changes it already made stay, and can still be undone in Activity for 7 days.", confirmLabel: "Delete rule", danger: true }))) return;
    await act(r.id, () => api.deleteRule(r.id), "Rule deleted");
  };

  const history = (historyQ.data ?? []).filter((f) => !clientId || rules.some((r) => r.id === f.ruleId));

  return (
    <>
      <PageHeader
        kicker={`${scopeName} · automation`}
        title="Automation"
        summary={rules.length ? `${on} rule${on === 1 ? "" : "s"} on${rules.length > on ? ` · ${rules.length - on} off` : ""}` : "Autopilot and rules that watch your Meta and TikTok campaigns for you"}
        actions={
          canEdit && (
            <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => setEditing({ rule: null, template: null })}>
              New rule
            </Button>
          )
        }
      />
      <PageBody className="max-w-[960px] gap-4">
        {paused && (
          <div className="flex items-start gap-3 rounded-ctl border border-warn/40 bg-warn-soft px-4 py-3">
            <PauseCircle size={16} className="mt-0.5 flex-none text-warn" aria-hidden="true" />
            <span className="text-[13px] text-ink">
              <strong>All automation is paused</strong>, so no rule acts until it&apos;s switched back on in{" "}
              <Link href="/settings?tab=ai#automation" className="font-semibold text-brand no-underline hover:underline">
                Settings
              </Link>
              .
            </span>
          </div>
        )}

        <AutopilotCard clientId={clientId} />

        <div className="mt-2 flex flex-wrap items-end justify-between gap-2">
          <span className="flex flex-col gap-0.5">
            <span className="text-base font-semibold">Your rules</span>
            <span className="text-[13px] text-ink-2">Your own “when this, do that” checks, for anything the target doesn’t cover.</span>
          </span>
        </div>
        {!allowed && <UpgradeNote feature="automation" why="You can write and preview rules now; switching them on needs the Agency plan." />}
        {rulesQ.loading && !rulesQ.data ? (
          <>
            <Skeleton className="h-36 rounded-card" />
            <Skeleton className="h-36 rounded-card" />
          </>
        ) : rulesQ.error && !rulesQ.data ? (
          <Card>
            <EmptyState title="Rules didn't load" body={rulesQ.error} action={<Button variant="secondary" size="sm" onClick={() => void rulesQ.refetch()}>Try again</Button>} />
          </Card>
        ) : rules.length === 0 ? (
          <Card className="flex flex-col gap-4">
            <EmptyState
              icon={<Zap size={20} />}
              title="No rules yet"
              body="A rule watches your Meta and TikTok campaigns, ad sets (TikTok: ad groups) or ads every hour and acts when its conditions hold: pause what's losing money, move budget toward what works, or tell the team. Start from one of these:"
            />
            <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
              {TEMPLATES.map((t) => (
                <li key={t.key}>
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => setEditing({ rule: null, template: t.key })}
                    className="flex h-full w-full flex-col gap-0.5 rounded-xl border border-line bg-surface px-4 py-3 text-left transition-colors hover:border-brand disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span className="text-sm font-semibold">{t.title}</span>
                    <span className="text-[13px] text-ink-2">{t.body}</span>
                  </button>
                </li>
              ))}
            </ul>
            {!canEdit && <span className="text-xs text-ink-3">{access.why("edit")}</span>}
          </Card>
        ) : (
          rules.map((r) => (
            <RuleCard
              key={r.id}
              r={r}
              canEdit={canEdit}
              allowed={allowed}
              busy={busy === r.id}
              showClient={hasMultiple && !clientId}
              onToggle={(v) => void act(r.id, () => api.setRuleEnabled(r.id, v), v ? "Rule on. Advertix checks it every hour." : "Rule off")}
              onEdit={() => setEditing({ rule: r, template: null })}
              onHistory={() => setHistoryOf(r)}
              onDelete={() => void onDelete(r)}
            />
          ))
        )}

        {history.length > 0 && (
          <Card padded={false} className="flex flex-col">
            <div className="flex flex-col gap-0.5 px-4 pb-2 pt-4">
              <span className="text-base font-semibold">Recent activity</span>
              <span className="text-[13px] text-ink-2">What your rules did, newest first. Changes can be undone in Activity for 7 days; an undone change keeps that rule off that ad until the rule is edited.</span>
            </div>
            <ul className="m-0 list-none p-0">
              {history.slice(0, 15).map((f) => (
                <FiringRow key={f.id} f={f} showRule />
              ))}
            </ul>
          </Card>
        )}

        <p className="m-0 text-xs text-ink-3">
          Rules use completed days in each ad account&apos;s time zone, and only once the day&apos;s sync is in. A rule waits out its cooldown after acting, makes at most one automatic budget change per ad set or campaign a day, never raises a budget while the monthly-cap safety rule holds a client, and only tells the team for “Ask first” clients. Changes are emailed to owners and media buyers. Works on Meta and TikTok; on TikTok, ad sets are ad groups.
        </p>
      </PageBody>

      <RuleDialog open={!!editing} onClose={() => setEditing(null)} rule={editing?.rule ?? null} template={editing?.template ?? null} onSaved={() => void refresh()} />
      <RuleHistoryDrawer rule={historyOf} onClose={() => setHistoryOf(null)} />
      {dialog}
    </>
  );
}

function RuleHistoryDrawer({ rule, onClose }: { rule: AutomationRule | null; onClose: () => void }) {
  const q = useApi((c) => (rule ? c.getRuleHistory({ ruleId: rule.id, limit: 100 }) : Promise.resolve(null)), [rule?.id], { key: "automation-rule-history-one" });
  const list = q.data ?? [];
  return (
    <Drawer open={!!rule} onClose={onClose} title={rule ? `History: ${rule.name}` : "History"} sub="Every time the rule matched, newest first." width={480}>
      {q.loading && !q.data ? (
        <Skeleton className="h-40 rounded-card" />
      ) : q.error ? (
        <p className="m-0 text-sm text-neg">{q.error}</p>
      ) : list.length === 0 ? (
        <EmptyState title="Nothing yet" body="When the rule matches something, it shows here: what changed, who was told, or why it was skipped." />
      ) : (
        <ul className="m-0 list-none rounded-card border border-line p-0">
          {list.map((f) => (
            <FiringRow key={f.id} f={f} showRule={false} />
          ))}
        </ul>
      )}
    </Drawer>
  );
}
