import { Textbox, type Canvas, type FabricObject, type StaticCanvas } from "fabric";
import { MAX_CAPTION_CHARS, MAX_CAPTION_LINES, MAX_DURATION, captionAt, cleanAnim, cleanCaptions, type Caption, type CaptionIn } from "./motion";
import type { Palette } from "./templates";

/**
 * Captions in the editor (plan C20b).
 *
 * One text layer per design holds every caption line (`captions`, timed) and
 * the look they share. The preview and the server render show the line whose
 * time it is (motion.ts `captionAt`); while editing, the canvas shows the
 * line at the editing moment, and typing on the canvas edits that line.
 */

export type CaptionsObj = Textbox & { captions: Caption[]; captionIn?: CaptionIn; name?: string; __line?: number };

export const isCaptions = (o: FabricObject | null | undefined): o is CaptionsObj => Boolean(o) && Array.isArray((o as unknown as { captions?: unknown }).captions);
export const findCaptions = (c: Canvas): CaptionsObj | null => (c.getObjects().find(isCaptions) as CaptionsObj | undefined) ?? null;

/** What's stored: tidy and ordered, never cut short by the video's current length (a longer video shows them again). */
export const storeCaptions = (lines: unknown): Caption[] => cleanCaptions(lines, MAX_DURATION) ?? [];

const EMPTY_TEXT = "Add a caption line";

/**
 * Show the line on screen at `t` (or, between lines, the next one, so there's
 * always a line to style). Returns true when the text changed.
 */
export function showCaptionAt(o: CaptionsObj, t: number, duration: number) {
  if (o.isEditing) return false;
  const lines = cleanCaptions(o.captions, duration) ?? [];
  const at = captionAt(lines, t);
  let index = at ? at.index : lines.findIndex((x) => x.start > t);
  if (index < 0) index = lines.length - 1;
  o.__line = index;
  const text = index >= 0 ? lines[index].text : EMPTY_TEXT;
  if (o.text === text) return false;
  o.set({ text, styles: {} } as Partial<Textbox>);
  o.initDimensions();
  o.setCoords();
  return true;
}

/** After typing on the canvas: the shown line takes the new wording (emptied, the line goes). Null when nothing changed. */
export function captionsAfterEdit(o: CaptionsObj): Caption[] | null {
  const i = o.__line ?? -1;
  const lines = storeCaptions(o.captions);
  const text = (o.text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_CAPTION_CHARS);
  if (i < 0 || i >= lines.length) {
    // No lines yet: what was typed becomes the first, over the first 3 seconds.
    return text && text !== EMPTY_TEXT ? [{ start: 0, end: 3, text }] : null;
  }
  if (lines[i].text === text) return null;
  return text ? lines.map((x, k) => (k === i ? { ...x, text } : x)) : lines.filter((_, k) => k !== i);
}

/* ── Other scripts ────────────────────────────────────────────────────── */

/** The fonts used for captions in other scripts (they're in the editor's and the server's font lists). */
export const SCRIPT_FONTS = ["Noto Nastaliq Urdu", "Noto Sans Arabic", "Noto Sans Devanagari"];

/**
 * A font that has the captions' script, when it isn't Latin: Urdu (Nastaliq,
 * which needs taller lines), Arabic, Hindi (Devanagari). Null for Latin text.
 */
