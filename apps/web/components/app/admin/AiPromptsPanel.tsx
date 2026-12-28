"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { ChevronDown, Search } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type AiFeature, type AiOutcome, type AiPromptRow } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Button, Card, EmptyState, Pill, Segmented, Skeleton, type PillTone } from "@/components/app/ui";

/**
 * Superadmin › AI prompts: every AI request (Planner, Ask, ad text, audiences,
 * images, design copy, Command, automatic insights and budget reviews), with
 * what was typed and whether it got an answer. "Not answered" is the list to
 * work through: Command couldn't do it, the AI refused, or the call failed.
 * Kept 90 days.
 */

export const FEATURE: Record<AiFeature, string> = {
  planner: "AI Planner",
  ask: "Ask about a campaign",
  ad_copy: "Ad text",
  carousel_copy: "Carousel text",
  audience: "Describe an audience",
  image: "AI image",
  design_copy: "Design text",
  budget: "Budget review (automatic)",
  insights: "Insights (automatic)",
  command: "Command",
  command_ad_text: "Command ad text ideas",
  command_review: "Command lesson review",
};

const OUTCOME: Record<AiOutcome, { label: string; tone: PillTone }> = {
  ok: { label: "Answered", tone: "pos" },
  question: { label: "Asked back", tone: "brand" },
  unanswered: { label: "Couldn't do it", tone: "warn" },
  refused: { label: "Refused", tone: "neg" },
  failed: { label: "Failed", tone: "neg" },
};

const ERRORS: Record<string, string> = {
  AI_PARSE_ERROR: "The answer came back incomplete or in the wrong shape",
  AI_RATE_LIMIT: "The AI provider was busy (rate limit)",
  AI_API_ERROR: "The AI provider didn't answer",
  AI_REFUSAL: "The AI declined the request",
  OPENAI_BLOCKED: "OpenAI's content filter blocked the prompt",
  OPENAI_NO_IMAGE: "OpenAI returned no image",
  OPENAI_NO_CREDIT: "The OpenAI account is out of credit",
  OPENAI_BAD_KEY: "The OpenAI key was rejected",
  OPENAI_NO_KEY: "No OpenAI key on the server",
};

type OutcomeFilter = "all" | "not_answered" | "question";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function PromptRow({ p, open, onToggle }: { p: AiPromptRow; open: boolean; onToggle: () => void }) {
  const o = OUTCOME[p.outcome] ?? OUTCOME.failed;
  const long = p.input.length > 220 || p.input.includes("\n");
  return (
    <li className="flex flex-col gap-1.5 border-b border-line px-5 py-3.5 last:border-b-0">
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
        <Pill tone={o.tone} className="text-[11px]">
          {o.label}
        </Pill>
        <span className="font-medium text-ink-2">{FEATURE[p.feature] ?? p.feature}</span>
        <span>
          {p.workspace ?? "No workspace"}
          {p.by ? ` · ${p.by}` : ""} · {when(p.at)}
        </span>
      </span>
      <button type="button" onClick={onToggle} disabled={!long} aria-expanded={long ? open : undefined} className="flex items-start gap-2 text-left disabled:cursor-default">
        <span className={cn("min-w-0 flex-1 whitespace-pre-wrap text-sm font-medium text-ink [overflow-wrap:anywhere]", !open && "line-clamp-3")}>“{p.input}”</span>
        {long && <ChevronDown size={15} className={cn("mt-0.5 flex-none text-ink-3 transition-transform", open && "rotate-180")} aria-hidden="true" />}
      </button>
      {(p.note || p.error) && (
        <span className="text-[13px] text-ink-2 [text-wrap:pretty]">
          {p.error ? ERRORS[p.error] ?? p.error : null}
          {p.error && p.note ? " · " : ""}
          {p.note}
        </span>
      )}
      <span className="text-[11px] text-ink-3 tabular-nums">
        {[p.model, p.tokens ? `${p.tokens.toLocaleString()} tokens` : null, p.ms ? `${(p.ms / 1000).toFixed(1)} s` : null].filter(Boolean).join(" · ")}
      </span>
    </li>
  );
}

