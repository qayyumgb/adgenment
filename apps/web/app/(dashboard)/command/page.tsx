"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { ChevronDown, Command as CommandIcon, FilePlus, MessageCircleQuestion, Sparkles } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type CommandCreateOffer, type CommandItem, type CommandView } from "@/lib/api";
import { cn } from "@/lib/cn";
import { timeAgo } from "@/lib/time";
import { PageBody, PageHeader } from "@/components/app/shell/PageHeader";
import { useClientScope } from "@/components/app/shell/ClientContext";
import { useAccess } from "@/components/app/team/access";
import { Button, Card, EmptyState, Pill, Skeleton } from "@/components/app/ui";
import { ClientChip } from "@/components/app/command/ClientChip";
import { CommandBox, MARK, PickedIcon, type CommandBoxHandle, type Picked } from "@/components/app/command/CommandBox";
import { COMMAND_STATUS, CommandResult, type CommandAction } from "@/components/app/command/CommandResult";
import { AskForThis } from "@/components/app/command/AskForThis";
import { CreateSheet, type Created } from "@/components/app/command/CreateSheet";

/**
 * Advertix Command: change campaigns by typing, e.g. "Pause /Winter Sale",
 * "Set /Spring Promo to $30 a day until 15 Jan" or "Launch /Winter UK with
 * @Snow Banner and #UK 25-40". "/" picks a campaign, "@" a creative, "#" a
 * saved audience. Advertix reads the command (1 AI credit), asks when
 * something's missing (with choices to tap), and shows a preview; nothing runs
 * until Confirm. Each change goes through the normal campaign routes, so
 * approvals, Activity and Undo work as they do for clicks. Something the
 * command needs that doesn't exist yet (a new ad, audience or campaign) is
 * made with the usual AI flow in a panel, then the command carries on with
 * it. Meta and TikTok.
 */

const EXAMPLES: { label: string; text: string; caret: number }[] = [
  { label: "Pause a campaign", text: "Pause /", caret: 7 },
  { label: "Set a daily budget", text: "Set / to $50 a day", caret: 5 },
  { label: "Launch a draft", text: "Launch /", caret: 8 },
  { label: "Launch with a new ad", text: "Launch / with a new ad about ", caret: 8 },
];

const CREATE_LABEL: Record<CommandCreateOffer["kind"], string> = { creative: "Create it with AI", audience: "Create it with AI", campaign: "Create the draft" };

type Input = { text: string; mentions: Picked[] };

