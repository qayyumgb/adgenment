import { prisma } from "../lib/prisma";

/**
 * Unmet requests (superadmin): what Advertix Command couldn't do, grouped by
 * topic, so the team builds what people ask for most. A command counts when
 *   - Command can't do it yet ("unsupported", topic from the model),
 *   - a change in it was blocked ("blocked", topic from the problem), or
 *   - it was left at a question for over an hour ("question": they gave up).
 * "Ask for this" (requestedAt) marks the ones people asked for outright: the
 * strongest signal. Commands from before topics were kept (unsupported with no
 * topic) group as "Untagged". Topics are matched in lower case.
 */

export const TOPIC_STATUSES = ["OPEN", "PLANNED", "DONE", "WONT"] as const;
type TopicStatus = (typeof TOPIC_STATUSES)[number];
type Gap = "unsupported" | "blocked" | "question";

const ABANDONED_AFTER_MS = 60 * 60 * 1000;
const MAX_ROWS = 3000;
const EXAMPLES = 30;
const UNTAGGED = "Untagged (before topics)";

class BadRequest extends Error {
  status = 400;
}

const keyOf = (topic: string) => topic.trim().toLowerCase().slice(0, 120);

/** The problem a blocked change ran into: the first one on the first blocked item. */
function blockedWhy(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  for (const it of items) {
    const x = it as { status?: unknown; problems?: unknown };
    if (x.status === "blocked" && Array.isArray(x.problems) && typeof x.problems[0] === "string") return x.problems[0];
  }
  return null;
}

export async function unmetRequests(days: number) {
  const span = Math.min(Math.max(Math.round(days), 1), 365);
  const since = new Date(Date.now() - span * 86_400_000);
  const idle = new Date(Date.now() - ABANDONED_AFTER_MS);
  const rows = await prisma.commandLog.findMany({
    where: {
      createdAt: { gte: since },
      undoOfId: null,
      // Not about ads or Advertix (the daily lesson review's verdict): nothing to build.
      AND: [{ OR: [{ review: null }, { review: { not: "not_ads" } }] }],
      OR: [
        { gap: { in: ["unsupported", "blocked"] } },
        { gap: "question", status: "QUESTION", updatedAt: { lt: idle } },
        { gap: null, status: "UNSUPPORTED" },
      ],
    },
    select: {
      id: true,
      text: true,
      status: true,
      gap: true,
      topic: true,
      question: true,
      items: true,
      requestedAt: true,
      requestNote: true,
      review: true,
      createdAt: true,
      workspaceId: true,
      workspace: { select: { name: true } },
      user: { select: { email: true } },
    },
    orderBy: { createdAt: "desc" },
    take: MAX_ROWS,
  });
  const decided = await prisma.commandTopic.findMany();
  const decision = new Map(decided.map((d) => [d.key, d]));

  type Group = {
    key: string;
    topic: string;
    count: number;
    requests: number;
    kinds: Record<Gap, number>;
    workspaces: Set<string>;
    lastAt: Date;
    newSince: number;
    examples: { id: string; text: string; gap: Gap; why: string | null; workspace: string; by: string; at: Date; requested: boolean; note: string | null; review: string | null }[];
  };
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const gap: Gap = (r.gap as Gap | null) ?? "unsupported";
    const topic = r.topic?.trim() || UNTAGGED;
    const key = keyOf(topic);
    let g = groups.get(key);
    if (!g) {
      // Rows come newest first: the newest spelling names the group.
      g = { key, topic, count: 0, requests: 0, kinds: { unsupported: 0, blocked: 0, question: 0 }, workspaces: new Set(), lastAt: r.createdAt, newSince: 0, examples: [] };
      groups.set(key, g);
    }
    g.count++;
    g.kinds[gap]++;
    g.workspaces.add(r.workspaceId);
    if (r.requestedAt) g.requests++;
    const d = decision.get(key);
    if (d && d.status !== "OPEN" && r.createdAt > d.updatedAt) g.newSince++;
    if (g.examples.length < EXAMPLES) {
      g.examples.push({
        id: r.id,
        text: r.text,
        gap,
        // What Command said: its reason, the question it was left at, or the problem it hit.
        why: gap === "blocked" ? blockedWhy(r.items) : r.question,
        workspace: r.workspace.name,
        by: r.user.email,
        at: r.createdAt,
        requested: Boolean(r.requestedAt),
        note: r.requestNote,
        review: r.review,
      });
    }
  }

  const topics = [...groups.values()].map((g) => {
    const d = decision.get(g.key);
    return {
      key: g.key,
      topic: g.topic,
      status: (d?.status ?? "OPEN") as TopicStatus,
      statusBy: d?.updatedBy ?? null,
      statusAt: d?.updatedAt ?? null,
      count: g.count,
      requests: g.requests,
      workspaces: g.workspaces.size,
      kinds: g.kinds,
      lastAt: g.lastAt,
      newSince: g.newSince,
      examples: g.examples,
    };
  });
  // Open ones first (and decided ones that people keep asking for), then by asks, workspaces and count.
  const settled = (t: (typeof topics)[number]) => (t.status === "OPEN" || t.newSince > 0 ? 0 : 1);
  topics.sort((a, b) => settled(a) - settled(b) || b.requests - a.requests || b.workspaces - a.workspaces || b.count - a.count || b.lastAt.getTime() - a.lastAt.getTime());
  return { days: span, total: rows.length, capped: rows.length === MAX_ROWS, topics };
}

export async function setTopicStatus(topic: unknown, status: unknown, by: string) {
  if (typeof topic !== "string" || !topic.trim()) throw new BadRequest("Say which topic.");
  if (typeof status !== "string" || !(TOPIC_STATUSES as readonly string[]).includes(status)) throw new BadRequest("Status must be OPEN, PLANNED, DONE or WONT.");
  const key = keyOf(topic);
  const row = await prisma.commandTopic.upsert({ where: { key }, create: { key, status, updatedBy: by }, update: { status, updatedBy: by } });
  return { key: row.key, status: row.status as TopicStatus, statusBy: row.updatedBy, statusAt: row.updatedAt };
}
