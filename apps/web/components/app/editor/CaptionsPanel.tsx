"use client";

import { useEffect, useState } from "react";
import { Plus, X } from "lucide-react";
import { cn } from "@/lib/cn";
import type { CaptionProvider, Captioning } from "@/lib/api";
import { Button, Dialog, Segmented } from "@/components/app/ui";
import { CAPTION_IN_LABELS, MAX_CAPTION_CHARS, captionAt, cleanCaptions, type Caption, type CaptionIn } from "./motion";
import { CAPTION_LOOKS, splitScript, timeLines, type CaptionLook } from "./captions";

/**
 * Captions (plan C20b): the selected captions layer's lines, look and
 * arrival, and the dialog that makes them from the footage's sound or a script.
 */

const field = "h-7 rounded-ctl border border-line-2 bg-surface px-1.5 text-xs text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:opacity-60";
const r1 = (n: number) => Math.round(n * 10) / 10;

function Time({ value, min, max, label, disabled, onChange }: { value: number; min: number; max: number; label: string; disabled?: boolean; onChange: (v: number) => void }) {
  return (
    <input
      type="number"
      aria-label={label}
      min={min}
      max={max}
      step={0.1}
      value={r1(value)}
      disabled={disabled}
      onChange={(e) => {
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
      }}
      className={cn(field, "w-[52px] tabular-nums")}
    />
  );
}

export function CaptionFields({
  lines,
  how,
  look,
  duration,
  editAt,
  canEdit,
  onLines,
  onLook,
  onHow,
  onPick,
  onScript,
}: {
  /** As stored (may run past the video's current end). */
  lines: Caption[];
  how: CaptionIn;
  look: CaptionLook | null;
  duration: number;
  editAt: number | null;
  canEdit: boolean;
  /** `final` false while typing: one undo step when the field is left. */
  onLines: (lines: Caption[], final: boolean) => void;
  onLook: (look: CaptionLook) => void;
  onHow: (how: CaptionIn) => void;
  /** Show this line on the canvas (edit at a moment it's on screen). */
  onPick: (start: number, end: number) => void;
  onScript: () => void;
}) {
  const shown = cleanCaptions(lines, duration) ?? [];
  const current = editAt != null ? captionAt(shown, editAt + 0.001) : null;
  const past = lines.filter((x) => x.start >= duration).length;
  const set = (i: number, patch: Partial<Caption>, final = true) => onLines(lines.map((x, k) => (k === i ? { ...x, ...patch } : x)), final);
  const addLine = () => {
    const last = lines.reduce((m, x) => Math.max(m, x.end), 0);
    const start = r1(Math.min(last, Math.max(0, duration - 1)));
    const end = r1(Math.min(duration, start + 2));
    onLines([...lines, { start, end, text: "New caption" }], true);
    onPick(start, end);
  };

  return (
    <div data-video-ui className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 text-xs font-medium text-ink-2">
        Look
        <div className="grid grid-cols-3 gap-1">
          {CAPTION_LOOKS.map(([k, label]) => (
            <button
              key={k}
              type="button"
              disabled={!canEdit}
              onClick={() => onLook(k)}
              aria-pressed={look === k}
              className={cn("h-7 rounded-ctl border text-[11px] font-medium disabled:opacity-60", look === k ? "border-brand bg-brand-soft text-brand-ink" : "border-line-2 bg-surface text-ink-2 hover:border-brand/50")}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <label className="flex items-center justify-between gap-2 text-xs text-ink-2">
        Each line
        <select value={how} disabled={!canEdit} onChange={(e) => onHow(e.target.value as CaptionIn)} className={cn(field, "w-[96px]")}>
          {(Object.entries(CAPTION_IN_LABELS) as [CaptionIn, string][]).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </label>

      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-ink-2">
          Lines · {lines.length}
          {past > 0 && <span className="font-normal text-ink-3"> ({past} after the end)</span>}
        </span>
        {lines.length === 0 && <p className="m-0 text-xs text-ink-3">No lines yet. Add one, or write the script and they&apos;re timed for you.</p>}
        <ol className="m-0 flex max-h-[340px] list-none flex-col gap-1 overflow-y-auto p-0 [scrollbar-width:thin]">
          {lines.map((x, i) => {
            const on = current != null && shown[current.index]?.start === x.start;
            return (
              <li key={i} className={cn("flex flex-col gap-1 rounded-md border p-1.5", on ? "border-brand/60 bg-brand-soft" : "border-line", x.start >= duration && "opacity-60")}>
                <div className="flex items-center gap-1">
                  <Time label={`Line ${i + 1} starts at (seconds)`} value={x.start} min={0} max={Math.max(0, x.end - 0.1)} disabled={!canEdit} onChange={(v) => (set(i, { start: v }), onPick(v, x.end))} />
                  <span className="text-[11px] text-ink-3">to</span>
                  <Time label={`Line ${i + 1} ends at (seconds)`} value={x.end} min={x.start + 0.1} max={60} disabled={!canEdit} onChange={(v) => set(i, { end: v })} />
                  <span className="flex-1" />
                  {canEdit && (
                    <button type="button" onClick={() => onLines(lines.filter((_, k) => k !== i), true)} className="grid h-6 w-6 place-items-center rounded text-ink-3 hover:bg-surface-2 hover:text-neg" aria-label={`Remove line ${i + 1}`} title="Remove this line">
                      <X size={13} />
                    </button>
                  )}
                </div>
                <textarea
                  value={x.text}
                  rows={2}
                  dir="auto"
                  maxLength={MAX_CAPTION_CHARS}
                  disabled={!canEdit}
                  aria-label={`Line ${i + 1} text`}
                  title="Click to show this line on the canvas"
                  onFocus={() => onPick(x.start, x.end)}
                  // One line of text: Enter leaves the field.
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), e.currentTarget.blur())}
                  onChange={(e) => set(i, { text: e.target.value.replace(/\n/g, " ") }, false)}
                  onBlur={() => onLines(lines, true)}
                  className={cn(field, "h-auto w-full resize-none py-1 text-[13px] leading-[17px]")}
                />
              </li>
            );
          })}
        </ol>
        {canEdit && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1">
            <button type="button" onClick={addLine} className="flex items-center gap-1 text-xs font-medium text-brand-ink underline-offset-2 hover:underline">
              <Plus size={13} /> Add a line
            </button>
            <button type="button" onClick={onScript} className="text-xs font-medium text-brand-ink underline-offset-2 hover:underline">
              {lines.length ? "Make them again…" : "From the sound or a script…"}
            </button>
          </div>
        )}
      </div>
      <p className="m-0 text-[11px] leading-4 text-ink-3">Double-click the caption on the canvas to type in the line shown. Font, size and colour work as on any text.</p>
    </div>
  );
}

