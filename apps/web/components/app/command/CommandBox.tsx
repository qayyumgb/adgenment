"use client";

import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode } from "react";
import { ArrowUp, ChevronDown, Film, Image as ImageIcon, LayoutGrid, Megaphone, Plus, Search, Type, Users, X } from "lucide-react";
import { useApiClient, type CreativeType, type MentionKind } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { Menu, PlatformBadge, useInSheet, usePhone, type PlatformKey } from "@/components/app/ui";

/**
 * The Command input: plain text, "/" to pick a campaign, "@" a creative and
 * "#" a saved audience. A picked item stays in the text ("/Winter Sale",
 * "@Snow Banner", "#UK 25-40") and is listed as a chip below, holding its id,
 * so Advertix never has to guess what was meant. Enter sends, Shift+Enter
 * adds a line. The Campaigns, Creatives and Audiences chips at the bottom of
 * the box do the same by click: a searchable list, and "Create new…".
 */

export type CommandBoxHandle = {
  focus: () => void;
  /** Replace the text and put the caret at `caret` (default: the end). */
  fill: (text: string, caret?: number) => void;
  /** Put picked items in the text where the caret was ("/Winter Sale "). */
  insert: (items: Picked | Picked[]) => void;
};

/** Something picked with "/", "@" or "#". */
export type Picked = {
  id: string;
  name: string;
  kind: MentionKind;
  /** Campaigns: their platform, for the badge. */
  platform?: string | null;
  /** Creatives: image, video… for the icon. */
  creativeType?: CreativeType;
};

export const MARK: Record<MentionKind, string> = { campaign: "/", creative: "@", audience: "#" };
const KIND_OF: Record<string, MentionKind> = { "/": "campaign", "@": "creative", "#": "audience" };
const NOUN: Record<MentionKind, string> = { campaign: "campaign", creative: "creative", audience: "audience" };

type Query = { start: number; text: string; kind: MentionKind };
type Row = Picked & { sub: string };

const STATUS_WORD: Record<string, string> = { ACTIVE: "Active", PAUSED: "Paused", DRAFT: "Draft", ENDED: "Ended" };

/** The "/…", "@…" or "#…" being typed at the caret, if any. */
function queryAt(value: string, caret: number, picked: Picked[]): Query | null {
  const before = value.slice(0, caret);
  const at = Math.max(before.lastIndexOf("/"), before.lastIndexOf("@"), before.lastIndexOf("#"));
  if (at < 0) return null;
  // Only at the start of a word, so links ("https://…") and emails don't open the list.
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const kind = KIND_OF[before[at]];
  const text = before.slice(at + 1);
  if (text.length > 60 || /\n/.test(text) || text.split(" ").length > 6) return null;
  // Already a picked item ("/Winter Sale …"): not a new search.
  if (picked.some((m) => m.kind === kind && value.slice(at + 1).startsWith(m.name) && text.length >= m.name.length)) return null;
  return { start: at, text, kind };
}

export function PickedIcon({ item, size = 20 }: { item: Pick<Picked, "kind" | "platform" | "creativeType">; size?: number }) {
  if (item.kind === "campaign") return <PlatformBadge platform={(item.platform ?? "META") as PlatformKey} size={size as 20 | 22} />;
  const Icon = item.kind === "audience" ? Users : item.creativeType === "VIDEO" ? Film : item.creativeType === "CAROUSEL" ? LayoutGrid : item.creativeType === "TEXT" ? Type : ImageIcon;
  return (
    <span className="flex flex-none items-center justify-center rounded-full bg-surface-3 text-ink-2" style={{ width: size, height: size }} aria-hidden="true">
      <Icon size={Math.round(size * 0.6)} />
    </span>
  );
}

type ApiClient = ReturnType<typeof useApiClient>;

const CREATIVE_WORD: Record<string, string> = { IMAGE: "Image", VIDEO: "Video", CAROUSEL: "Carousel", TEXT: "Text" };

