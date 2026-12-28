"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { CheckCircle2, CircleAlert, GraduationCap, Pencil } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type CommandLesson, type LessonStatus } from "@/lib/api";
import { Button, Card, EmptyState, Pill, Segmented, Skeleton } from "@/components/app/ui";

/**
 * Superadmin › Lessons: how Advertix Command learns from what it couldn't do.
 * Each night the review reads the day's unmet commands, sets aside the ones
 * that aren't about ads, and drafts a lesson for each kind of request Command
 * could have done but misread, tested on the request it came from. A lesson
 * changes Command for every workspace, so it's used only once turned on here.
 */

const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const area = "w-full rounded-ctl border border-line-2 bg-surface px-3 py-2 text-sm text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft";

function LessonCard({ l, onChange }: { l: CommandLesson; onChange: (next: Partial<CommandLesson> & { id: string }) => void }) {
  const api = useApiClient();
  const [editing, setEditing] = useState(false);
  const [pattern, setPattern] = useState(l.pattern);
  const [guidance, setGuidance] = useState(l.guidance);
  const [busy, setBusy] = useState<string | null>(null);

  const save = async (body: { status?: LessonStatus; pattern?: string; guidance?: string }, what: string) => {
    setBusy(what);
    try {
      const r = await api.updateCommandLesson(l.id, body);
      onChange(r);
      setEditing(false);
      toast.success(r.status === "ACTIVE" && l.status !== "ACTIVE" ? "Lesson on: Command uses it within 5 minutes" : r.status === "REJECTED" && l.status !== "REJECTED" ? "Lesson off" : "Lesson saved and tested again");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save it.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <li className="flex flex-col gap-3 border-b border-line px-5 py-4 last:border-b-0">
      {editing ? (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            When someone…
            <textarea value={pattern} onChange={(e) => setPattern(e.target.value)} rows={2} maxLength={240} className={area} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Command should read it as…
            <textarea value={guidance} onChange={(e) => setGuidance(e.target.value)} rows={3} maxLength={600} className={area} />
          </label>
          <span className="text-xs text-ink-3">No names, links, phone numbers or amounts: lessons go to every workspace. Saving tests it again on the first request below.</span>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <span className="font-semibold [text-wrap:pretty]">{l.pattern}</span>
          <span className="text-sm text-ink-2 [text-wrap:pretty]">{l.guidance}</span>
        </div>
      )}

      {l.verified !== null && (
        <span className={`flex items-start gap-1.5 text-[13px] [text-wrap:pretty] ${l.verified ? "text-pos" : "text-warn"}`}>
          {l.verified ? <CheckCircle2 size={14} className="mt-0.5 flex-none" aria-hidden="true" /> : <CircleAlert size={14} className="mt-0.5 flex-none" aria-hidden="true" />}
          {l.verified ? "Tested: Command understands the request with this lesson." : "Tested: Command still can't do the request with this lesson."} {l.verifyNote}
        </span>
      )}

      {l.examples.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 rounded-ctl border border-line bg-surface-2 px-3 py-2.5">
          {l.examples.map((e) => (
            <li key={e.id} className="text-[13px] text-ink-2 [overflow-wrap:anywhere]">
              “{e.text}”
            </li>
          ))}
        </ul>
      )}

      <span className="flex flex-wrap items-center gap-2">
        {editing ? (
          <>
            <Button size="sm" variant="primary" loading={busy === "save"} onClick={() => void save({ pattern, guidance }, "save")}>
              Save and test
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPattern(l.pattern);
                setGuidance(l.guidance);
                setEditing(false);
              }}
            >
              Cancel
            </Button>
          </>
        ) : (
          <>
            {l.status !== "ACTIVE" && (
              <Button size="sm" variant="primary" loading={busy === "on"} onClick={() => void save({ status: "ACTIVE" }, "on")}>
                Turn on
              </Button>
            )}
            {l.status !== "REJECTED" && (
              <Button size="sm" variant="secondary" loading={busy === "off"} onClick={() => void save({ status: "REJECTED" }, "off")}>
                {l.status === "ACTIVE" ? "Turn off" : "Turn down"}
              </Button>
            )}
            <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setEditing(true)}>
              Edit
            </Button>
          </>
        )}
        <span className="text-xs text-ink-3">
          {l.decidedAt && l.status !== "PROPOSED" ? `${l.status === "ACTIVE" ? "Turned on" : "Turned off"} by ${l.decidedBy ?? "superadmin"} on ${date(l.decidedAt)}` : `Drafted ${date(l.createdAt)}`}
        </span>
      </span>
    </li>
  );
}

