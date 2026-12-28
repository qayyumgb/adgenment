"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { ChevronDown, Lightbulb } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type CommandReview, type TopicStatus, type UnmetGap, type UnmetTopic } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Card, EmptyState, Pill, Segmented, Skeleton, type PillTone } from "@/components/app/ui";

/**
 * Superadmin › Requests: what Advertix Command couldn't do, grouped by topic,
 * most asked first. "Asked for it" counts taps on "Ask for this", the
 * strongest signal. Mark a topic Planned, Done or Won't do; one that people
 * keep asking for after that shows how many times since.
 */

const DAY = 86_400_000;
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
function ago(iso: string) {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 3_600_000) return "within the hour";
  if (ms < DAY) return `${Math.round(ms / 3_600_000)} h ago`;
  const d = Math.round(ms / DAY);
  return d < 31 ? `${d} day${d === 1 ? "" : "s"} ago` : date(iso);
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const STATUS: Record<TopicStatus, { label: string; tone: PillTone }> = {
  OPEN: { label: "Open", tone: "muted" },
  PLANNED: { label: "Planned", tone: "brand" },
  DONE: { label: "Done", tone: "pos" },
  WONT: { label: "Won't do", tone: "neutral" },
};
const GAP: Record<UnmetGap, { label: string; tone: PillTone }> = {
  unsupported: { label: "Can't do yet", tone: "muted" },
  blocked: { label: "Blocked", tone: "warn" },
  question: { label: "Stopped at a question", tone: "neutral" },
};

/** The nightly lesson review's verdict (not-about-ads ones are left out of this list). */
const REVIEW: Partial<Record<CommandReview, { label: string; tone: PillTone }>> = {
  doable: { label: "Lesson drafted", tone: "brand" },
  new_feature: { label: "New feature", tone: "pos" },
  unclear: { label: "Unclear", tone: "muted" },
};

function kindsLine(k: UnmetTopic["kinds"]) {
  return [k.unsupported && `${k.unsupported} can't do yet`, k.blocked && `${k.blocked} blocked`, k.question && `${k.question} stopped at a question`].filter(Boolean).join(" · ");
}

function TopicRow({ t, open, onToggle, onStatus, saving }: { t: UnmetTopic; open: boolean; onToggle: () => void; onStatus: (s: TopicStatus) => void; saving: boolean }) {
  const s = STATUS[t.status];
  return (
    <li className="border-b border-line last:border-b-0">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5 text-left hover:bg-surface-2">
        <span className="flex min-w-0 flex-[1_1_280px] flex-col gap-0.5">
          <span className="font-semibold">{t.topic}</span>
          <span className="text-xs text-ink-3">
            {plural(t.count, "time")} · {plural(t.workspaces, "workspace")} · last {ago(t.lastAt)}
          </span>
          <span className="text-xs text-ink-3">{kindsLine(t.kinds)}</span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          {t.requests > 0 && (
            <Pill tone="brand">
              <Lightbulb size={12} aria-hidden="true" /> {t.requests} asked for it
            </Pill>
          )}
          {t.newSince > 0 && <Pill tone="warn">{t.newSince} since marked</Pill>}
          <Pill tone={s.tone}>{s.label}</Pill>
          <ChevronDown size={16} className={cn("text-ink-3 transition-transform", open && "rotate-180")} aria-hidden="true" />
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-3 border-t border-line bg-surface-2 px-5 py-4">
          <span className="flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
            <Segmented<TopicStatus>
              label="Status"
              size="sm"
              value={t.status}
              onChange={(v) => !saving && v !== t.status && onStatus(v)}
              options={(Object.keys(STATUS) as TopicStatus[]).map((k) => ({ value: k, label: STATUS[k].label }))}
            />
            {t.statusAt && t.status !== "OPEN" && (
              <span>
                Marked by {t.statusBy ?? "superadmin"} on {date(t.statusAt)}
              </span>
            )}
          </span>
          <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-ctl border border-line bg-surface p-0">
            {t.examples.map((e) => (
              <li key={e.id} className="flex flex-col gap-1 px-3 py-2.5 text-sm">
                <span className="font-medium [text-wrap:pretty]">“{e.text}”</span>
                {e.why && <span className="text-ink-2 [text-wrap:pretty]">{e.why}</span>}
                {e.requested && (
                  <span className="flex items-start gap-1.5 text-brand-ink [text-wrap:pretty]">
                    <Lightbulb size={14} className="mt-0.5 flex-none" aria-hidden="true" />
                    {e.note ? `Asked for it: “${e.note}”` : "Asked for it"}
                  </span>
                )}
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                  <Pill tone={GAP[e.gap].tone} className="text-[11px]">
                    {GAP[e.gap].label}
                  </Pill>
                  {e.review && REVIEW[e.review] && (
                    <Pill tone={REVIEW[e.review]!.tone} className="text-[11px]">
                      {REVIEW[e.review]!.label}
                    </Pill>
                  )}
                  {e.workspace} · {e.by} · {date(e.at)}
                </span>
              </li>
            ))}
          </ul>
          {t.count > t.examples.length && <span className="text-xs text-ink-3">Showing the newest {t.examples.length} of {t.count}.</span>}
        </div>
      )}
    </li>
  );
}

