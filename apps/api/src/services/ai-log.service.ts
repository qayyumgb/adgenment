import { prisma } from "../lib/prisma";

/**
 * AI prompts log (superadmin › AI prompts): one row per AI request, with what
 * the person typed, where, and whether they got an answer. Written after the
 * call and never awaited by it: a failed write is reported once and the
 * request carries on (the table may not exist until the schema is pushed).
 *
 * `input` is the person's own words (a brief, a question, a command), cleaned
 * and cut short. Never the data sent with it, tokens or keys.
 */

export type AiFeature =
  | "planner"
  | "ask"
  | "ad_copy"
  | "carousel_copy"
  | "audience"
  | "image"
  | "design_copy"
  | "budget"
  | "insights"
  | "command"
  | "command_ad_text"
  | "command_review";

/** ok · question (asked something back) · unanswered (couldn't do it) · refused · failed */
export type AiOutcome = "ok" | "question" | "unanswered" | "refused" | "failed";

export const AI_OUTCOMES: AiOutcome[] = ["ok", "question", "unanswered", "refused", "failed"];
export const AI_FEATURES: AiFeature[] = ["planner", "ask", "ad_copy", "carousel_copy", "audience", "image", "design_copy", "budget", "insights", "command", "command_ad_text", "command_review"];

export type AiLogMeta = {
  feature: AiFeature;
  workspaceId?: string | null;
  userId?: string | null;
  clientId?: string | null;
  /** What was asked, in the person's words. */
  input: string;
  model?: string | null;
};

/** What a successful call came to, when "it answered" isn't the whole story. */
export type AiJudgement = { outcome?: AiOutcome; note?: string | null; tokens?: number };

const MAX_INPUT = 4000;
const MAX_NOTE = 500;
let warned = false;

/** Plain text, no control characters, cut to `max`. */
export function logText(s: unknown, max = MAX_INPUT): string {
  return String(s ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, max);
}

/** The error code an AI call failed with: AI_* and OPENAI_* codes as thrown, else a generic one. */
function codeOf(err: unknown): string {
  const m = err instanceof Error ? err.message : "";
  return /^(AI|OPENAI)_[A-Z_]+$/.test(m) ? m : "AI_API_ERROR";
}

const REFUSED = new Set(["AI_REFUSAL", "OPENAI_BLOCKED"]);

export function recordAi(meta: AiLogMeta, outcome: AiOutcome, extra: { error?: string | null; note?: string | null; tokens?: number; ms?: number } = {}) {
  void prisma.aiPromptLog
    .create({
      data: {
        feature: meta.feature,
        workspaceId: meta.workspaceId ?? null,
        userId: meta.userId ?? null,
        clientId: meta.clientId ?? null,
        input: logText(meta.input) || "(empty)",
        outcome,
        error: extra.error ?? null,
        note: extra.note ? logText(extra.note, MAX_NOTE) : null,
        model: meta.model ?? null,
        tokens: Math.max(0, Math.round(extra.tokens ?? 0)),
        ms: Math.max(0, Math.round(extra.ms ?? 0)),
      },
    })
    .catch((e: unknown) => {
      if (warned) return;
      warned = true;
      console.warn("[ai-log] couldn't save an AI prompt (is the schema pushed?):", e instanceof Error ? e.message.split("\n").pop() : e);
    });
}

/**
 * Run one AI call and log it. `judge` reads a successful result: Command's
 * "unsupported" is an answer from the model but not one for the person.
 * The result (or the error) is passed on unchanged.
 */
export async function trackAi<T>(meta: AiLogMeta, call: () => Promise<T>, judge?: (r: T) => AiJudgement): Promise<T> {
  const t0 = Date.now();
  try {
    const r = await call();
    let j: AiJudgement = {};
    try {
      j = judge?.(r) ?? {};
    } catch {
      /* a judge that can't read the result doesn't fail the request */
    }
    const tokens = j.tokens ?? (typeof (r as { tokensUsed?: unknown })?.tokensUsed === "number" ? (r as { tokensUsed: number }).tokensUsed : 0);
    recordAi(meta, j.outcome ?? "ok", { note: j.note, tokens, ms: Date.now() - t0 });
    return r;
  } catch (err) {
    const code = codeOf(err);
    recordAi(meta, REFUSED.has(code) ? "refused" : "failed", { error: code, ms: Date.now() - t0 });
    throw err;
  }
}

/* ── Superadmin › AI prompts ─────────────────────────────────────────────── */

const PAGE = 50;
const NOT_ANSWERED: AiOutcome[] = ["unanswered", "refused", "failed"];

export async function aiPromptLogs(q: { days?: unknown; feature?: unknown; outcome?: unknown; search?: unknown; cursor?: unknown }) {
  const days = Math.min(Math.max(Math.round(Number(q.days) || 30), 1), 365);
  const since = new Date(Date.now() - days * 86_400_000);
  const feature = AI_FEATURES.includes(q.feature as AiFeature) ? (q.feature as AiFeature) : null;
  const outcome = q.outcome === "not_answered" ? "not_answered" : AI_OUTCOMES.includes(q.outcome as AiOutcome) ? (q.outcome as AiOutcome) : null;
  const search = typeof q.search === "string" ? q.search.trim().slice(0, 100) : "";
  const where = {
    createdAt: { gte: since },
    ...(feature ? { feature } : {}),
    ...(outcome === "not_answered" ? { outcome: { in: NOT_ANSWERED } } : outcome ? { outcome } : {}),
    ...(search ? { input: { contains: search, mode: "insensitive" as const } } : {}),
  };
  const cursor = typeof q.cursor === "string" && q.cursor ? q.cursor : null;
  const [rows, byFeature] = await Promise.all([
    prisma.aiPromptLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PAGE + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: { workspace: { select: { name: true } }, user: { select: { email: true } } },
    }),
    // Counts for the period (not the filters), so the summary shows where prompts go unanswered.
    prisma.aiPromptLog.groupBy({ by: ["feature", "outcome"], where: { createdAt: { gte: since } }, _count: { _all: true } }),
  ]);
  const summary = new Map<string, { feature: string; total: number; notAnswered: number }>();
  for (const g of byFeature) {
    const s = summary.get(g.feature) ?? { feature: g.feature, total: 0, notAnswered: 0 };
    s.total += g._count._all;
    if (NOT_ANSWERED.includes(g.outcome as AiOutcome)) s.notAnswered += g._count._all;
    summary.set(g.feature, s);
  }
  return {
    days,
    summary: [...summary.values()].sort((a, b) => b.notAnswered - a.notAnswered || b.total - a.total),
    prompts: rows.slice(0, PAGE).map((r) => ({
      id: r.id,
      at: r.createdAt,
      feature: r.feature,
      input: r.input,
      outcome: r.outcome,
      error: r.error,
      note: r.note,
      model: r.model,
      tokens: r.tokens,
      ms: r.ms,
      workspace: r.workspace?.name ?? null,
      by: r.user?.email ?? null,
    })),
    next: rows.length > PAGE ? rows[PAGE - 1].id : null,
  };
}

/** Old prompts go after 90 days (retention). */
export async function pruneAiPromptLogs(now = new Date()) {
  const r = await prisma.aiPromptLog.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 90 * 86_400_000) } } });
  return r.count;
}