export function LessonsPanel() {
  const api = useApiClient();
  const [status, setStatus] = useState<LessonStatus>("PROPOSED");
  const q = useApi((c) => c.getCommandLessons(status), [status], { key: "admin-command-lessons", keepPrevious: true });
  const [edits, setEdits] = useState<Record<string, Partial<CommandLesson>>>({});
  const [running, setRunning] = useState(false);

  const lessons = (q.data?.lessons ?? []).map((l) => ({ ...l, ...(edits[l.id] ?? {}) }));
  const shown = lessons.filter((l) => l.status === status);
  const counts = q.data?.counts;

  const review = async () => {
    setRunning(true);
    try {
      const r = await api.runCommandLessonReview();
      toast.success(
        r.reviewed
          ? `Read ${r.reviewed} command${r.reviewed === 1 ? "" : "s"}: ${r.lessons} lesson${r.lessons === 1 ? "" : "s"} drafted, ${r.newFeature} new feature${r.newFeature === 1 ? "" : "s"}, ${r.notAds} not about ads.`
          : "Nothing new to read: every unmet command has been reviewed."
      );
      setEdits({});
      await q.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The review didn't run.");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented<LessonStatus>
          label="Lessons"
          value={status}
          onChange={setStatus}
          options={[
            { value: "PROPOSED", label: `Waiting${counts ? ` · ${counts.PROPOSED}` : ""}` },
            { value: "ACTIVE", label: `On${counts ? ` · ${counts.ACTIVE}` : ""}` },
            { value: "REJECTED", label: `Off${counts ? ` · ${counts.REJECTED}` : ""}` },
          ]}
        />
        <span className="flex flex-wrap items-center gap-2.5 text-xs text-ink-3">
          {q.data && (
            <span>
              {q.data.unread ? `${q.data.unread} unmet command${q.data.unread === 1 ? "" : "s"} not read yet` : "All unmet commands read"}
              {q.data.lastReviewAt ? ` · last review ${date(q.data.lastReviewAt)}` : ""}
            </span>
          )}
          <Button size="sm" variant="secondary" icon={<GraduationCap size={14} />} loading={running} onClick={() => void review()}>
            Review now
          </Button>
        </span>
      </div>

      <div className="rounded-card border border-line bg-surface-2 px-4 py-3 text-[13px] text-ink-2 [text-wrap:pretty]">
        Every night Advertix reads the commands Command couldn&apos;t do. Ones that aren&apos;t about ads are set aside (and hidden from Requests). For requests Command <em>could</em> have done but misread, it drafts a lesson in general words and tests it on the original request. Fair asks it can&apos;t do yet stay in Requests. <strong className="text-ink">A lesson changes Command for every workspace, so it&apos;s used only after you turn it on.</strong>
      </div>

      {q.loading && !q.data ? (
        <Skeleton className="h-64 rounded-card" />
      ) : q.error && !q.data ? (
        <Card>
          <EmptyState title="Lessons didn't load" body={q.error} />
        </Card>
      ) : shown.length === 0 ? (
        <Card>
          <EmptyState
            title={status === "PROPOSED" ? "No lessons waiting" : status === "ACTIVE" ? "No lessons on yet" : "No lessons turned off"}
            body={status === "PROPOSED" ? "New ones appear after the nightly review, or after Review now." : undefined}
          />
        </Card>
      ) : (
        <Card padded={false}>
          <ul className="m-0 list-none p-0">
            {shown.map((l) => (
              <LessonCard key={l.id} l={l} onChange={(n) => {
                  setEdits((m) => ({ ...m, [n.id]: { ...m[n.id], ...n } }));
                  void q.refetch();
                }} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