/** Search what can be picked: the same lists "/", "@" and "#" open. */
async function loadRows(api: ApiClient, kind: MentionKind, q: string, clientId: string | null): Promise<Row[]> {
  if (kind === "creative") {
    const r = await api.mentionCreatives(q.trim(), clientId);
    return r.creatives.map((c) => ({
      id: c.id,
      name: c.name,
      kind,
      creativeType: c.type,
      sub: [c.clientName ?? "Shared", CREATIVE_WORD[c.type] ?? c.type, !c.ready ? (c.type === "VIDEO" ? "Not uploaded to Meta yet" : "No image") : c.hasText ? "Has ad text" : null].filter(Boolean).join(" · "),
    }));
  }
  if (kind === "audience") {
    const r = await api.mentionAudiences(q.trim(), clientId);
    return r.audiences.map((a) => ({ id: a.id, name: a.name, kind, sub: [a.clientName ?? "Shared", a.summary].filter(Boolean).join(" · ") }));
  }
  const r = await api.mentionCampaigns(q.trim(), clientId);
  return r.campaigns.map((c) => ({
    id: c.id,
    name: c.name,
    kind,
    platform: c.platform,
    sub: [c.clientName, STATUS_WORD[c.status] ?? c.status, c.budget > 0 ? `${fmtMoney(c.budget, c.currency)}${c.budgetType === "DAILY" ? " a day" : " total"}` : null].filter(Boolean).join(" · "),
  }));
}

/** One result: icon, name, and a line about it. Bigger on phones, for thumbs. */
function RowView({ row, active, big = false }: { row: Row; active: boolean; big?: boolean }) {
  return (
    <>
      <PickedIcon item={row} size={big ? 22 : 20} />
      <span className={cn("flex min-w-0 flex-1 flex-col", big ? "gap-0.5 leading-snug" : "leading-tight")}>
        <span className={cn("truncate font-medium", big ? "text-[15px]" : "text-[13px]")}>{row.name}</span>
        <span className={cn("truncate", big ? "text-[13px]" : "text-xs", active ? "text-brand-ink" : "text-ink-2")}>{row.sub}</span>
      </span>
    </>
  );
}

const CHIPS: { kind: MentionKind; label: string; icon: typeof Users }[] = [
  { kind: "campaign", label: "Campaigns", icon: Megaphone },
  { kind: "creative", label: "Creatives", icon: ImageIcon },
  { kind: "audience", label: "Audiences", icon: Users },
];

/** A chip's list: search, pick, or create a new one. */
function PickList({ kind, clientId, onPick, onCreate, close }: { kind: MentionKind; clientId: string | null; onPick: (row: Row) => void; onCreate?: (kind: MentionKind, q: string) => void; close: () => void }) {
  const api = useApiClient();
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState(false);
  const noun = NOUN[kind];
  // In a phone sheet the list scrolls with the sheet, and the keyboard waits for a tap on Search.
  const sheet = useInSheet();
  useEffect(() => {
    let live = true;
    setError(false);
    const t = setTimeout(() => {
      loadRows(api, kind, q, clientId)
        .then((r) => live && setRows(r))
        .catch(() => live && setError(true));
    }, q ? 200 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [api, kind, q, clientId]);
  return (
    <div className="flex flex-col">
      <label className={cn("mb-1 flex items-center gap-2 rounded-ctl border border-line-2 bg-surface px-2.5 focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand-soft", sheet ? "sticky top-0 z-[1] h-11" : "h-9")}>
        <Search size={15} className="flex-none text-ink-3" aria-hidden="true" />
        <input
          autoFocus={!sheet}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && rows?.[0]) {
              e.preventDefault();
              onPick(rows[0]);
              close();
            }
          }}
          placeholder={`Search ${noun}s`}
          aria-label={`Search ${noun}s`}
          className={cn("h-full min-w-0 flex-1 border-0 bg-transparent text-ink outline-none placeholder:text-ink-3", sheet ? "text-base" : "text-[13px]")}
        />
      </label>
      <div className={sheet ? "" : "max-h-[260px] overflow-y-auto"}>
        {error ? (
          <p className="m-0 px-2.5 py-2.5 text-[13px] text-neg">Couldn&apos;t load {noun}s. Try again in a moment.</p>
        ) : rows === null ? (
          <p className="m-0 px-2.5 py-2.5 text-[13px] text-ink-2">Loading {noun}s…</p>
        ) : !rows.length ? (
          <p className="m-0 px-2.5 py-2.5 text-[13px] text-ink-2">{q.trim() ? `No ${noun} matches “${q.trim()}”.` : `No ${noun}s yet.`}</p>
        ) : (
          rows.map((row) => (
            <button
              key={row.id}
              type="button"
              role="menuitem"
              onClick={() => (onPick(row), close())}
              className={cn("flex w-full items-center gap-2.5 rounded-ctl px-2.5 text-left text-ink hover:bg-brand-soft hover:text-brand-ink focus-visible:bg-brand-soft focus-visible:outline-none", sheet ? "min-h-[56px] gap-3 py-2" : "min-h-[40px] py-1.5")}
            >
              <RowView row={row} active={false} big={sheet} />
            </button>
          ))
        )}
      </div>
      {onCreate && (
        <button
          type="button"
          role="menuitem"
          onClick={() => (close(), onCreate(kind, q.trim()))}
          className={cn("mt-1 flex w-full items-center gap-2.5 rounded-ctl border-t border-line px-2.5 pt-1 text-left font-semibold text-brand hover:bg-brand-soft focus-visible:bg-brand-soft focus-visible:outline-none", sheet ? "min-h-[56px] text-[15px]" : "min-h-[40px] text-[13px]")}
        >
          <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-brand-soft text-brand-ink" aria-hidden="true">
            <Plus size={14} strokeWidth={2.5} />
          </span>
          Create new {noun}
        </button>
      )}
    </div>
  );
}