export function AiPromptsPanel() {
  const api = useApiClient();
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [feature, setFeature] = useState<AiFeature | "">("");
  const [outcome, setOutcome] = useState<OutcomeFilter>("not_answered");
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [more, setMore] = useState<{ rows: AiPromptRow[]; next: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(t);
  }, [typed]);

  const filters = { days, feature: feature || null, outcome: outcome === "all" ? null : outcome, search };
  const q = useApi((c) => c.getAdminAiPrompts(filters), [days, feature, outcome, search], { key: "admin-ai-prompts", keepPrevious: true });
  // New filters: start the list again.
  useEffect(() => setMore(null), [days, feature, outcome, search]);

  const rows = [...(q.data?.prompts ?? []), ...(more?.rows ?? [])];
  const next = more ? more.next : q.data?.next ?? null;
  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await api.getAdminAiPrompts({ ...filters, cursor: next });
      setMore((m) => ({ rows: [...(m?.rows ?? []), ...page.prompts], next: page.next }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't load more.");
    } finally {
      setLoadingMore(false);
    }
  };

  const summary = q.data?.summary ?? [];
  const total = summary.reduce((n, s) => n + s.total, 0);
  const missed = summary.reduce((n, s) => n + s.notAnswered, 0);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-ink-2">
          {q.data ? `${total.toLocaleString()} AI requests in the last ${days} days · ${missed.toLocaleString()} not answered` : "\u00a0"}
        </span>
        <Segmented<7 | 30 | 90>
          label="Period"
          size="sm"
          value={days}
          onChange={setDays}
          options={[
            { value: 7, label: "7 days" },
            { value: 30, label: "30 days" },
            { value: 90, label: "90 days" },
          ]}
        />
      </div>

      {summary.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {summary.map((s) => (
            <button
              key={s.feature}
              type="button"
              onClick={() => setFeature((f) => (f === s.feature ? "" : s.feature))}
              aria-pressed={feature === s.feature}
              className={cn(
                "flex flex-col rounded-menu border px-3 py-2 text-left transition-colors",
                feature === s.feature ? "border-brand bg-brand-soft" : "border-line bg-surface hover:bg-surface-2"
              )}
            >
              <span className="text-xs text-ink-2">{FEATURE[s.feature] ?? s.feature}</span>
              <span className="text-sm font-semibold tabular-nums">
                {s.total.toLocaleString()}
                {s.notAnswered > 0 && <span className="font-medium text-warn"> · {s.notAnswered} not answered</span>}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <label className="relative flex min-w-[220px] flex-1 items-center">
          <Search size={15} className="pointer-events-none absolute left-3 text-ink-3" aria-hidden="true" />
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="Search what people typed"
            aria-label="Search prompts"
            className="h-9 w-full rounded-ctl border border-line-2 bg-surface pl-9 pr-3 text-sm text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft"
          />
        </label>
        <select
          value={feature}
          onChange={(e) => setFeature(e.target.value as AiFeature | "")}
          aria-label="Feature"
          className="h-9 rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft"
        >
          <option value="">All features</option>
          {(Object.keys(FEATURE) as AiFeature[]).map((f) => (
            <option key={f} value={f}>
              {FEATURE[f]}
            </option>
          ))}
        </select>
        <Segmented<OutcomeFilter>
          label="Outcome"
          value={outcome}
          onChange={setOutcome}
          options={[
            { value: "not_answered", label: "Not answered" },
            { value: "question", label: "Asked back" },
            { value: "all", label: "All" },
          ]}
        />
      </div>

      <div className="rounded-card border border-line bg-surface-2 px-4 py-3 text-[13px] text-ink-2 [text-wrap:pretty]">
        <strong className="text-ink">Not answered</strong>: Command couldn&apos;t do it, the AI refused, or the call failed. <strong className="text-ink">Asked back</strong>: it asked a question instead of answering. Customers&apos; own words: keep them inside the team. Kept 90 days.
      </div>

      {q.loading && !q.data ? (
        <Skeleton className="h-64 rounded-card" />
      ) : q.error && !q.data ? (
        <Card>
          <EmptyState title="AI prompts didn't load" body={q.error} />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState title={outcome === "not_answered" ? "Everything was answered" : "No prompts match"} body={`Nothing for these filters in the last ${days} days.`} />
        </Card>
      ) : (
        <Card padded={false}>
          <ul className="m-0 list-none p-0">
            {rows.map((p) => (
              <PromptRow key={p.id} p={p} open={open === p.id} onToggle={() => setOpen((o) => (o === p.id ? null : p.id))} />
            ))}
          </ul>
          {next && (
            <div className="border-t border-line px-5 py-3">
              <Button variant="secondary" size="sm" loading={loadingMore} onClick={() => void loadMore()}>
                Load more
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