export function scriptFont(lines: Caption[], language: string | null): { family: string; rtl: boolean; lineHeight: number } | null {
  const text = lines.map((l) => l.text).join(" ");
  if (/[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/.test(text)) {
    // Letters only Urdu uses (ٹ ڈ ڑ ں ے ہ ھ), or Urdu asked for.
    const urdu = language === "ur" || /[ٹڈڑںےہھ]/.test(text);
    return urdu ? { family: "Noto Nastaliq Urdu", rtl: true, lineHeight: 1.75 } : { family: "Noto Sans Arabic", rtl: true, lineHeight: 1.35 };
  }
  if (/[ऀ-ॿ]/.test(text)) return { family: "Noto Sans Devanagari", rtl: false, lineHeight: 1.35 };
  return null;
}

/* ── Look ─────────────────────────────────────────────────────────────── */

export type CaptionLook = "outline" | "box" | "brand";
export const CAPTION_LOOKS: [CaptionLook, string][] = [
  ["outline", "Outline"],
  ["box", "Dark box"],
  ["brand", "Brand box"],
];

export function captionLook(look: CaptionLook, pal: Palette, fontSize: number): Partial<Textbox> {
  if (look === "outline") return { fill: "#ffffff", stroke: "#111111", strokeWidth: Math.max(2, Math.round(fontSize * 0.14)), paintFirst: "stroke", strokeLineJoin: "round", textBackgroundColor: "" };
  if (look === "box") return { fill: "#ffffff", stroke: null, strokeWidth: 0, textBackgroundColor: "rgba(17,17,17,0.8)" };
  return { fill: pal.onPrimary, stroke: null, strokeWidth: 0, textBackgroundColor: pal.primary };
}

/** Which look the layer has now (for the panel), or null when it was restyled by hand. */
export function lookOf(o: CaptionsObj, pal: Palette): CaptionLook | null {
  const bg = o.textBackgroundColor || "";
  if (!bg) return o.stroke && (o.strokeWidth ?? 0) > 0 ? "outline" : null;
  if (bg === pal.primary && o.fill === pal.onPrimary) return "brand";
  return bg.startsWith("rgba(17,17,17") ? "box" : null;
}

/** Where captions go: low on the design, above what Meta covers in Stories and Reels. */
export function makeCaptions(W: number, H: number, opts: { family: string; weight: number; pal: Palette; lines: Caption[] }): CaptionsObj {
  const fontSize = Math.round(Math.min(W, H) * (W > H ? 0.075 : 0.06));
  const tall = H / W > 1.5;
  const o = new Textbox(EMPTY_TEXT, {
    left: W / 2,
    // The bottom edge stays put, so a second line grows upwards.
    originY: "bottom",
    top: tall ? H * 0.76 : H * 0.92,
    width: W * 0.84,
    fontSize,
    fontWeight: opts.weight,
    fontFamily: opts.family,
    textAlign: "center",
    lineHeight: 1.2,
    name: "Captions",
    ...captionLook("outline", opts.pal, fontSize),
  } as Partial<Textbox>) as CaptionsObj;
  o.captions = storeCaptions(opts.lines);
  o.captionIn = "pop";
  return o;
}

/**
 * Put the captions low on the design (above what Meta covers in Stories and
 * Reels) and, when there's room in the lower part, clear of the design's own
 * text, buttons and photos. Sized for the tallest line. Returns false when no
 * clear place was found (they sit at the usual place, over something).
 */
export function placeCaptions(o: CaptionsObj, c: Canvas | StaticCanvas, W: number, H: number): boolean {
  o.set({ originX: "center", originY: "bottom", left: W / 2, width: W * 0.84, angle: 0 } as Partial<Textbox>);
  const shown = o.text;
  let height = 0;
  for (const line of storeCaptions(o.captions).slice(0, 80)) {
    o.set({ text: line.text } as Partial<Textbox>);
    o.initDimensions();
    height = Math.max(height, (o.height ?? 0) * (o.scaleY ?? 1));
  }
  o.set({ text: shown } as Partial<Textbox>);
  o.initDimensions();
  if (!height) height = (o.height ?? 0) * (o.scaleY ?? 1);
  const halfW = ((o.width ?? W * 0.84) * (o.scaleX ?? 1)) / 2;

  // What not to cover: any text (however big), and anything else that isn't the backdrop (a big photo or
  // footage, a panel), a decoration or the end card (it comes later).
  const area = W * H;
  const boxes = (c.getObjects() as (FabricObject & { name?: string; text?: unknown })[])
    .filter((x) => x !== o && x.visible !== false && !isCaptions(x) && !/^(Background|Decoration|End card)/.test(x.name ?? ""))
    .flatMap((x) => {
      x.setCoords();
      const b = x.getBoundingRect();
      const backdrop = b.width * b.height >= area * 0.3 || (b.width >= W * 0.95 && b.height >= H * 0.95);
      return typeof x.text === "string" || !backdrop ? [b] : [];
    });

  const lowest = H / W > 1.5 ? H * 0.76 : H * 0.92;
  const pad = H * 0.012;
  const x0 = W / 2 - halfW;
  const x1 = W / 2 + halfW;
  // From the lowest place upwards: the first clear one, else the one covering least (the lowest of equals).
  let best = { bottom: lowest, covered: Infinity };
  for (let bottom = lowest; bottom >= H * 0.6; bottom -= H * 0.005) {
    const top = bottom - height - pad;
    const covered = boxes.reduce((sum, b) => sum + Math.max(0, Math.min(x1, b.left + b.width) - Math.max(x0, b.left)) * Math.max(0, Math.min(bottom + pad, b.top + b.height) - Math.max(top, b.top)), 0);
    if (covered < best.covered) best = { bottom, covered };
    if (covered === 0) break;
  }
  o.set({ top: Math.round(best.bottom) });
  o.setCoords();
  return best.covered === 0;
}

/* ── From a script ────────────────────────────────────────────────────── */

/**
 * Short lines a viewer can read at a glance (at most two lines on screen):
 * sentences; a long one is cut at its commas, then into even pieces.
 */
export function splitScript(script: string, maxWords = 8, maxChars = 40): string[] {
  const fits = (s: string) => s.split(" ").length <= maxWords && s.length <= maxChars;
  /** Words into `n` pieces of about the same length. */
  const even = (s: string): string[] => {
    const words = s.split(" ");
    const n = Math.max(2, Math.ceil(words.length / maxWords), Math.ceil(s.length / maxChars));
    const out: string[] = [];
    let piece: string[] = [];
    let used = 0;
    words.forEach((w, i) => {
      piece.push(w);
      used += w.length + 1;
      const target = ((s.length + 1) * (out.length + 1)) / n;
      if (out.length < n - 1 && used >= target && i < words.length - 1) {
        out.push(piece.join(" "));
        piece = [];
      }
    });
    if (piece.length) out.push(piece.join(" "));
    return out;
  };
  const cut = (s: string): string[] => {
    if (fits(s)) return [s];
    // At commas (also the Arabic-script one), semicolons and dashes first, joining clauses again while they fit.
    const clauses = s.split(/(?<=[,;:–—،])\s+/);
    if (clauses.length > 1) {
      const out: string[] = [];
      for (const c of clauses) {
        const last = out[out.length - 1];
        if (last && fits(`${last} ${c}`)) out[out.length - 1] = `${last} ${c}`;
        else out.push(c);
      }
      return out.flatMap((c) => (fits(c) ? [c] : even(c)));
    }
    return even(s);
  };
  const pieces = script
    .replace(/\r/g, "")
    // Sentence ends, also in Hindi (।), Urdu (۔) and Arabic-script questions (؟).
    .split(/\n+|(?<=[.!?…।۔؟])\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .flatMap(cut);
  // A very short piece ("Hi!") goes with its neighbour when they fit together.
  const out: string[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && (last.length < 14 || p.length < 8) && fits(`${last} ${p}`)) out[out.length - 1] = `${last} ${p}`;
    else out.push(p);
  }
  return out.map((s) => s.slice(0, MAX_CAPTION_CHARS)).slice(0, MAX_CAPTION_LINES);
}

/** Lines timed one after another from `from` to `to` seconds: longer lines stay longer, with a beat after a sentence. */
export function timeLines(lines: string[], from: number, to: number): Caption[] {
  if (!lines.length || to - from < 0.2) return [];
  const weight = (s: string) => s.split(" ").length + (/[.!?…]$/.test(s) ? 0.6 : 0) + 0.4;
  const total = lines.reduce((sum, s) => sum + weight(s), 0);
  const out: Caption[] = [];
  let t = from;
  lines.forEach((text, i) => {
    const end = i === lines.length - 1 ? to : t + ((to - from) * weight(text)) / total;
    out.push({ start: Math.round(t * 100) / 100, end: Math.round(end * 100) / 100, text });
    t = end;
  });
  return out;
}

type Timed = FabricObject & { anim?: unknown; name?: string; clip?: boolean; clipStart?: number; clipEnd?: number };

/** The part of the video that's talked over: the footage if there is any (else the whole video), before any end card. */
export function captionRange(c: Canvas, duration: number): { from: number; to: number } {
  let from = 0;
  let to = duration;
  const startOf = (o: Timed) => {
    const a = cleanAnim(o.anim, duration);
    return a && a.in !== "none" ? a.at ?? 0 : 0;
  };
  const clips = (c.getObjects() as Timed[]).filter((o) => o.clip && o.visible !== false);
  if (clips.length) {
    from = Math.min(...clips.map(startOf));
    to = Math.min(to, Math.max(...clips.map((o) => startOf(o) + Math.max(0, (o.clipEnd ?? 0) - (o.clipStart ?? 0)))));
  }
  const card = (c.getObjects() as Timed[]).find((o) => o.name === "End card");
  if (card) to = Math.min(to, startOf(card));
  if (to - from < 1) return { from: 0, to: duration };
  return { from: Math.round(from * 10) / 10, to: Math.round(to * 10) / 10 };
}