export function RequestsPanel() {
  const api = useApiClient();
  const [days, setDays] = useState<30 | 90 | 365>(90);
  const q = useApi((c) => c.getAdminRequests(days), [days], { key: "admin-requests", keepPrevious: true });
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [local, setLocal] = useState<Record<string, Pick<UnmetTopic, "status" | "statusBy" | "statusAt">>>({});

  const topics = (q.data?.topics ?? []).map((t) => ({ ...t, ...(local[t.key] ?? {}) }));
  const asked = topics.reduce((n, t) => n + t.requests, 0);

  const setStatus = async (t: UnmetTopic, status: TopicStatus) => {
    setSaving(t.key);
    const before = local[t.key];
    setLocal((m) => ({ ...m, [t.key]: { status, statusBy: t.statusBy, statusAt: t.statusAt } }));
    try {
      const r = await api.setAdminTopicStatus(t.topic, status);
      setLocal((m) => ({ ...m, [t.key]: { status: r.status, statusBy: r.statusBy, statusAt: r.statusAt } }));
      toast.success(`${t.topic}: ${STATUS[r.status].label}`);
    } catch (err) {
      setLocal((m) => {
        const next = { ...m };
        if (before) next[t.key] = before;
        else delete next[t.key];
        return next;
      });
      toast.error(err instanceof Error ? err.message : "Couldn't save it.");
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-ink-2">
          {q.data ? `${plural(q.data.total, "command")} Command couldn't do in the last ${days} days${asked ? ` · ${asked} asked for` : ""}${q.data.capped ? " (newest only)" : ""}` : "\u00a0"}
        </span>
        <Segmented<30 | 90 | 365>
          label="Period"
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            { value: 30, label: "30 days" },
            { value: 90, label: "90 days" },
            { value: 365, label: "1 year" },
          ]}
        />
      </div>
      <div className="rounded-card border border-line bg-surface-2 px-4 py-3 text-[13px] text-ink-2 [text-wrap:pretty]">
        <strong className="text-ink">Can&apos;t do yet</strong>: Command doesn&apos;t support it. <strong className="text-ink">Blocked</strong>: it understood, but a change couldn&apos;t be made. <strong className="text-ink">Stopped at a question</strong>: left unanswered for over an hour. Ones the nightly review found aren&apos;t about ads are left out. These are customers&apos; own words: keep them inside the team.
      </div>
      {q.loading && !q.data ? (
        <Skeleton className="h-64 rounded-card" />
      ) : q.error && !q.data ? (
        <Card>
          <EmptyState title="Requests didn't load" body={q.error} />
        </Card>
      ) : topics.length === 0 ? (
        <Card>
          <EmptyState title="Nothing missed" body={`Command did everything it was asked in the last ${days} days.`} />
        </Card>
      ) : (
        <Card padded={false}>
          <ul className="m-0 list-none p-0">
            {topics.map((t) => (
              <TopicRow key={t.key} t={t} open={open === t.key} onToggle={() => setOpen((o) => (o === t.key ? null : t.key))} onStatus={(s) => void setStatus(t, s)} saving={saving === t.key} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
