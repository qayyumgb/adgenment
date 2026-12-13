/**
 * C20b check: captions are burned into the video, one line at a time.
 * Renders a 5 s vertical design with a captions layer (three lines, a gap
 * between the second and third), then reads the caption area of frames at
 * set moments: each line shows in its time, nothing shows in the gap, and a
 * two-line caption grows upwards (its bottom edge stays put).
 *
 *   npx tsx scripts/video-captions-test.ts      (KEEP=1 keeps frames and the MP4, and prints where)
 */
import { spawn } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { renderDesignVideo } from "../src/services/video/render";
import { ffmpegPath, runFfmpeg } from "../src/services/video/ffmpeg";

const W = 1080;
const H = 1920;
// The caption area (whole width, above the layer's bottom edge at 76% of the height).
const TOP = 1150;
const BOTTOM = 1500;

/** The caption area of the frame at `at` seconds, as grey pixels: how many are bright, and the rows they span. */
function brightAt(file: string, at: number): Promise<{ count: number; top: number; bottom: number }> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), ["-loglevel", "error", "-ss", at.toFixed(3), "-i", file, "-frames:v", "1", "-vf", `crop=${W}:${BOTTOM - TOP}:0:${TOP},format=gray`, "-f", "rawvideo", "-"], { stdio: ["ignore", "pipe", "pipe"] });
    const parts: Buffer[] = [];
    p.stdout.on("data", (d: Buffer) => parts.push(d));
    p.on("error", reject);
    p.on("close", () => {
      const px = Buffer.concat(parts);
      let count = 0;
      let top = Infinity;
      let bottom = -1;
      for (let i = 0; i < px.length; i++) {
        if (px[i] < 200) continue;
        count++;
        const y = Math.floor(i / W) + TOP;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
      resolve({ count, top, bottom });
    });
  });
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "advertix-captest-"));
  const data = {
    version: "7.4.0",
    background: "#1d2440",
    motion: { duration: 5 },
    objects: [
      {
        type: "Textbox",
        originX: "center",
        originY: "bottom",
        left: W / 2,
        top: H * 0.76,
        width: W * 0.84,
        fontSize: 64,
        fontWeight: 800,
        fontFamily: "Poppins",
        textAlign: "center",
        lineHeight: 1.2,
        fill: "#ffffff",
        stroke: "#111111",
        strokeWidth: 9,
        paintFirst: "stroke",
        strokeLineJoin: "round",
        text: "Shown in the editor",
        name: "Captions",
        captionIn: "pop",
        captions: [
          { start: 0.2, end: 1.5, text: "Meet our lightest shoe" },
          { start: 1.5, end: 2.8, text: "Built for long runs on hot days, all summer long" },
          { start: 3.5, end: 4.6, text: "Order today" },
        ],
      },
    ],
  };
  const out = await renderDesignVideo({ data, width: W, height: H, loadAsset: async () => null });
  console.log(`rendered in ${(out.renderMs / 1000).toFixed(1)}s, ${out.frames} frames`);

  const at = { before: 0.1, first: 1.0, second: 2.2, gap: 3.1, third: 4.2, after: 4.8 };
  const m: Record<string, { count: number; top: number; bottom: number }> = {};
  for (const [k, t] of Object.entries(at)) m[k] = await brightAt(out.file, t);
  for (const [k, v] of Object.entries(m)) console.log(`${k.padEnd(7)} ${String(at[k as keyof typeof at]).padEnd(4)}s  bright=${String(v.count).padStart(6)}  rows ${v.count ? `${v.top}–${v.bottom}` : "-"}`);

  const checks: [string, boolean][] = [
    ["nothing before the first line", m.before.count === 0],
    ["the first line shows", m.first.count > 2000],
    ["the second line shows", m.second.count > 2000],
    ["the second line is different text (more of it)", m.second.count > m.first.count * 1.3],
    ["the two-line caption grows upwards", m.second.top < m.first.top - 40],
    ["its bottom edge stays put", Math.abs(m.second.bottom - m.first.bottom) < 25],
    ["nothing in the gap", m.gap.count === 0],
    ["the third line shows", m.third.count > 500],
    ["nothing after the last line", m.after.count === 0],
  ];
  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    if (!ok) failed++;
  }

  if (process.env.KEEP) {
    for (const [k, t] of Object.entries(at)) await runFfmpeg(["-y", "-ss", String(t), "-i", out.file, "-frames:v", "1", path.join(dir, `frame-${k}.png`)]);
    await fs.copyFile(out.file, path.join(dir, "out.mp4"));
    console.log("kept in", dir);
  } else await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(out.file, { force: true });
  console.log(failed ? `${failed} check(s) failed` : `all ${checks.length} checks pass`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