export const CommandBox = forwardRef<
  CommandBoxHandle,
  {
    value: string;
    onChange: (v: string) => void;
    mentions: Picked[];
    onMentionsChange: (m: Picked[]) => void;
    onSubmit: () => void;
    busy?: boolean;
    disabled?: boolean;
    placeholder: string;
    clientId: string | null;
    label: string;
    /** "Create new…" in a chip's list. */
    onCreate?: (kind: MentionKind, q: string) => void;
    /** First in the chip row: which client it's for (nothing with one client). */
    scope?: ReactNode;
  }
>(function CommandBox({ value, onChange, mentions, onMentionsChange, onSubmit, busy = false, disabled = false, placeholder, clientId, label, onCreate, scope }, ref) {
  const api = useApiClient();
  const area = useRef<HTMLTextAreaElement>(null);
  /** Where the caret was when the box lost focus (a chip's list takes it). */
  const caret = useRef<number | null>(null);
  const listId = useId();
  const [query, setQuery] = useState<Query | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  // Rows with the search they answer ("creative:QA test"), so Enter never picks rows from an older search.
  const [loaded, setLoaded] = useState<{ key: string; rows: Row[] }>({ key: "", rows: [] });
  const pendingEnter = useRef<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [active, setActive] = useState(0);
  const phone = usePhone();

  const sync = (v = value) => {
    const el = area.current;
    if (!el) return;
    const q = queryAt(v, el.selectionStart ?? v.length, mentions);
    setQuery(q && q.start !== dismissed ? q : null);
  };

  const insert = (picked: Picked | Picked[]) => {
    const items = Array.isArray(picked) ? picked : [picked];
    if (!items.length) return;
    const at = Math.min(caret.current ?? value.length, value.length);
    const before = value.slice(0, at);
    const after = value.slice(at);
    const text = `${before && !/\s$/.test(before) ? " " : ""}${items.map((i) => `${MARK[i.kind]}${i.name}`).join(" and ")} `;
    onChange(before + text + after.replace(/^ /, ""));
    const fresh = items.filter((i) => !mentions.some((m) => m.id === i.id));
    if (fresh.length) onMentionsChange([...mentions, ...fresh]);
    setQuery(null);
    const end = before.length + text.length;
    caret.current = end;
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(end, end);
    });
  };

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    fill: (text, caret) => {
      onChange(text);
      setDismissed(null);
      requestAnimationFrame(() => {
        const el = area.current;
        if (!el) return;
        el.focus();
        const at = caret ?? text.length;
        el.setSelectionRange(at, at);
        setQuery(queryAt(text, at, mentions));
      });
    },
    insert,
  }));

  // Grow with the text, up to a point.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value]);

  // Search for the "/…", "@…" or "#…" being typed.
  const q = query?.text ?? null;
  const kind = query?.kind ?? null;
  useEffect(() => {
    if (q === null || kind === null) return;
    let live = true;
    setSearching(true);
    setSearchError(false);
    const t = setTimeout(() => {
      loadRows(api, kind, q, clientId)
        .then((rows) => live && (setLoaded({ key: `${kind}:${q}`, rows }), setActive(0)))
        .catch(() => live && setSearchError(true))
        .finally(() => live && setSearching(false));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, kind, clientId, api]);

  const open = query !== null && !disabled;
  const key = query ? `${query.kind}:${query.text}` : "";
  // While the next search loads, the last rows of the same kind stay up; another kind's never show.
  const results = query && loaded.key.startsWith(`${query.kind}:`) ? loaded.rows : [];
  const fresh = loaded.key === key;

  const pick = (row: Row) => {
    const el = area.current;
    if (!el || !query) return;
    const caret = el.selectionStart ?? value.length;
    const insert = `${MARK[row.kind]}${row.name} `;
    const next = value.slice(0, query.start) + insert + value.slice(caret).replace(/^ /, "");
    onChange(next);
    if (!mentions.some((m) => m.id === row.id)) {
      const { sub: _sub, ...picked } = row;
      onMentionsChange([...mentions, picked]);
    }
    setQuery(null);
    requestAnimationFrame(() => {
      el.focus();
      const at = query.start + insert.length;
      el.setSelectionRange(at, at);
    });
  };

  const unlink = (m: Picked) => {
    onMentionsChange(mentions.filter((x) => x.id !== m.id));
    onChange(value.split(`${MARK[m.kind]}${m.name}`).join(m.name));
  };

  // The rows an early Enter waited for are in: pick the top one (if it's still what's typed).
  useEffect(() => {
    if (!pendingEnter.current || pendingEnter.current !== loaded.key) return;
    pendingEnter.current = null;
    if (query && key === loaded.key && loaded.rows[0]) pick(loaded.rows[0]);
    // Only when new rows arrive; pick and the query are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter before the rows for what's typed arrive: pick the top one when they do.
    if (open && !fresh && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      pendingEnter.current = key;
      return;
    }
    if (open && results.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (a + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(results[active] ?? results[0]);
        return;
      }
    }
    if (open && e.key === "Escape") {
      e.preventDefault();
      setDismissed(query!.start);
      setQuery(null);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!busy && value.trim()) onSubmit();
    }
  };

  /** The client, Campaigns, Creatives and Audiences chips: inside the box on wider screens, under it on phones (`under`, brand outline). */
  const chips = (under: boolean) => (
    <>
      {scope && (
        <span className="flex flex-none items-center gap-1.5 empty:hidden after:mx-0.5 after:h-5 after:w-px after:bg-line-2 after:content-['']">
          {scope}
        </span>
      )}
      {CHIPS.map((c) => (
        <Menu
          key={c.kind}
          width={320}
          sheet={c.label}
          className="flex-none"
          trigger={(p) => (
            <button
              {...p}
              type="button"
              disabled={disabled}
              className={cn(
                "flex items-center gap-1 whitespace-nowrap rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-60",
                under
                  ? "h-9 border-brand/60 bg-surface px-3 text-[14px] font-medium text-brand hover:border-brand active:bg-brand-soft"
                  : "h-8 border-line bg-surface px-2.5 text-[13px] font-medium text-ink-2 hover:border-line-2 hover:text-ink",
                p.className
              )}
            >
              <c.icon size={under ? 15 : 14} aria-hidden="true" />
              {c.label}
              <ChevronDown size={under ? 14 : 13} className={under ? "text-brand" : "text-ink-3"} aria-hidden="true" />
            </button>
          )}
        >
          {(close) => <PickList kind={c.kind} clientId={clientId} close={close} onCreate={onCreate} onPick={({ sub: _sub, ...item }) => insert(item)} />}
        </Menu>
      ))}
    </>
  );

  const linked = mentions.filter((m) => value.includes(`${MARK[m.kind]}${m.name}`));
  const noun = query ? NOUN[query.kind] : "campaign";

  return (
    <div className="relative">
      <div className={cn("flex flex-col rounded-card border border-line-2 bg-surface shadow-sm transition-colors focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand-soft", disabled && "bg-surface-2")}>
      <div className="flex items-end gap-2 p-2 pl-4">
        <textarea
          ref={area}
          rows={1}
          value={value}
          disabled={disabled}
          aria-label={label}
          placeholder={placeholder}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && results[active] ? `${listId}-${active}` : undefined}
          onChange={(e) => {
            onChange(e.target.value);
            if (dismissed !== null && !/[/@#]/.test(e.target.value)) setDismissed(null);
            requestAnimationFrame(() => sync(e.target.value));
          }}
          onKeyDown={onKeyDown}
          onClick={() => sync()}
          onKeyUp={(e) => (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") && sync()}
          onBlur={(e) => {
            caret.current = e.currentTarget.selectionStart;
            setTimeout(() => setQuery(null), 150);
          }}
          className="max-h-[200px] min-h-[44px] flex-1 resize-none border-0 bg-transparent py-2.5 text-[15px] leading-6 text-ink outline-none placeholder:text-ink-3 disabled:cursor-not-allowed"
        />
        <button
          type="button"
          aria-label={busy ? "Reading your command" : "Send"}
          title={busy ? "Reading your command" : "Send (Enter)"}
          onClick={() => !busy && value.trim() && onSubmit()}
          disabled={disabled || busy || !value.trim()}
          className="flex h-11 w-11 flex-none items-center justify-center rounded-ctl bg-brand text-white transition-colors hover:bg-brand-hover disabled:cursor-not-allowed disabled:bg-surface-3 disabled:text-ink-3"
        >
          {busy ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" aria-hidden="true" /> : <ArrowUp size={18} />}
        </button>
      </div>
      {/* Pick by click: each chip opens its list, with "Create new…". On phones the row sits under the box instead. */}
      <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2.5 max-[599px]:hidden" role="group" aria-label="Add to the command">
        {chips(false)}
      </div>
      </div>

      {/* Phones: under the box, brand outline, one line (swipe sideways for the rest). */}
      <div className="mt-1 flex items-center gap-2 overflow-x-auto px-0.5 py-1 [scrollbar-width:none] min-[600px]:hidden [&::-webkit-scrollbar]:hidden" role="group" aria-label="Add to the command">
        {chips(true)}
      </div>

      {linked.length > 0 && (
        <ul aria-label="Picked items" className="m-0 mt-2 flex list-none flex-wrap gap-1.5 p-0">
          {linked.map((m) => (
            <li key={m.id} className="flex min-h-[36px] max-w-full items-center gap-1.5 rounded-full border border-line bg-surface-2 py-1 pl-1.5 pr-1 text-sm">
              <PickedIcon item={m} />
              <span className="min-w-0 truncate font-medium">{m.name}</span>
              <button type="button" onClick={() => unlink(m)} aria-label={`Unlink ${m.name}`} className="flex h-7 w-7 flex-none items-center justify-center rounded-full text-ink-3 hover:bg-surface-3 hover:text-ink">
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={`${noun[0].toUpperCase()}${noun.slice(1)}s`}
          className="absolute inset-x-0 bottom-full z-30 mb-2 max-h-[min(320px,50vh)] overflow-y-auto rounded-card border border-line bg-surface p-1.5 shadow-pop max-[599px]:max-h-[min(360px,45dvh)] max-[599px]:rounded-[20px] max-[599px]:p-2"
        >
          {/* On phones the keyboard is up, so the list rises from the box like a sheet, with bigger rows. */}
          {phone && <p className="m-0 px-2.5 pb-1 pt-1.5 text-[13px] font-medium text-ink-2">{noun[0].toUpperCase()}{noun.slice(1)}s</p>}
          {searching && !results.length ? (
            <p className="m-0 px-3 py-3 text-sm text-ink-2">Searching {noun}s…</p>
          ) : searchError ? (
            <p className="m-0 px-3 py-3 text-sm text-neg">Couldn&apos;t load {noun}s. Keep typing to try again.</p>
          ) : !results.length ? (
            <p className="m-0 px-3 py-3 text-sm text-ink-2">{query?.text.trim() ? `No ${noun} matches “${query.text.trim()}”.` : `No ${noun}s yet.`}</p>
          ) : (
            results.map((row, i) => (
              <div
                key={row.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(row)}
                onMouseMove={() => setActive(i)}
                className={cn("flex cursor-pointer items-center gap-2.5 rounded-ctl px-2.5", phone ? "min-h-[56px] gap-3 py-2" : "min-h-[40px] py-1.5", i === active ? "bg-brand-soft text-brand-ink" : "text-ink")}
              >
                <RowView row={row} active={i === active} big={phone} />
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
});
