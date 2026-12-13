/**
 * C20b check: auto captions logic without calling a provider: words grouped
 * into lines, Whisper's punctuation put back on its words, and which
 * provider "Auto" picks.
 *
 *   npx tsx scripts/captions-logic-test.ts
 */
import { groupWords, pickProvider, punctuate, type Word } from "../src/services/captions.service";
import { whisperHosts } from "../src/services/caption-options";

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `  → ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};

// Words at a steady pace, 0.3 s each.
const said = (text: string, from = 0, step = 0.3, gapAfter: Record<number, number> = {}): Word[] => {
  let t = from;
  return text.split(" ").map((w, i) => {
    const word = { text: w, start: t, end: t + step - 0.05 };
    t += step + (gapAfter[i] ?? 0);
    return word;
  });
};

// Sentences end lines.
let lines = groupWords(said("Meet our lightest shoe. Built for long runs on hot days. Order today."), 20);
check("a line per sentence", lines.length === 3 && lines[0].text === "Meet our lightest shoe." && lines[2].text === "Order today.", lines);
check("lines follow each other without a gap", lines[0].end === lines[1].start, lines);
check("the last line stays a moment after its last word", Math.abs(lines[2].end - (lines[2].start + 0.6 + 0.3)) < 0.31, lines[2]);

// A long sentence is cut (8 words / 40 characters).
lines = groupWords(said("this is a very long sentence without any punctuation that keeps going on and on for a while"), 20);
check("a long sentence is cut into lines of 8 words or 40 characters at most", lines.length >= 3 && lines.every((l) => l.text.split(" ").length <= 8 && l.text.length <= 40), lines);

// A pause starts a new line.
lines = groupWords(said("hello there friends welcome back", 0, 0.3, { 2: 1.2 }), 20);
check("a pause of over 0.7 s starts a new line", lines.length === 2 && lines[0].text === "hello there friends", lines);
check("a line before a pause doesn't run on over the silence", lines[0].end < lines[1].start, lines);

// A comma once the line has some length.
lines = groupWords(said("When you run long distances every week, your feet need real support"), 20);
check("a comma ends a line once it has some length", lines[0].text.endsWith("week,"), lines);

// Urdu: the Urdu full stop ends a line.
lines = groupWords(said("یہ ہمارا سب سے ہلکا جوتا ہے۔ آج ہی آرڈر کریں۔"), 20);
check("the Urdu full stop (۔) ends a line", lines.length === 2 && lines[0].text.endsWith("۔"), lines);

// Short words stay up long enough to read, never past the next line or the video's end.
lines = groupWords([{ text: "Hi.", start: 1, end: 1.1 }, { text: "Bye.", start: 3, end: 3.1 }], 3.4);
check("a short line stays at least 0.7 s", lines[0].end - lines[0].start >= 0.7, lines);
check("the last line ends by the video's end", lines[1].end <= 3.4, lines);

// Whisper: punctuation from the segments.
const words = said("hello everyone welcome to the sale").map((w) => ({ word: w.text, start: w.start, end: w.end }));
const out = punctuate(words, [
  { start: 0, end: 0.6, text: " Hello everyone." },
  { start: 0.6, end: 1.8, text: " Welcome to the sale!" },
]);
check("Whisper words take their segment's wording", out.map((w) => w.text).join(" ") === "Hello everyone. Welcome to the sale!", out);
const odd = punctuate(words, [{ start: 0, end: 2, text: " Hello, everyone; welcome to the big sale" }]);
check("when the wording has an extra word, the others still get their punctuation", odd.map((w) => w.text).join(" ") === "Hello, everyone; welcome to the sale", odd);
const across = punctuate(said("it weighs less than 200 grams order today").map((w) => ({ word: w.text, start: w.start, end: w.end })), [
  { start: 0, end: 1.5, text: " It weighs less than 200" },
  { start: 1.5, end: 3, text: " grams. Order today." },
]);
check("a sentence split across segments keeps its full stop", across.map((w) => w.text).join(" ") === "It weighs less than 200 grams. Order today.", across);
const unknown = punctuate([{ word: "zzz", start: 0, end: 0.2 }], [{ start: 0, end: 1, text: " Hello." }]);
check("a word missing from the wording stays as it is", unknown[0].text === "zzz", unknown);

// A sentence just over the limit is cut evenly, not into 8 words and an orphan.
lines = groupWords(said("Meet the lightest running shoe we have ever made."), 20);
check("a long sentence is cut evenly (no orphan line)", lines.length === 2 && Math.abs(lines[0].text.split(" ").length - lines[1].text.split(" ").length) <= 1, lines);

// Provider choice.
/** Run `fn` with only these keys set (Whisper as the OpenAI key; no Groq key), then put the environment back. */
const withKeys = (deepgram: boolean, whisper: boolean, fn: () => void) => {
  const names = ["DEEPGRAM_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY"] as const;
  const before = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  for (const k of names) delete process.env[k];
  if (deepgram) process.env.DEEPGRAM_API_KEY = "x";
  if (whisper) process.env.OPENAI_API_KEY = "x";
  try {
    fn();
  } finally {
    for (const k of names) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
};
const throws = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
withKeys(true, true, () => {
  check("both: English goes to Deepgram", pickProvider("auto", "en") === "deepgram");
  check("both: Urdu goes to Whisper", pickProvider("auto", "ur") === "whisper");
  check("both: Arabic goes to Whisper", pickProvider("auto", "ar") === "whisper");
  check("both: detecting the language goes to Whisper", pickProvider("auto", "auto") === "whisper");
  check("both: asking for Whisper for English gets Whisper", pickProvider("whisper", "en") === "whisper");
  check("both: asking for Deepgram for Urdu is refused", throws(() => pickProvider("deepgram", "ur")));
});
withKeys(true, false, () => {
  check("Deepgram only: English works", pickProvider("auto", "en") === "deepgram");
  check("Deepgram only: detecting the language uses Deepgram", pickProvider("auto", "auto") === "deepgram");
  check("Deepgram only: Urdu is refused with a reason", throws(() => pickProvider("auto", "ur")));
  check("Deepgram only: asking for Whisper is refused", throws(() => pickProvider("whisper", "en")));
});
withKeys(false, true, () => {
  check("Whisper only: English uses Whisper", pickProvider("auto", "en") === "whisper");
  check("Whisper only: Urdu uses Whisper", pickProvider("auto", "ur") === "whisper");
});
withKeys(false, false, () => check("no keys: refused (not set up)", throws(() => pickProvider("auto", "en"))));
{
  const before = { g: process.env.GROQ_API_KEY, d: process.env.DEEPGRAM_API_KEY, o: process.env.OPENAI_API_KEY };
  process.env.GROQ_API_KEY = "x";
  delete process.env.DEEPGRAM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  check("Groq only: Whisper is available and Urdu uses it", pickProvider("auto", "ur") === "whisper" && whisperHosts().join() === "groq");
  process.env.OPENAI_API_KEY = "x";
  check("Groq and OpenAI: Groq is tried first, then OpenAI", whisperHosts().join() === "groq,openai");
  for (const [k, v] of [["GROQ_API_KEY", before.g], ["DEEPGRAM_API_KEY", before.d], ["OPENAI_API_KEY", before.o]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

console.log(failed ? `${failed} check(s) failed` : "all checks pass");
process.exit(failed ? 1 : 0);
