"use client";

import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, CalendarRange, Check, Clock, Copy, ExternalLink, FilePlus, ImagePlus, PauseCircle, PlayCircle, Rocket, RotateCcw, RefreshCw, Sparkles, UserPlus, Users, Wallet } from "lucide-react";
import type { CommandItem, CommandView } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Button, Card, Pill, PlatformBadge, Toggle, type PillTone, type PlatformKey } from "@/components/app/ui";
import { AskForThis } from "./AskForThis";

/**
 * One command's preview, then its outcome: one row per action with what
 * changes, problems found before anything runs, whether it waits for an
 * owner, and afterwards what happened (with the platform's error in plain
 * words). Used for the command in progress and in the history.
 */

export type CommandAction = "confirm" | "retry" | "cancel" | "undo" | "edit" | "approve" | "reject" | "withdraw" | "keepPaused";

const ICON: Record<CommandItem["type"], typeof Wallet> = {
  pause: PauseCircle,
  resume: PlayCircle,
  update_budget: Wallet,
  update_schedule: CalendarRange,
  launch_campaign: Rocket,
  attach_creative: ImagePlus,
  set_audience: Users,
  duplicate_campaign: Copy,
  create_creative: Sparkles,
  create_audience: UserPlus,
  create_campaign: FilePlus,
};

