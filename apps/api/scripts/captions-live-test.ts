/**
 * C20b check against the real providers: speech audio → words → caption
 * lines, with each provider whose key is set in apps/api/.env (Deepgram,
 * Whisper on Groq, Whisper on OpenAI). Costs a fraction of a cent per run
 * (nothing on Groq's free tier).
 *
 *   npx tsx scripts/captions-live-test.ts <audio file> [language]
 *
 * The audio can be any file ffmpeg reads (a WAV from a text-to-speech voice,
 * a phone recording, an MP4); it's converted the way the editor's clips are.
 */
import "dotenv/config";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { captionProviders, whisperHosts, type WhisperHost } from "../src/services/caption-options";
import { groupWords, transcribeAudio } from "../src/services/captions.service";
import { runFfmpeg } from "../src/services/video/ffmpeg";

async function main() {
  const [file, language = "en"] = process.argv.slice(2);
  if (!file) throw new Error("Usage: npx tsx scripts/captions-live-test.ts <audio file> [language]");
  const mp3 = path.join(os.tmpdir(), `advertix-captest-${Date.now()}.mp3`);
  const { code, log } = await runFfmpeg(["-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", mp3]);
  if (code !== 0) throw new Error(log.slice(-300));
  const audio = await fs.readFile(mp3);
  await fs.rm(mp3, { force: true });
  console.log(`audio: ${(audio.length / 1024).toFixed(0)} KB, language asked: ${language}`);

  const have = captionProviders();
  const hosts = whisperHosts();
  const runs: { name: string; provider: "deepgram" | "whisper"; host?: WhisperHost; ok: boolean }[] = [
    { name: "deepgram", provider: "deepgram", ok: have.deepgram },
    { name: "whisper on groq", provider: "whisper", host: "groq", ok: hosts.includes("groq") },
    { name: "whisper on openai", provider: "whisper", host: "openai", ok: hosts.includes("openai") },
  ];
  let failed = 0;
  for (const run of runs) {
    const p = run.name;
    if (!run.ok) {
      console.log(`\n${p}: no key set, skipped`);
      continue;
    }
    const t0 = Date.now();
    try {
      const r = await transcribeAudio(run.provider, audio, language, run.host);
      const lines = groupWords(r.words, 60);
      console.log(`\n${p}: ${r.words.length} words in ${((Date.now() - t0) / 1000).toFixed(1)} s, language heard: ${r.language}`);
      for (const l of lines) console.log(`  ${l.start.toFixed(2).padStart(5)}–${l.end.toFixed(2).padEnd(5)}  ${l.text}`);
      if (!r.words.length) failed++;
    } catch (err) {
      failed++;
      console.log(`\n${p}: FAILED: ${err instanceof Error ? err.message : err}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
