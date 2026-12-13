import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { randomBytes } from "crypto";
import type { Access } from "../lib/access";
import { clampDuration, cleanAnim, type Caption } from "../lib/motion";
import { assetError, readAsset } from "./assets.service";
import { load } from "./designs.service";
import { CREDIT_COST, chargeCredits, requireCredits } from "./credits.service";
import { runFfmpeg } from "./video/ffmpeg";
import { CAPTION_LANGUAGES, DEEPGRAM_LANGS, captionProviders, whisperHosts, type CaptionProvider, type WhisperHost } from "./caption-options";

/**
 * Auto captions (plan C20b): what's said in a design's footage, as timed
 * caption lines.
 *
 * Two speech-to-text providers, each used when its key is set:
 * - **Deepgram** (`DEEPGRAM_API_KEY`): fast and cheap, best for English and
 *   the other languages its current model covers.
 * - **Whisper**: the widest language coverage (Urdu, Arabic and more) and
 *   the best at telling which language is spoken. Run on **Groq**
 *   (`GROQ_API_KEY`, free tier, whisper-large-v3) when its key is set, else
 *   on **OpenAI** (`OPENAI_API_KEY`, already used for images, whisper-1);
 *   with both keys, a busy or failing Groq falls back to OpenAI.
 * "Auto" picks Deepgram for a language it covers and Whisper otherwise.
 *
 * The sound of each clip that's heard in the ad (not muted) is cut to the
 * part used, sent as small mono audio, and the words come back with their
 * times; they're placed at the clip's moment in the video and grouped into
 * short lines. Costs 1 AI credit per started minute of sound.
 */

/** Whisper names the language it heard in English ("urdu"): back to a code. */
const WHISPER_NAMES: Record<string, string> = { english: "en", urdu: "ur", hindi: "hi", arabic: "ar", spanish: "es", french: "fr", german: "de", portuguese: "pt", italian: "it", dutch: "nl", turkish: "tr", indonesian: "id", russian: "ru", japanese: "ja", persian: "fa", punjabi: "pa", bengali: "bn" };

/** Which provider to use: the one asked for, or "auto" by language. Throws when none can do it. */
export function pickProvider(asked: string, language: string): CaptionProvider {
  const have = captionProviders();
  if (!have.deepgram && !have.whisper) throw assetError(503, "Auto captions aren't set up on this server: add DEEPGRAM_API_KEY (Deepgram) or OPENAI_API_KEY (Whisper) to the API's environment.");
  if (asked === "deepgram" || asked === "whisper") {
    if (!have[asked]) throw assetError(400, `${asked === "deepgram" ? "Deepgram" : "Whisper"} isn't set up on this server. Choose Auto.`);
    if (asked === "deepgram" && language !== "auto" && !DEEPGRAM_LANGS.has(language)) throw assetError(400, "Deepgram doesn't caption that language. Choose Whisper or Auto.");
    return asked;
  }
  // Auto: Deepgram for a language it covers; Whisper for the rest and for telling the language.
  if (language !== "auto" && DEEPGRAM_LANGS.has(language) && have.deepgram) return "deepgram";
  if (have.whisper) return "whisper";
  if (language === "auto" || DEEPGRAM_LANGS.has(language)) return "deepgram";
  throw assetError(400, "That language needs Whisper (OPENAI_API_KEY), which isn't set up on this server.");
}

/** A word with its time in the audio sent (seconds), as it should be shown (with its punctuation). */
export type Word = { text: string; start: number; end: number };

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? v : dflt);

async function failure(provider: string, res: Response): Promise<never> {
  const body = await res.text().catch(() => "");
  console.error(`[captions] ${provider} ${res.status}: ${body.slice(0, 300)}`);
  if (res.status === 401 || res.status === 403) throw assetError(502, `${provider} refused the API key. Check it in the API's environment.`);
  if (res.status === 429) throw assetError(503, `${provider} is busy right now. Try again in a minute.`);
  if (res.status === 402) throw assetError(502, `${provider} says the account is out of credit.`);
  throw assetError(502, `${provider} couldn't caption this video (${res.status}). Try again, or the other provider.`);
}