export default function CommandPage() {
  const api = useApiClient();
  const access = useAccess();
  const { clientId, clients, hasMultiple, setClient } = useClientScope();
  const canEdit = access.can("edit");
  const box = useRef<CommandBoxHandle>(null);
  /** The newest thing (question, preview, result) sits just above the box, at the end of the page. */
  const dock = useRef<HTMLDivElement>(null);
  /** An opened command, shown whole between the top bar and the box (its top first, if it's taller than that). */
  const reveal = (id: string) =>
    requestAnimationFrame(() => {
      const el = document.getElementById(`cmd-${id}`);
      if (!el) return;
      const r = el.getBoundingClientRect();
      const top = (document.querySelector("[data-app-bar]")?.getBoundingClientRect().bottom ?? 0) + 12;
      const bottom = (dock.current?.getBoundingClientRect().top ?? window.innerHeight) - 12;
      const by = r.top < top ? r.top - top : r.bottom > bottom ? Math.min(r.bottom - bottom, r.top - top) : 0;
      if (by) window.scrollBy({ top: by, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    });
  const toEnd = () => requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }));

  const [text, setText] = useState("");
  const [mentions, setMentions] = useState<Picked[]>([]);
  const [current, setCurrent] = useState<CommandView | null>(null);
  const [lastInput, setLastInput] = useState<Input | null>(null);
  const [busy, setBusy] = useState<CommandAction | "parse" | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  /** The tapped choice being sent. */
  const [choosing, setChoosing] = useState<string | null>(null);
  /** The create modal that's open: for a command's question, or "Create new…" under a chip. */
  const [creating, setCreating] = useState<{ offer: CommandCreateOffer; source: "command" | "pick" } | null>(null);

  const history = useApi((c) => c.getCommands(clientId), [clientId], { key: "commands", keepPrevious: true });

  // Newest commands sit next to the box: open the page at its end, once the list is in (again after switching client).
  const landed = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!history.data || landed.current === clientId) return;
    landed.current = clientId;
    requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight }));
  }, [history.data, clientId]);

  // From an approval email: "/command?open=<id>" shows that command's card.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("open");
    if (!id) return;
    const params = new URLSearchParams(window.location.search);
    params.delete("open");
    window.history.replaceState(null, "", `${window.location.pathname}${params.toString() ? `?${params}` : ""}`);
    api
      .getCommand(id)
      .then(({ command }) => {
        setCurrent(command);
        toEnd();
      })
      .catch(() => toast.error("That command isn't available. It may belong to a client you can't see."));
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // From ⌘K: "Run as command" opens this page with the text filled in (sent only on Enter).
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("q");
    if (!q) return;
    window.history.replaceState(null, "", window.location.pathname);
    setText(q.slice(0, 500));
    requestAnimationFrame(() => box.current?.focus());
  }, []);

  const asking = current?.status === "QUESTION";

  /**
   * Send the box, or (for a tapped choice, or something just made for the
   * command) the given answer, or a whole new command (`direct`: "Launch /Draft").
   */
  const send = async (chosen?: Pick<CommandView["options"][number], "label" | "id" | "kind">, made?: Created, direct?: { text: string; mentions: Picked[] }) => {
    const pick = made ? { label: made.name, id: made.id, kind: made.kind } : chosen;
    const value = direct ? direct.text : pick ? (pick.id && pick.kind ? `${MARK[pick.kind]}${pick.label}` : pick.label) : text.trim();
    if (!value || busy) return;
    const picked = direct
      ? direct.mentions.map((m) => ({ id: m.id, kind: m.kind }))
      : pick
        ? pick.id && pick.kind
          ? [{ id: pick.id, kind: pick.kind }]
          : []
        : mentions.filter((m) => text.includes(`${MARK[m.kind]}${m.name}`)).map((m) => ({ id: m.id, kind: m.kind }));
    const asking = current?.status === "QUESTION" && !direct;
    setChoosing(pick ? (pick.id ?? pick.label) : null);
    setBusy("parse");
    try {
      const { command } = asking
        ? await api.parseCommand({ commandId: current!.id, answer: value, mentions: picked, ...(made ? { created: { id: made.id, kind: made.kind } } : {}) })
        : await api.parseCommand({ text: value, mentions: picked, clientId, tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
      if (!asking) setLastInput(direct ?? { text, mentions });
      setCurrent(command);
      setText("");
      if (!asking) setMentions([]);
      if (command.status !== "QUESTION") void history.refetch();
      toEnd();
      if (command.status === "QUESTION") requestAnimationFrame(() => box.current?.focus());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't read that command. Try again.");
    } finally {
      setBusy(null);
      setChoosing(null);
    }
  };

  /** Say how a run ended (it may end after the page asked, while it watched). */
  const announce = (command: CommandView) => {
    if (command.status === "AWAITING") toast.success("Sent to an owner. Nothing changes until they approve.");
    else if (command.status === "REJECTED") toast.error("An owner rejected it. Nothing changed.");
    else if (command.status === "SCHEDULED") toast.success(command.items.some((i) => i.status === "done") ? "Done, and the rest is scheduled." : "Scheduled.");
    else if (command.status === "DONE") toast.success(command.items.filter((i) => i.status === "done").length > 1 ? "Changes made." : "Change made.");
    else if (command.status === "WAITING") toast.success("Sent to an owner for approval.");
    else if (command.status === "PARTIAL") toast.error("Some changes didn't go through.");
    else if (command.status === "FAILED") toast.error("Nothing changed. See why below.");
  };

  // Follow a run live (each change as it moves), and a scheduled command when its time comes.
  const following = useRef({ api, history, announce });
  following.current = { api, history, announce };
  useEffect(() => {
    if (!current || busy) return;
    const scheduledAt = current.items.filter((i) => i.status === "scheduled" && i.runAt).map((i) => Date.parse(i.runAt!));
    const delay =
      current.status === "RUNNING" ? 1500 : current.status === "AWAITING" ? 15_000 : current.status === "SCHEDULED" && scheduledAt.length ? Math.min(Math.max(Math.min(...scheduledAt) - Date.now() + 5000, 10_000), 3_600_000) : null;
    if (delay === null) return;
    const { id, status: was } = current;
    const t = setTimeout(async () => {
      const { api: client, history: list, announce: say } = following.current;
      try {
        const { command } = await client.getCommand(id);
        setCurrent((c) => (c?.id === id ? command : c));
        if (command.status !== "RUNNING" && command.status !== was) {
          say(command);
          void list.refetch();
        }
      } catch {
        // Look again shortly.
        setCurrent((c) => (c?.id === id ? { ...c } : c));
      }
    }, delay);
    return () => clearTimeout(t);
  }, [current, busy]);

  // A run started elsewhere (another tab, or before a reload) moves in the list too.
  const listRunning = (history.data?.commands ?? []).some((c) => c.status === "RUNNING" && c.id !== current?.id);
  useEffect(() => {
    if (!listRunning) return;
    const t = setInterval(() => void following.current.history.refetch(), 3000);
    return () => clearInterval(t);
  }, [listRunning]);

  const act = async (cmd: CommandView, a: CommandAction, note?: string) => {
    if (a === "keepPaused") return;
    if (a === "approve" || a === "reject" || a === "withdraw") {
      setBusy(a);
      try {
        const { command } = a === "withdraw" ? await api.commandAction(cmd.id, "cancel") : await api.decideCommand(cmd.id, a, note);
        setCurrent((c) => (c?.id === cmd.id ? command : c));
        toast.success(a === "approve" ? "Approved. The changes are running." : a === "reject" ? `Rejected. ${cmd.by ?? "They"} will get an email.` : "Withdrawn. Nothing changed.");
        void history.refetch();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "That didn't work. Try again.");
        void history.refetch();
      } finally {
        setBusy(null);
      }
      return;
    }
    if (a === "edit") {
      // The command comes back with its answers folded in and everything picked as chips.
      // Older commands (saved before that) bring back what was typed.
      const own = cmd.id === current?.id && lastInput;
      if (cmd.edit) {
        setText(cmd.edit.text);
        setMentions(cmd.edit.mentions.map((m) => ({ id: m.id, name: m.name, kind: m.kind, platform: m.platform ?? (m.kind === "campaign" ? "META" : null), ...(m.creativeType ? { creativeType: m.creativeType } : {}) })));
      } else {
        setText(own ? lastInput.text : cmd.text);
        setMentions(own ? lastInput.mentions : []);
      }
      if (cmd.id === current?.id) setCurrent(null);
      void api.commandAction(cmd.id, "cancel").then(() => history.refetch()).catch(() => undefined);
      requestAnimationFrame(() => box.current?.focus());
      return;
    }
    setBusy(a);
    if (a === "confirm") setCurrent({ ...cmd, status: "RUNNING", items: cmd.items.map((i) => (i.status === "ready" && !i.runAt ? { ...i, status: "queued" } : i)) });
    try {
      const { command } = await api.commandAction(cmd.id, a);
      // A scheduled command stays in view once cancelled, with what already ran.
      if (a === "cancel") setCurrent((c) => (cmd.status === "SCHEDULED" && c?.id === cmd.id ? command : c?.id === cmd.id ? null : c));
      else setCurrent(command);
      if (a === "cancel" && cmd.status === "SCHEDULED") toast.success("Cancelled. Nothing else runs.");
      if (a === "undo") toEnd();
      // Usually it's running now: the page follows it (above) and says how it ended.
      if ((a === "confirm" || a === "retry") && command.status !== "RUNNING") announce(command);
      void history.refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "That didn't work. Try again.");
      if (a === "confirm") setCurrent(cmd);
    } finally {
      setBusy(null);
    }
  };

  /** The "Keep it paused" switch on a launch preview: flips at once, and goes back if it doesn't save. */
  const keepPaused = async (cmd: CommandView, itemId: string, on: boolean) => {
    setBusy("keepPaused");
    setCurrent((c) => (c?.id === cmd.id ? { ...c, items: c.items.map((i) => (i.id === itemId ? { ...i, keepPaused: on } : i)) } : c));
    try {
      const { command } = await api.setKeepPaused(cmd.id, itemId, on);
      setCurrent((c) => (c?.id === cmd.id ? command : c));
    } catch (err) {
      setCurrent((c) => (c?.id === cmd.id ? cmd : c));
      toast.error(err instanceof Error ? err.message : "That didn't work. Try again.");
    } finally {
      setBusy(null);
    }
  };

  /** "Launch it" on a command that touched a draft: a new launch command, previewed before anything runs. */
  const launch = (cmd: CommandView, d: { id: string; name: string; platform?: string | null }) => {
    // A preview with nothing to change is done with.
    if (cmd.status === "PREVIEW") void api.commandAction(cmd.id, "cancel").catch(() => undefined);
    void send(undefined, undefined, { text: `Launch /${d.name}`, mentions: [{ id: d.id, name: d.name, kind: "campaign", platform: d.platform ?? "META" }] });
  };

  /** "Launch the copy": fill the box with the next command, its campaign already picked. */
  const next = (n: NonNullable<CommandItem["next"]>) => {
    setMentions(n.mentions.map((m) => ({ id: m.id, name: m.name, kind: m.kind, platform: m.platform ?? "META" })));
    box.current?.fill(n.text);
  };

  // Oldest first, so the newest is just above the box.
  const list = (history.data?.commands ?? []).filter((c) => c.id !== current?.id && c.status !== "QUESTION").reverse();
  /** On "All clients": whose campaigns a command was about. */
  const whose = (c: CommandView) => clients.find((x) => x.id === c.clientId)?.name ?? [...new Set(c.items.map((i) => i.clientName).filter(Boolean))].join(", ");
  /** An owner looking at someone else's command that waits for approval. */
  const decides = (c: CommandView) => c.status === "AWAITING" && access.role === "OWNER" && !c.mine;
  const ownerOrMine = (c: CommandView) => canEdit && (c.mine || access.role === "OWNER");

  return (
    <>
      <PageHeader kicker="Your workspace · command" title="Command" summary="Type what to change. Advertix shows a preview, and nothing runs until you confirm." />
      <PageBody className="mx-auto w-full max-w-[980px] flex-1 gap-4 pb-0">
        {/* Like a chat: recent commands oldest to newest, then what's being worked on, then the box. */}
        <section className="flex flex-col gap-2" aria-labelledby="cmd-history">
          <h2 id="cmd-history" className="m-0 text-sm font-semibold text-ink-2">
            Recent commands
          </h2>
          {history.loading && !history.data ? (
            <div className="flex flex-col gap-2">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-[46px]" />
              ))}
            </div>
          ) : history.error && !history.data ? (
            <Card className="flex flex-wrap items-center gap-3">
              <span className="flex-1 text-sm text-ink-2">Couldn&apos;t load your recent commands.</span>
              <Button size="sm" onClick={() => void history.refetch()}>
                Try again
              </Button>
            </Card>
          ) : !list.length ? (
            <EmptyState icon={<CommandIcon size={28} />} title="No commands yet" body="Commands you run show up here, with what each one changed and an Undo for 7 days." dashed />
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {list.map((c) => {
                const s = COMMAND_STATUS[c.status];
                const expanded = open === c.id;
                const changed = c.items.filter((i) => i.status === "done").length;
                return (
                  <li key={c.id} id={`cmd-${c.id}`} className="overflow-hidden rounded-card border border-line bg-surface">
                    <button type="button" onClick={() => {
                        setOpen(expanded ? null : c.id);
                        if (!expanded) reveal(c.id);
                      }} aria-expanded={expanded} title={c.text} className="flex min-h-[44px] w-full items-center gap-2.5 px-3.5 py-2 text-left hover:bg-surface-2">
                      <span className={cn("min-w-0 flex-1 text-sm font-medium", expanded ? "break-words" : "truncate")}>{c.text}</span>
                      <Pill tone={s.tone} className="flex-none text-xs">
                        {c.undone ? "Undone" : decides(c) ? "Needs your approval" : s.label}
                      </Pill>
                      {!clientId && hasMultiple && whose(c) && (
                        <span className="max-w-[160px] flex-none truncate text-xs text-ink-3 max-[719px]:hidden" title={whose(c)}>
                          {whose(c)}
                        </span>
                      )}
                      {changed > 0 && (
                        <span className="flex-none whitespace-nowrap text-xs text-ink-2 max-[599px]:hidden">
                          {changed} change{changed === 1 ? "" : "s"}
                        </span>
                      )}
                      <span className="flex-none whitespace-nowrap text-xs text-ink-3 max-[599px]:hidden">
                        {timeAgo(c.createdAt)}
                        {!c.mine && c.by ? ` · ${c.by}` : ""}
                      </span>
                      <ChevronDown size={16} className={cn("flex-none text-ink-3 transition-transform", expanded && "rotate-180")} aria-hidden="true" />
                    </button>
                    {expanded && (
                      <div className="border-t border-line bg-surface-2 p-3">
                        {c.items.length ? (
                          <CommandResult
                            cmd={c}
                            busy={busy === "approve" || busy === "reject" || busy === "withdraw" ? busy : null}
                            onAction={(a, note) => void act(c, a, note)}
                            onNext={next}
                            canAct={ownerOrMine(c) && busy === null}
                            decides={decides(c)}
                            flat
                          />
                        ) : (
                          <p className="m-0 px-1 text-sm text-ink-2">{c.question ?? "Nothing to show."}</p>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="flex flex-col gap-4 empty:hidden">
          {!canEdit && !access.loading && (
            <p className="m-0 rounded-ctl bg-surface-2 px-4 py-3 text-sm text-ink-2">Your role can see commands but not change campaigns. {access.why("edit")}</p>
          )}

          {current && current.status === "QUESTION" && (
            <div className="flex items-start gap-3 rounded-card border border-line bg-surface px-4 py-3.5" aria-live="polite">
              <MessageCircleQuestion size={20} className="mt-0.5 flex-none text-brand" aria-hidden="true" />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-sm text-ink-2">You asked: “{current.text}”</span>
                <span className="text-[15px] font-semibold [text-wrap:pretty]">{current.question}</span>
                {current.create && canEdit && (
                  <div className="mt-2 flex flex-col gap-2 rounded-ctl border border-brand-mid bg-brand-soft p-3">
                    {current.create.brief && (
                      <span className="text-sm text-ink-2 [text-wrap:pretty]">
                        From your words: <span className="text-ink">“{current.create.brief}”</span>
                      </span>
                    )}
                    <span className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        icon={current.create.kind === "campaign" ? <FilePlus size={16} /> : <Sparkles size={16} />}
                        onClick={() => setCreating({ offer: current.create!, source: "command" })}
                        disabled={busy !== null}
                        loading={busy === "parse" && choosing !== null && !current.options.some((o) => (o.id ?? o.label) === choosing)}
                      >
                        {CREATE_LABEL[current.create.kind]}
                      </Button>
                      <span className="text-sm text-ink-2">{current.create.kind === "campaign" ? "Free. You check it before it's saved." : "Uses AI credits, as in the studio. Nothing is saved until you pick it."}</span>
                    </span>
                  </div>
                )}
                {current.create && current.options.length > 0 && canEdit && <span className="mt-1 text-sm text-ink-2">Or pick one you have:</span>}
                {current.options.length > 0 && canEdit && (
                  <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Choose an answer">
                    {current.options.map((o) => {
                      const key = o.id ?? o.label;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => void send(o)}
                          disabled={busy !== null}
                          aria-busy={choosing === key || undefined}
                          className="flex min-h-[44px] max-w-full items-center gap-2 rounded-ctl border border-line-2 bg-surface px-3.5 py-2 text-left text-sm font-medium text-ink transition-colors hover:border-brand hover:bg-brand-soft hover:text-brand-ink disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-line-2 disabled:hover:bg-surface disabled:hover:text-ink"
                        >
                          {choosing === key ? (
                            <span className="h-4 w-4 flex-none animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" aria-hidden="true" />
                          ) : (
                            o.kind && <PickedIcon item={{ kind: o.kind, platform: o.platform }} />
                          )}
                          <span className="min-w-0 break-words">{o.label}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => box.current?.focus()}
                      disabled={busy !== null}
                      className="min-h-[44px] rounded-ctl px-3.5 py-2 text-sm font-medium text-ink-2 hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Something else…
                    </button>
                  </div>
                )}
              </div>
              <Button variant="ghost" size="sm" onClick={() => act(current, "cancel")} loading={busy === "cancel"}>
                Start over
              </Button>
            </div>
          )}

          {current && current.status === "UNSUPPORTED" && (
            <div className="flex flex-col gap-2 rounded-card border border-line bg-surface px-4 py-3.5" aria-live="polite">
              <span className="text-sm text-ink-2">You asked: “{current.text}”</span>
              <span className="text-[15px] [text-wrap:pretty]">{current.question}</span>
              <span className="text-sm text-ink-2">For now, Command can pause and resume Meta and TikTok campaigns and change their budgets and dates. On Meta it can also launch and duplicate campaigns, change audiences, add creatives, and make new creatives, audiences and draft campaigns.</span>
              {current.mine && current.gap === "unsupported" && <AskForThis cmd={current} onDone={(c) => setCurrent((x) => (x?.id === c.id ? c : x))} className="mt-1 border-t border-line pt-3" />}
            </div>
          )}

          {current && !["QUESTION", "UNSUPPORTED", "CANCELLED"].includes(current.status) && (
            <CommandResult cmd={current} busy={busy === "parse" ? null : busy} onAction={(a, note) => act(current, a, note)} onNext={next} onLaunch={(d) => launch(current, d)} onKeepPaused={(id, on) => void keepPaused(current, id, on)} onRequested={(c) => setCurrent((x) => (x?.id === c.id ? c : x))} canAct={ownerOrMine(current)} decides={decides(current)} />
          )}
        </div>

        {/* The box stays at the bottom of the screen (above the tab bar on phones). */}
        <div ref={dock} className="sticky bottom-[calc(66px+env(safe-area-inset-bottom))] z-20 mt-auto flex flex-col gap-2 bg-bg pb-4 pt-2 before:pointer-events-none before:absolute before:inset-x-0 before:-top-5 before:h-5 before:bg-gradient-to-t before:from-bg before:to-transparent min-[900px]:bottom-0">
          {!asking && !text && !current && canEdit && (
            // One line on phones: swipe sideways for more.
            <div className="flex flex-wrap gap-1.5 max-[599px]:flex-nowrap max-[599px]:overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" aria-label="Examples">
              {EXAMPLES.map((e) => (
                <button
                  key={e.label}
                  type="button"
                  onClick={() => box.current?.fill(e.text, e.caret)}
                  className="h-8 flex-none whitespace-nowrap rounded-full border border-line-2 bg-surface px-3 text-[13px] text-ink-2 transition-colors hover:border-brand hover:text-ink"
                >
                  {e.label}
                </button>
              ))}
            </div>
          )}
          <CommandBox
            ref={box}
            value={text}
            onChange={setText}
            mentions={mentions}
            onMentionsChange={setMentions}
            onSubmit={() => void send()}
            busy={busy === "parse"}
            disabled={!canEdit}
            clientId={clientId}
            scope={
              <ClientChip
                disabled={!canEdit || asking || busy !== null}
                disabledWhy={asking ? "Answer the question or start over to change client." : undefined}
                onSwitch={(id) => {
                  // Picked campaigns, creatives and audiences may be the other client's: unlink them (the words stay).
                  if (mentions.length) {
                    setMentions([]);
                    toast("Switched client. Pick the campaigns, creatives and audiences again from this client.");
                  }
                  setClient(id);
                }}
              />
            }
            onCreate={(kind, q) => setCreating({ offer: { kind, name: q || null, brief: q || null, clientId }, source: "pick" })}
            label={asking ? "Your answer" : "Command"}
            placeholder={asking ? "Type your answer…" : "e.g. Pause /Winter Sale, or launch /Spring Promo with @Banner"}
          />
          <p className="m-0 text-xs text-ink-3 max-[599px]:hidden">
            Type <kbd className="rounded border border-line-2 px-1 font-sans">/</kbd> for a campaign, <kbd className="rounded border border-line-2 px-1 font-sans">@</kbd> for a creative, <kbd className="rounded border border-line-2 px-1 font-sans">#</kbd> for an audience · Ask for a new ad or audience and Advertix makes it with AI · Enter to send · Each new command uses 1 AI credit · Meta and TikTok campaigns for now
          </p>
        </div>
      </PageBody>
      {creating && (
        <CreateSheet
          offer={creating.offer}
          source={creating.source}
          fallbackClientId={clientId}
          onClose={() => setCreating(null)}
          onCreated={(items) => {
            const via = creating.source;
            setCreating(null);
            // A command's question: the new item is the answer. From a chip: it goes into the box.
            if (via === "command" && items[0]) void send(undefined, items[0]);
            else box.current?.insert(items.map((i) => ({ id: i.id, name: i.name, kind: i.kind, platform: i.platform ?? (i.kind === "campaign" ? "META" : null) })));
          }}
        />
      )}
    </>
  );
}