/** "Auto" picks Deepgram for these and Whisper for the rest. KEEP IN SYNC with the API's caption-options.ts. */
const DEEPGRAM_LANGS = new Set(["en", "es", "fr", "de", "hi", "pt", "it", "nl", "ru", "ja"]);
const providerLabel = (k: CaptionProvider, captioning: Captioning | null) => (k === "deepgram" ? "Deepgram" : `Whisper (${captioning?.whisperHost === "groq" ? "Groq" : "OpenAI"})`);
const REMEMBER = "advertix.captions";

/** Which provider "Auto" uses for a language, given what the server has. */
export function autoProvider(language: string, have: Record<CaptionProvider, boolean>): CaptionProvider | null {
  if (language !== "auto" && DEEPGRAM_LANGS.has(language) && have.deepgram) return "deepgram";
  if (have.whisper) return "whisper";
  if (have.deepgram && (language === "auto" || DEEPGRAM_LANGS.has(language))) return "deepgram";
  return null;
}

/**
 * Add or replace captions: from the footage's sound (speech-to-text, Deepgram
 * or Whisper) or from a script (cut into short lines, timed across the chosen
 * part of the video).
 */
export function CaptionsDialog({
  open,
  onClose,
  duration,
  range,
  replacing,
  onApply,
  captioning,
  heardSeconds,
  onTranscribe,
}: {
  open: boolean;
  onClose: () => void;
  duration: number;
  range: { from: number; to: number };
  replacing: boolean;
  onApply: (lines: Caption[]) => void;
  captioning: Captioning | null;
  /** Seconds of footage heard in the ad (clips with their sound on). */
  heardSeconds: number;
  /** Turn the footage's sound into captions; rejects with a message to show. */
  onTranscribe: (language: string, provider: "auto" | CaptionProvider) => Promise<void>;
}) {
  const have = captioning?.providers ?? { deepgram: false, whisper: false };
  const anyProvider = have.deepgram || have.whisper;
  const [mode, setMode] = useState<"sound" | "script">("script");
  const [script, setScript] = useState("");
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);
  const [language, setLanguage] = useState("en");
  const [provider, setProvider] = useState<"auto" | CaptionProvider>("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setFrom(range.from);
    setTo(range.to);
    setError(null);
    setMode(heardSeconds > 0 && anyProvider ? "sound" : "script");
    // The last language and provider used, on this browser.
    try {
      const saved = JSON.parse(localStorage.getItem(REMEMBER) ?? "{}") as { language?: string; provider?: string };
      if (saved.language && (captioning?.languages ?? []).some((l) => l.code === saved.language)) setLanguage(saved.language);
      if (saved.provider === "auto" || (saved.provider && have[saved.provider as CaptionProvider])) setProvider(saved.provider as "auto" | CaptionProvider);
    } catch {
      /* nothing remembered */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when it opens
  }, [open, range.from, range.to]);

  const pieces = splitScript(script);
  const span = Math.max(0, to - from);
  const each = pieces.length ? span / pieces.length : 0;
  const chosen = provider === "auto" ? autoProvider(language, have) : have[provider] ? provider : null;
  const unsupported = chosen === "deepgram" && language !== "auto" && !DEEPGRAM_LANGS.has(language);
  const minutes = Math.max(1, Math.ceil(heardSeconds / 60));
  const canListen = mode === "sound" && heardSeconds > 0 && Boolean(chosen) && !unsupported && !busy;

  const listen = async () => {
    setBusy(true);
    setError(null);
    try {
      localStorage.setItem(REMEMBER, JSON.stringify({ language, provider }));
    } catch {
      /* private window: not remembered */
    }
    try {
      await onTranscribe(language, provider);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't make the captions. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title={replacing ? "Replace the captions" : "Add captions"}
      sub={mode === "sound" ? "What's said in your footage, written out and timed. Check the wording afterwards: names and brand words can come out wrong." : "Type or paste what's said. It's cut into short lines and timed by their length; adjust any line afterwards."}
      width={520}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          {mode === "script" && !replacing && (
            <Button variant="secondary" onClick={() => onApply([])} title="An empty captions layer: add lines one by one">
              Start empty
            </Button>
          )}
          {mode === "sound" ? (
            <Button variant="primary" onClick={() => void listen()} loading={busy} disabled={!canListen}>
              {busy ? "Listening…" : replacing ? "Replace captions" : "Make captions"}
            </Button>
          ) : (
            <Button variant="primary" onClick={() => onApply(timeLines(pieces, from, to))} disabled={!pieces.length || span < 0.5}>
              {replacing ? "Replace captions" : "Add captions"}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <Segmented<"sound" | "script">
          label="Captions from"
          value={mode}
          onChange={(v) => !busy && setMode(v)}
          options={[
            { value: "sound", label: "The video's sound" },
            { value: "script", label: "A script" },
          ]}
        />
        {mode === "sound" ? (
          !anyProvider ? (
            <p className="m-0 text-ink-2">Auto captions aren&apos;t set up on this server yet (it needs a Deepgram or OpenAI key). Write the script instead.</p>
          ) : heardSeconds <= 0 ? (
            <p className="m-0 text-ink-2">There&apos;s no sound to caption: add a video clip with its sound on (a muted clip isn&apos;t heard in the ad), or write the script.</p>
          ) : (
            <>
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] font-medium">Language spoken</span>
                <select value={language} onChange={(e) => setLanguage(e.target.value)} disabled={busy} className="h-10 rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none focus:border-brand">
                  {(captioning?.languages ?? []).map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] font-medium">Speech-to-text</span>
                <select value={provider} onChange={(e) => setProvider(e.target.value as "auto" | CaptionProvider)} disabled={busy} className="h-10 rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none focus:border-brand">
                  <option value="auto">Auto{autoProvider(language, have) ? `: ${providerLabel(autoProvider(language, have)!, captioning)}` : ""}</option>
                  {(["deepgram", "whisper"] as CaptionProvider[])
                    .filter((k) => have[k])
                    .map((k) => (
                      <option key={k} value={k}>
                        {providerLabel(k, captioning)}
                      </option>
                    ))}
                </select>
                <span className="text-xs text-ink-3">Auto uses Deepgram for English and the languages it covers (fast), and Whisper for Urdu, Arabic and the rest.</span>
              </label>
              {unsupported ? (
                <p className="m-0 text-xs text-warn">Deepgram doesn&apos;t caption that language. Choose Whisper or Auto.</p>
              ) : !chosen ? (
                <p className="m-0 text-xs text-warn">That language needs Whisper, which isn&apos;t set up on this server.</p>
              ) : (
                <p className="m-0 text-xs text-ink-3">
                  {Math.round(heardSeconds)} seconds of sound · uses {minutes} AI credit{minutes === 1 ? "" : "s"} (1 per minute).{busy ? " This can take up to a minute." : ""}
                </p>
              )}
            </>
          )
        ) : (
          <>
            <textarea
              value={script}
              onChange={(e) => setScript(e.target.value)}
              rows={7}
              maxLength={6000}
              autoFocus
              dir="auto"
              aria-label="What's said in the video"
              placeholder={"e.g. Meet the lightest running shoe we've ever made. Built for long runs and hot days. Order today, free delivery this week."}
              className="rounded-ctl border border-line-2 bg-surface px-3 py-2 text-sm text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft"
            />
            <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
              Spread over
              <Time label="From (seconds)" value={from} min={0} max={Math.max(0, to - 0.5)} onChange={setFrom} />
              <span>to</span>
              <Time label="To (seconds)" value={to} min={Math.min(duration, from + 0.5)} max={duration} onChange={setTo} />
              <span>seconds</span>
            </div>
            <p className={cn("m-0 text-xs", pieces.length && each < 0.8 ? "text-warn" : "text-ink-3")}>
              {pieces.length
                ? `${pieces.length} line${pieces.length === 1 ? "" : "s"}, about ${each.toFixed(1)} s each.${each < 0.8 ? " That's quick to read: shorten the script or spread it over more time." : ""}`
                : "Lines of a few words read best on a phone."}
            </p>
          </>
        )}
        {error && (
          <p role="alert" className="m-0 rounded-ctl bg-neg/10 px-3 py-2 text-xs text-neg">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
