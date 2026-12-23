"use client";

import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import { ArrowUp, Film, Image as ImageIcon, LayoutGrid, Type, Users, X } from "lucide-react";
import { useApiClient, type CreativeType, type MentionKind } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { PlatformBadge, type PlatformKey } from "@/components/app/ui";

/**
 * The Command input: plain text, "/" to pick a campaign, "@" a creative and
 * "#" a saved audience. A picked item stays in the text ("/Winter Sale",
 * "@Snow Banner", "#UK 25-40") and is listed as a chip below, holding its id,
 * so Advertix never has to guess what was meant. Enter sends, Shift+Enter
 * adds a line.
 */

export type CommandBoxHandle = {
  focus: () => void;
  /** Replace the text and put the caret at `caret` (default: the end). */
  fill: (text: string, caret?: number) => void;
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
  if (text.length > 40 || /\n/.test(text) || text.split(" ").length > 4) return null;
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

const CREATIVE_WORD: Record<string, string> = { IMAGE: "Image", VIDEO: "Video", CAROUSEL: "Carousel", TEXT: "Text" };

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
  }
>(function CommandBox({ value, onChange, mentions, onMentionsChange, onSubmit, busy = false, disabled = false, placeholder, clientId, label }, ref) {
  const api = useApiClient();
  const area = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [query, setQuery] = useState<Query | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [results, setResults] = useState<Row[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [active, setActive] = useState(0);

  const sync = (v = value) => {
    const el = area.current;
    if (!el) return;
    const q = queryAt(v, el.selectionStart ?? v.length, mentions);
    setQuery(q && q.start !== dismissed ? q : null);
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
    const load = async (): Promise<Row[]> => {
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
    };
    const t = setTimeout(() => {
      load()
        .then((rows) => live && (setResults(rows), setActive(0)))
        .catch(() => live && setSearchError(true))
        .finally(() => live && setSearching(false));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, kind, clientId, api]);

  const open = query !== null && !disabled;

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

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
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

  const linked = mentions.filter((m) => value.includes(`${MARK[m.kind]}${m.name}`));
  const noun = query ? NOUN[query.kind] : "campaign";

  return (
    <div className="relative">
      <div className={cn("flex items-end gap-2 rounded-card border border-line-2 bg-surface p-2 pl-4 shadow-sm transition-colors focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand-soft", disabled && "bg-surface-2")}>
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
          onBlur={() => setTimeout(() => setQuery(null), 150)}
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
          className="absolute inset-x-0 top-full z-30 mt-2 max-h-[320px] overflow-y-auto rounded-card border border-line bg-surface p-1.5 shadow-pop max-[599px]:bottom-full max-[599px]:top-auto max-[599px]:mb-2 max-[599px]:mt-0"
        >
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
                className={cn("flex min-h-[48px] cursor-pointer items-center gap-3 rounded-ctl px-3 py-2", i === active ? "bg-brand-soft text-brand-ink" : "text-ink")}
              >
                <PickedIcon item={row} size={22} />
                <span className="flex min-w-0 flex-1 flex-col leading-tight">
                  <span className="truncate text-sm font-medium">{row.name}</span>
                  <span className={cn("truncate text-[13px]", i === active ? "text-brand-ink" : "text-ink-2")}>{row.sub}</span>
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
});