async function deepgram(audio: Buffer, language: string): Promise<{ words: Word[]; language: string | null }> {
  const q = new URLSearchParams({ model: process.env.DEEPGRAM_MODEL || "nova-3", smart_format: "true", punctuate: "true" });
  if (language === "auto") q.set("detect_language", "true");
  else q.set("language", language);
  const res = await fetch(`https://api.deepgram.com/v1/listen?${q}`, {
    method: "POST",
    headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, "Content-Type": "audio/mpeg" },
    body: audio,
    signal: AbortSignal.timeout(120_000),
  }).catch(() => null);
  if (!res) throw assetError(504, "Deepgram didn't answer in time. Try again.");
  if (!res.ok) return failure("Deepgram", res);
  const json = (await res.json()) as Json;
  const channel = (isObj(json.results) && Array.isArray(json.results.channels) ? json.results.channels[0] : null) as Json | null;
  const alt = (channel && Array.isArray(channel.alternatives) ? channel.alternatives[0] : null) as Json | null;
  const words = (alt && Array.isArray(alt.words) ? alt.words : []) as Json[];
  return {
    words: words.map((w) => ({ text: String(w.punctuated_word ?? w.word ?? "").trim(), start: num(w.start, 0), end: num(w.end, num(w.start, 0)) })).filter((w) => w.text),
    language: typeof channel?.detected_language === "string" ? channel.detected_language : language === "auto" ? null : language,
  };
}

/** The same request on either host (Groq's API is OpenAI's). */
const WHISPER_AT: Record<WhisperHost, { url: string; key: () => string | undefined; model: () => string; label: string }> = {
  groq: { url: "https://api.groq.com/openai/v1/audio/transcriptions", key: () => process.env.GROQ_API_KEY, model: () => process.env.GROQ_WHISPER_MODEL || "whisper-large-v3", label: "Whisper on Groq" },
  // Word times come only from whisper-1 at OpenAI (its newer transcribe models don't give them).
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", key: () => process.env.OPENAI_API_KEY, model: () => process.env.WHISPER_MODEL || "whisper-1", label: "Whisper on OpenAI" },
};

/** Whisper on the first host that answers (Groq, then OpenAI when both are set). `only` picks one (the live test). */
async function whisper(audio: Buffer, language: string, only?: WhisperHost): Promise<{ words: Word[]; language: string | null; via: WhisperHost }> {
  const hosts = only ? [only] : whisperHosts();
  if (!hosts.length) throw assetError(503, "Whisper isn't set up on this server (GROQ_API_KEY or OPENAI_API_KEY).");
  for (const [i, host] of hosts.entries()) {
    try {
      return { ...(await whisperAt(host, audio, language)), via: host };
    } catch (err) {
      if (i === hosts.length - 1) throw err;
      console.warn(`[captions] ${WHISPER_AT[host].label} failed, trying ${WHISPER_AT[hosts[i + 1]].label}:`, err instanceof Error ? err.message : err);
    }
  }
  throw assetError(502, "Whisper couldn't caption this video.");
}

async function whisperAt(host: WhisperHost, audio: Buffer, language: string): Promise<{ words: Word[]; language: string | null }> {
  const at = WHISPER_AT[host];
  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/mpeg" }), "audio.mp3");
  form.append("model", at.model());
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "word");
  form.append("timestamp_granularities[]", "segment");
  if (language !== "auto") form.append("language", language);
  const res = await fetch(at.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${at.key()}` },
    body: form,
    signal: AbortSignal.timeout(180_000),
  }).catch(() => null);
  if (!res) throw assetError(504, `${at.label} didn't answer in time. Try again.`);
  if (!res.ok) return failure(at.label, res);
  const json = (await res.json()) as Json;
  const words = (Array.isArray(json.words) ? json.words : []) as Json[];
  const segments = (Array.isArray(json.segments) ? json.segments : []) as Json[];
  const heard = typeof json.language === "string" ? json.language.toLowerCase() : "";
  return { words: punctuate(words, segments), language: WHISPER_NAMES[heard] ?? (heard.length === 2 ? heard : language === "auto" ? null : language) };
}

/** One piece of audio (MP3) to words, with the provider given (and, for the live test, one Whisper host). */
export async function transcribeAudio(provider: CaptionProvider, audio: Buffer, language: string, host?: WhisperHost): Promise<{ words: Word[]; language: string | null; via: WhisperHost | null }> {
  if (provider === "deepgram") return { ...(await deepgram(audio, language)), via: null };
  return whisper(audio, language, host);
}

