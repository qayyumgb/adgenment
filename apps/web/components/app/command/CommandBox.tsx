"use client";

import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import { ArrowUp, X } from "lucide-react";
import { useApiClient, type MentionCampaign } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { PlatformBadge, type PlatformKey } from "@/components/app/ui";

/**
 * The Command input: plain text, and "/" to pick a campaign. A picked
 * campaign stays in the text as "/Name" and is listed as a chip below, holding
 * its id, so Advertix never has to guess which campaign was meant. Enter
 * sends, Shift+Enter adds a line.
 */

export type CommandBoxHandle = {
  focus: () => void;
  /** Replace the text and put the caret at `caret` (default: the end). */
  fill: (text: string, caret?: number) => void;
};

type Query = { start: number; text: string };

const STATUS_WORD: Record<string, string> = { ACTIVE: "Active", PAUSED: "Paused", DRAFT: "Draft", ENDED: "Ended" };

/** The "/…" being typed at the caret, if any. */
function queryAt(value: string, caret: number, picked: MentionCampaign[]): Query | null {
  const before = value.slice(0, caret);
  const slash = before.lastIndexOf("/");
  if (slash < 0) return null;
  if (slash > 0 && !/\s/.test(before[slash - 1])) return null;
  const text = before.slice(slash + 1);
  if (text.length > 40 || /\n/.test(text) || text.split(" ").length > 4) return null;
  // Already a picked campaign ("/Winter Sale …"): not a new search.
  if (picked.some((m) => value.slice(slash + 1).startsWith(m.name) && text.length >= m.name.length)) return null;
  return { start: slash, text };
}

export const CommandBox = forwardRef<
  CommandBoxHandle,
  {
    value: string;
    onChange: (v: string) => void;
    mentions: MentionCampaign[];
    onMentionsChange: (m: MentionCampaign[]) => void;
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
  const [results, setResults] = useState<MentionCampaign[]>([]);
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
        const q = queryAt(text, at, mentions);
        setQuery(q);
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

  // Campaign search for the "/…" being typed.
  const q = query?.text ?? null;
  useEffect(() => {
    if (q === null) return;
    let live = true;
    setSearching(true);
    setSearchError(false);
    const t = setTimeout(() => {
      api
        .mentionCampaigns(q.trim(), clientId)
        .then((r) => live && (setResults(r.campaigns), setActive(0)))
        .catch(() => live && setSearchError(true))
        .finally(() => live && setSearching(false));
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, clientId, api]);

  const open = query !== null && !disabled;

  const pick = (c: MentionCampaign) => {
    const el = area.current;
    if (!el || !query) return;
    const caret = el.selectionStart ?? value.length;
    const insert = `/${c.name} `;
    const next = value.slice(0, query.start) + insert + value.slice(caret).replace(/^ /, "");
    onChange(next);
    if (!mentions.some((m) => m.id === c.id)) onMentionsChange([...mentions, c]);
    setQuery(null);
    requestAnimationFrame(() => {
      el.focus();
      const at = query.start + insert.length;
      el.setSelectionRange(at, at);
    });
  };

  const unlink = (c: MentionCampaign) => {
    onMentionsChange(mentions.filter((m) => m.id !== c.id));
    onChange(value.split(`/${c.name}`).join(c.name));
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

  const linked = mentions.filter((m) => value.includes(`/${m.name}`));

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
            if (dismissed !== null && !e.target.value.includes("/")) setDismissed(null);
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
        <ul aria-label="Picked campaigns" className="m-0 mt-2 flex list-none flex-wrap gap-1.5 p-0">
          {linked.map((m) => (
            <li key={m.id} className="flex min-h-[36px] max-w-full items-center gap-1.5 rounded-full border border-line bg-surface-2 py-1 pl-1.5 pr-1 text-sm">
              <PlatformBadge platform={m.platform as PlatformKey} size={20} />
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
          aria-label="Campaigns"
          className="absolute inset-x-0 top-full z-30 mt-2 max-h-[320px] overflow-y-auto rounded-card border border-line bg-surface p-1.5 shadow-pop max-[599px]:bottom-full max-[599px]:top-auto max-[599px]:mb-2 max-[599px]:mt-0"
        >
          {searching && !results.length ? (
            <p className="m-0 px-3 py-3 text-sm text-ink-2">Searching campaigns…</p>
          ) : searchError ? (
            <p className="m-0 px-3 py-3 text-sm text-neg">Couldn&apos;t load campaigns. Keep typing to try again.</p>
          ) : !results.length ? (
            <p className="m-0 px-3 py-3 text-sm text-ink-2">{query?.text.trim() ? `No campaign matches “${query.text.trim()}”.` : "No campaigns yet."}</p>
          ) : (
            results.map((c, i) => (
              <div
                key={c.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c)}
                onMouseMove={() => setActive(i)}
                className={cn("flex min-h-[48px] cursor-pointer items-center gap-3 rounded-ctl px-3 py-2", i === active ? "bg-brand-soft text-brand-ink" : "text-ink")}
              >
                <PlatformBadge platform={c.platform as PlatformKey} size={22} />
                <span className="flex min-w-0 flex-1 flex-col leading-tight">
                  <span className="truncate text-sm font-medium">{c.name}</span>
                  <span className={cn("truncate text-[13px]", i === active ? "text-brand-ink" : "text-ink-2")}>
                    {[c.clientName, STATUS_WORD[c.status] ?? c.status, c.budget > 0 ? `${fmtMoney(c.budget, c.currency)}${c.budgetType === "DAILY" ? " a day" : " total"}` : null].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
});