const ITEM: Record<CommandItem["status"], { label: string; tone: PillTone }> = {
  ready: { label: "Ready", tone: "brand" },
  blocked: { label: "Can't run", tone: "neg" },
  skipped: { label: "Nothing to change", tone: "muted" },
  queued: { label: "Queued", tone: "muted" },
  running: { label: "Running", tone: "brand" },
  done: { label: "Done", tone: "pos" },
  failed: { label: "Failed", tone: "neg" },
  waiting: { label: "Waiting for approval", tone: "warn" },
  scheduled: { label: "Scheduled", tone: "brand" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

export const COMMAND_STATUS: Record<CommandView["status"], { label: string; tone: PillTone }> = {
  QUESTION: { label: "Needs an answer", tone: "warn" },
  PREVIEW: { label: "Not run yet", tone: "brand" },
  RUNNING: { label: "Running", tone: "brand" },
  DONE: { label: "Done", tone: "pos" },
  PARTIAL: { label: "Partly done", tone: "warn" },
  FAILED: { label: "Failed", tone: "neg" },
  WAITING: { label: "Waiting for approval", tone: "warn" },
  CANCELLED: { label: "Cancelled", tone: "muted" },
  UNSUPPORTED: { label: "Can't do that yet", tone: "muted" },
  SCHEDULED: { label: "Scheduled", tone: "brand" },
  AWAITING: { label: "Waiting for approval", tone: "warn" },
  REJECTED: { label: "Rejected", tone: "neg" },
};

/** A preview where every change is already in place: nothing to confirm. */
const nothingToDo = (c: CommandView) => c.status === "PREVIEW" && c.items.length > 0 && c.items.every((i) => i.status === "skipped");

function heading(c: CommandView, decides: boolean) {
  const ready = c.items.filter((i) => i.status === "ready").length;
  switch (c.status) {
    case "PREVIEW":
      if (nothingToDo(c)) return { title: "Nothing to change", sub: "It's already the way you asked." };
      return {
        title: c.undoOfId ? "Check the undo before it runs" : "Check before it runs",
        sub: !ready
          ? "Nothing here can run as it is. Edit the command and try again."
          : c.items.some((i) => i.status === "ready" && i.approval)
            ? "Part of this needs an owner's approval, so the whole command goes to an owner first. Nothing changes until they approve."
            : "Nothing changes until you confirm.",
      };
    case "RUNNING":
      return { title: "Making the changes…", sub: "Each change shows here as it happens. You can leave this page; it carries on." };
    case "DONE":
      return { title: "Done", sub: "Every change is in Activity, where each one can also be undone for 7 days." };
    case "PARTIAL":
      return { title: "Some changes didn't go through", sub: "The others are done. Retry the failed ones, or fix them on the campaign." };
    case "FAILED":
      return { title: "Nothing changed", sub: "The platform didn't accept these changes. See why below." };
    case "AWAITING":
      return decides
        ? { title: "Needs your approval", sub: `${c.by ?? "A media buyer"} asked for these changes. Approve to run them all, in order, or reject with a note. Nothing has changed yet.` }
        : { title: "Sent for approval", sub: "An owner approves the whole command before anything changes. You'll get an email when it's decided, and this card updates." };
    case "REJECTED":
      return { title: "Rejected", sub: "Nothing changed. The owner's note is on each change below." };
    case "SCHEDULED":
      return { title: "Scheduled", sub: "Each change runs at its time, checked again then. Keep this page or close it; it runs either way." };
    case "WAITING":
      return { title: "Sent for approval", sub: "An owner sees each change in Activity › Approvals; you'll get an email when it's decided." };
    default:
      return { title: COMMAND_STATUS[c.status].label, sub: "" };
  }
}

type NextStep = NonNullable<CommandItem["next"]>;

function ItemRow({ it, onNext, held = false, onKeepPaused, busy = false }: { it: CommandItem; onNext?: (n: NextStep) => void; held?: boolean; onKeepPaused?: (on: boolean) => void; busy?: boolean }) {
  const Icon = ICON[it.type];
  const s = ITEM[it.status];
  return (
    <li className="flex gap-3 border-t border-line px-4 py-3.5 first:border-t-0 sm:px-5">
      <span className={cn("mt-0.5 flex h-9 w-9 flex-none items-center justify-center rounded-full", it.status === "blocked" || it.status === "failed" ? "bg-neg-soft text-neg" : it.status === "done" ? "bg-pos-soft text-pos" : "bg-brand-soft text-brand-ink")}>
        <Icon size={18} aria-hidden="true" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words text-[15px] font-semibold">{it.title}</span>
          <Pill tone={s.tone} className="text-[13px]">
            {it.status === "running" && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" aria-hidden="true" />}
            {s.label}
          </Pill>
        </div>
        {(it.clientName || it.platform) && (
          <span className="flex items-center gap-1.5 text-sm text-ink-2">
            {it.platform && <PlatformBadge platform={it.platform as PlatformKey} size={20} />}
            {it.clientName}
          </span>
        )}
        {it.lines.map((l) => (
          <span key={l} className="text-sm text-ink [text-wrap:pretty]">
            {l}
          </span>
        ))}
        {it.problems.map((p) => (
          <span key={p} className="flex items-start gap-1.5 text-sm text-neg [text-wrap:pretty]">
            <AlertTriangle size={15} className="mt-0.5 flex-none" aria-hidden="true" />
            {p}
          </span>
        ))}
        {it.error && (
          <span className="flex items-start gap-1.5 text-sm text-neg [text-wrap:pretty]">
            <AlertTriangle size={15} className="mt-0.5 flex-none" aria-hidden="true" />
            {it.error}
          </span>
        )}
        {it.approval && (it.status === "ready" || it.status === "running" || (held && it.status === "waiting")) && (
          <span className="flex items-start gap-1.5 text-sm text-warn [text-wrap:pretty]">
            <Clock size={15} className="mt-0.5 flex-none" aria-hidden="true" />
            Waits for an owner: {it.approval}.
          </span>
        )}
        {it.status === "waiting" && !held && (
          <Link href="/activity" className="self-start text-sm font-semibold text-brand no-underline hover:underline">
            See it in Approvals
          </Link>
        )}
        {it.notes.map((n) => (
          <span key={n} className="text-sm text-ink-2 [text-wrap:pretty]">
            {n}
          </span>
        ))}
        {onKeepPaused && it.keepPaused != null && (
          <label className="mt-1.5 flex min-h-[40px] cursor-pointer items-center gap-2.5 self-start rounded-ctl border border-line-2 bg-surface px-3 py-2 text-sm has-[:disabled]:cursor-not-allowed">
            <Toggle checked={it.keepPaused} onChange={onKeepPaused} label="Keep it paused" disabled={busy} />
            <span className="flex flex-col">
              <span className="font-semibold text-ink">Keep it paused</span>
              <span className="text-[13px] text-ink-2">Publish it without starting it. Resume it when you&apos;re ready.</span>
            </span>
          </label>
        )}
        {it.status === "failed" && it.link?.href.startsWith("https://") && (
          <a
            href={it.link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 flex min-h-[36px] items-center gap-1.5 self-start px-1 text-sm font-semibold text-brand no-underline hover:underline"
          >
            {it.link.label}
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
        {it.status === "done" && (it.link || (it.next && onNext)) && (
          <span className="mt-1 flex flex-wrap items-center gap-2">
            {it.next && onNext && (
              <Button variant="secondary" size="sm" icon={<ArrowRight size={15} />} onClick={() => onNext(it.next!)}>
                {it.next.label}
              </Button>
            )}
            {it.link && (
              <Link href={it.link.href} className="flex min-h-[36px] items-center px-1 text-sm font-semibold text-brand no-underline hover:underline">
                {it.link.label}
              </Link>
            )}
          </span>
        )}
      </div>
    </li>
  );
}

export function CommandResult({
  cmd,
  busy,
  onAction,
  onNext,
  onLaunch,
  onKeepPaused,
  onRequested,
  canAct,
  flat = false,
  decides = false,
}: {
  cmd: CommandView;
  /** The action in flight, if any. */
  busy: CommandAction | null;
  onAction: (a: CommandAction, note?: string) => void;
  /** "Launch the copy": put the next command in the box. */
  onNext?: (n: NextStep) => void;
  /** The command touched a draft: launch it (a new command, previewed before anything runs). */
  onLaunch?: (draft: { id: string; name: string }) => void;
  /** A launch preview's "Keep it paused" switch (the command in progress only). */
  onKeepPaused?: (itemId: string, on: boolean) => void;
  /** "Ask for this" sent: the command as saved (the command in progress only). */
  onRequested?: (c: CommandView) => void;
  /** The person can change campaigns (and this is their command, or they're an owner). */
  canAct: boolean;
  /** In the history list: no card around it. */
  flat?: boolean;
  /** An owner looking at someone else's command that waits for approval. */
  decides?: boolean;
}) {
  const [note, setNote] = useState("");
  const h = heading(cmd, decides);
  const awaiting = cmd.status === "AWAITING";
  // A Media buyer's command with a change that needs an owner goes for approval as a whole.
  const forApproval = cmd.status === "PREVIEW" && cmd.items.some((i) => i.status === "ready" && i.approval);
  const ready = cmd.items.filter((i) => i.status === "ready");
  const waiting = ready.length > 0 && ready.every((i) => i.approval);
  const launches = ready.some((i) => i.type === "launch_campaign");
  // A launch is "Publish" + "Start" (its id ends in "s"); kept paused, it's only the publish.
  const starts = ready.some((i) => i.type === "launch_campaign" && i.id.endsWith("s"));
  // Every change is for later: confirming schedules them.
  const later = ready.length > 0 && ready.every((i) => i.runAt);
  const scheduled = cmd.status === "SCHEDULED" && cmd.items.some((i) => i.status === "scheduled");
  const body = (
    <>
      {!flat && (
        <div className="flex flex-col gap-1 border-b border-line px-4 py-4 sm:px-5">
          <span className="text-lg font-semibold">{h.title}</span>
          {h.sub && <span className="text-sm text-ink-2 [text-wrap:pretty]">{h.sub}</span>}
        </div>
      )}
      <ul className="m-0 list-none p-0">
        {cmd.items.map((it) => (
          <ItemRow key={it.id} it={it} onNext={canAct ? onNext : undefined} held={awaiting} onKeepPaused={canAct && onKeepPaused && cmd.status === "PREVIEW" ? (on) => onKeepPaused(it.id, on) : undefined} busy={busy !== null} />
        ))}
      </ul>
      {awaiting && (decides || (canAct && cmd.mine)) && (
        <div className="flex flex-col gap-2 border-t border-line px-4 py-3 sm:px-5">
          {decides ? (
            <>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-ink-2">Note for {cmd.by ?? "them"} (optional)</span>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value.slice(0, 500))}
                  placeholder="e.g. Keep it at $150 a day for now"
                  disabled={busy !== null}
                  className="h-10 rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand focus:ring-[3px] focus:ring-brand-soft"
                />
              </label>
              <span className="flex flex-wrap items-center gap-2 max-[599px]:[&>*]:flex-1">
                <Button variant="primary" icon={<Check size={15} />} onClick={() => onAction("approve", note)} loading={busy === "approve"} disabled={busy !== null && busy !== "approve"}>
                  Approve and run
                </Button>
                <Button variant="secondary" onClick={() => onAction("reject", note)} loading={busy === "reject"} disabled={busy !== null && busy !== "reject"}>
                  Reject
                </Button>
              </span>
            </>
          ) : (
            <span className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" onClick={() => onAction("withdraw")} loading={busy === "withdraw"} disabled={busy !== null && busy !== "withdraw"}>
                Withdraw
              </Button>
            </span>
          )}
        </div>
      )}
      {onRequested && cmd.mine && cmd.gap === "blocked" && <AskForThis cmd={cmd} onDone={onRequested} className="border-t border-line px-4 py-3 sm:px-5" />}
      {canAct && onLaunch && cmd.launchDraft && (
        <div className="flex flex-wrap items-center gap-3 border-t border-line bg-brand-soft/40 px-4 py-3 sm:px-5">
          <span className="flex h-8 w-8 flex-none items-center justify-center rounded-full bg-brand-soft text-brand-ink" aria-hidden="true">
            <Rocket size={16} />
          </span>
          <p className="m-0 min-w-0 flex-1 text-sm text-ink">
            <b className="font-semibold">{cmd.launchDraft.name}</b> is still a draft, so nothing runs on Meta yet. Launch it?
          </p>
          <Button variant="primary" size="sm" icon={<Rocket size={15} />} onClick={() => onLaunch(cmd.launchDraft!)} disabled={busy !== null} className="max-[599px]:w-full">
            Launch
          </Button>
        </div>
      )}
      {canAct && (cmd.status === "PREVIEW" || cmd.canRetry || cmd.canUndo || (cmd.status === "RUNNING" && busy === "confirm") || scheduled) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 sm:px-5 max-[599px]:[&>*]:flex-1">
          {nothingToDo(cmd) ? (
            <Button variant="secondary" onClick={() => onAction("cancel")} loading={busy === "cancel"} disabled={busy !== null && busy !== "cancel"}>
              Close
            </Button>
          ) : cmd.status === "PREVIEW" || cmd.status === "RUNNING" ? (
            <>
              <Button variant="primary" onClick={() => onAction("confirm")} loading={busy === "confirm" || cmd.status === "RUNNING"} disabled={!ready.length || (busy !== null && busy !== "confirm")}>
                {forApproval || waiting ? "Send for approval" : later ? (ready.length > 1 ? `Schedule ${ready.length} changes` : "Schedule") : launches ? (starts ? "Confirm and launch" : "Confirm and publish") : ready.length > 1 ? `Confirm ${ready.length} changes` : "Confirm"}
              </Button>
              {!cmd.undoOfId && (
                <Button variant="secondary" onClick={() => onAction("edit")} disabled={busy !== null || cmd.status === "RUNNING"}>
                  Edit
                </Button>
              )}
              <Button variant="ghost" onClick={() => onAction("cancel")} loading={busy === "cancel"} disabled={(busy !== null && busy !== "cancel") || cmd.status === "RUNNING"}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              {cmd.canRetry && (
                <Button variant="primary" icon={<RefreshCw size={15} />} onClick={() => onAction("retry")} loading={busy === "retry"} disabled={busy !== null && busy !== "retry"}>
                  Retry failed
                </Button>
              )}
              {cmd.canUndo && (
                <Button variant="secondary" icon={<RotateCcw size={15} />} onClick={() => onAction("undo")} loading={busy === "undo"} disabled={busy !== null && busy !== "undo"}>
                  Undo
                </Button>
              )}
              {scheduled && (
                <Button variant="ghost" onClick={() => onAction("cancel")} loading={busy === "cancel"} disabled={busy !== null && busy !== "cancel"}>
                  Cancel scheduled
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
  if (flat) return <div className="overflow-hidden rounded-ctl border border-line bg-surface">{body}</div>;
  return (
    <Card padded={false} className="overflow-hidden" aria-live="polite">
      {body}
    </Card>
  );
}