/**
 * Whisper's words come without punctuation; its segments have it. The
 * segments' wording is matched to the words in order (ignoring case and
 * punctuation, looking a few words ahead), so each word takes its written
 * form ("grams." for "grams"); a word that can't be matched stays as it is.
 */
export function punctuate(words: Json[], segments: Json[]): Word[] {
  const raw: Word[] = words.map((w) => ({ text: String(w.word ?? "").trim(), start: num(w.start, 0), end: num(w.end, num(w.start, 0)) })).filter((w) => w.text);
  const tokens = segments.flatMap((sg) => String(sg.text ?? "").trim().split(/\s+/).filter(Boolean));
  if (!tokens.length) return raw;
  const bare = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  let j = 0;
  return raw.map((w) => {
    const want = bare(w.text);
    for (let k = j; k < Math.min(tokens.length, j + 4); k++) {
      if (bare(tokens[k]) === want) {
        j = k + 1;
        return { ...w, text: tokens[k] };
      }
    }
    return w;
  });
}

const SENTENCE_END = /[.!?…।۔؟]["”’)]?$/;
const PAUSE_MARK = /[,;:،]["”’)]?$/;

const MAX_WORDS = 8;
const MAX_CHARS = 40;
const said = (ws: Word[]) => ws.map((w) => w.text).join(" ");
const fits = (ws: Word[]) => ws.length <= MAX_WORDS && said(ws).length <= MAX_CHARS;

/** Words into `n` pieces of about the same length (by characters). */
function evenly(ws: Word[]): Word[][] {
  const total = said(ws).length;
  const n = Math.max(2, Math.ceil(ws.length / MAX_WORDS), Math.ceil(total / MAX_CHARS));
  const out: Word[][] = [];
  let piece: Word[] = [];
  let used = 0;
  ws.forEach((w, i) => {
    piece.push(w);
    used += w.text.length + 1;
    if (out.length < n - 1 && used >= ((total + 1) * (out.length + 1)) / n && i < ws.length - 1) {
      out.push(piece);
      piece = [];
    }
  });
  if (piece.length) out.push(piece);
  return out;
}

/** A phrase that's too long for one caption: at its commas first (joining clauses again while they fit), then evenly. */
function cutPhrase(ws: Word[]): Word[][] {
  if (fits(ws)) return [ws];
  const clauses: Word[][] = [];
  let cur: Word[] = [];
  for (const w of ws) {
    cur.push(w);
    if (PAUSE_MARK.test(w.text)) {
      clauses.push(cur);
      cur = [];
    }
  }
  if (cur.length) clauses.push(cur);
  const joined: Word[][] = [];
  for (const c of clauses) {
    const last = joined[joined.length - 1];
    if (last && fits([...last, ...c])) joined[joined.length - 1] = [...last, ...c];
    else joined.push(c);
  }
  return joined.flatMap((c) => (fits(c) ? [c] : evenly(c)));
}

/**
 * Words into caption lines a viewer can read at a glance (at most 8 words /
 * 40 characters, about two lines on screen): a phrase per sentence or
 * between pauses; a long one cut at its commas, then evenly; a very short
 * piece joins its neighbour. Each line stays up until the next starts (or a
 * moment after its last word), at least 0.7 s.
 */
export function groupWords(words: Word[], duration: number): Caption[] {
  // Phrases: a new one after a sentence ends, or at a pause.
  const phrases: Word[][] = [];
  let cur: Word[] = [];
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && (w.start - prev.end > 0.7 || SENTENCE_END.test(prev.text))) {
      phrases.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) phrases.push(cur);

  const lines: { words: Word[] }[] = [];
  for (const ph of phrases) {
    const pieces: Word[][] = [];
    for (const p of cutPhrase(ph)) {
      const last = pieces[pieces.length - 1];
      // A very short piece ("Hi!") goes with its neighbour when they fit together.
      if (last && (said(last).length < 14 || said(p).length < 8) && fits([...last, ...p])) pieces[pieces.length - 1] = [...last, ...p];
      else pieces.push(p);
    }
    for (const p of pieces) lines.push({ words: p });
  }

  const out: Caption[] = [];
  lines.forEach((l, i) => {
    const start = l.words[0].start;
    const next = lines[i + 1]?.words[0].start ?? duration;
    const last = l.words[l.words.length - 1].end;
    // Up until the next line when it follows closely (no flicker), else a moment after the last word.
    let end = next - last < 0.6 ? next : last + 0.3;
    end = Math.min(next, duration, Math.max(end, start + 0.7));
    if (end - start >= 0.05 && start < duration) out.push({ start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, text: said(l.words).slice(0, 120) });
  });
  return out;
}

type ClipPart = { assetId: string; at: number; start: number; length: number };

/** The parts of the design's footage that are heard in the ad, in video time. */
function heardClips(data: Json): { parts: ClipPart[]; duration: number } {
  const motion = isObj(data.motion) ? data.motion : {};
  const duration = clampDuration(motion.duration);
  const parts: ClipPart[] = [];
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const o of list) {
      if (!isObj(o)) continue;
      if (Array.isArray(o.objects)) walk(o.objects);
      if (o.clip !== true || typeof o.assetId !== "string" || o.visible === false || o.muted === true || num(o.volume, 1) <= 0) continue;
      const a = cleanAnim(o.anim, duration);
      const at = a && a.in !== "none" ? a.at ?? 0 : 0;
      const start = Math.max(0, num(o.clipStart, 0));
      const length = Math.min(Math.max(0, num(o.clipEnd, 0) - start), duration - at);
      if (length >= 0.3) parts.push({ assetId: o.assetId, at, start, length });
    }
  };
  walk(data.objects);
  return { parts, duration };
}

export async function transcribeDesign(access: Access, userId: string, designId: string, body: Json) {
  const d = await load(access, designId);
  const language = typeof body.language === "string" && CAPTION_LANGUAGES.some((l) => l.code === body.language) ? body.language : "auto";
  const provider = pickProvider(typeof body.provider === "string" ? body.provider : "auto", language);
  const { parts, duration } = heardClips(isObj(d.data) ? d.data : {});
  if (!parts.length) throw assetError(400, "There's no sound to caption. Add a video clip with sound (a muted clip isn't heard in the ad), or write the captions from a script.");
  const seconds = parts.reduce((s, p) => s + p.length, 0);
  const credits = Math.max(1, Math.ceil(seconds / 60)) * CREDIT_COST.captions;
  await requireCredits(access.workspaceId, credits);

  const stamp = randomBytes(8).toString("hex");
  const temp: string[] = [];
  const words: Word[] = [];
  let heard: string | null = null;
  let via: WhisperHost | null = null;
  try {
    for (const [k, p] of parts.entries()) {
      const file = await readAsset(p.assetId);
      if (!file || file.asset.workspaceId !== access.workspaceId) continue;
      const src = path.join(os.tmpdir(), `advertix-cap-${stamp}-${k}-in`);
      const mp3 = path.join(os.tmpdir(), `advertix-cap-${stamp}-${k}.mp3`);
      temp.push(src, mp3);
      await fs.writeFile(src, file.body);
      // Just the part that's used, as small mono speech audio (a 3-minute clip is about 1 MB).
      const { code, log } = await runFfmpeg(["-y", "-ss", p.start.toFixed(3), "-t", p.length.toFixed(3), "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", mp3], 120_000);
      if (code !== 0) {
        console.error("[captions] audio:", log.slice(-400));
        throw assetError(500, "Couldn't read the sound of a clip.");
      }
      const audio = await fs.readFile(mp3);
      const r = await transcribeAudio(provider, audio, language);
      heard = heard ?? r.language;
      via = via ?? r.via;
      for (const w of r.words) if (w.start < p.length) words.push({ text: w.text, start: p.at + w.start, end: p.at + Math.min(w.end, p.length) });
    }
  } finally {
    for (const f of temp) await fs.rm(f, { force: true }).catch(() => undefined);
  }
  words.sort((a, b) => a.start - b.start);
  const lines = groupWords(words, duration);
  // Charged once the provider has answered, even when nobody spoke (the sound was still listened to).
  await chargeCredits(access.workspaceId, userId, "captions", credits).catch((e) => console.error("[credits]", e));
  return { lines, provider, via, language: heard ?? (language === "auto" ? null : language), seconds: Math.round(seconds), credits };
}
