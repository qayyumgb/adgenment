/**
 * Library videos on Meta and on TikTok.
 *
 * A video is uploaded once, to one platform:
 * - Meta: `content.videoId` (Meta's id); `content.url` / `thumbnailUrl` is its poster.
 * - TikTok: `content.tiktok = { [advertiserId]: { videoId } }`; the poster is a
 *   frame saved in file storage (`content.posterAssetId`, signed when read).
 *
 * Using it on the other platform, or in another TikTok account, copies the
 * file there once (by link) and remembers the new id, so the next time is
 * instant. Links to the files are signed and short-lived: never logged.
 */

import type { Creative, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { decryptToken } from "../lib/crypto";
import { metaService } from "./meta.service";
import { tiktokService, type TikTokVideo } from "./tiktok.service";

type Json = Record<string, unknown>;
type LibVideo = Pick<Creative, "id" | "name" | "workspaceId" | "content">;

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

export class LibraryVideoError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

/** Meta's id for the video, when it's on Meta. */
export function metaVideoIdOf(content: unknown): string | null {
  const id = obj(content).videoId;
  return typeof id === "string" && /^\d+$/.test(id) ? id : null;
}

/** TikTok's video ids, by advertiser id. */
export function tiktokVideosOf(content: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [adv, v] of Object.entries(obj(obj(content).tiktok))) {
    const id = obj(v).videoId;
    if (/^\d{1,32}$/.test(adv) && typeof id === "string" && /^[\w-]{1,64}$/.test(id)) out[adv] = id;
  }
  return out;
}

/** The video is stored on TikTok (in at least one ad account). */
export const onTikTok = (content: unknown) => Object.keys(tiktokVideosOf(content)).length > 0;

/** A link someone pasted for the video file itself (not a poster), or null. */
export function pastedVideoLink(content: unknown): string | null {
  const c = obj(content);
  if (metaVideoIdOf(c) || onTikTok(c) || typeof c.posterAssetId === "string") return null;
  const link = typeof c.videoUrl === "string" ? c.videoUrl : typeof c.url === "string" ? c.url : "";
  return /^https:\/\/\S+$/i.test(link) ? link : null;
}

/** Save a platform's id for the video into the stored content (merged: nothing else is lost). */
export async function rememberVideo(creativeId: string, patch: { metaVideoId?: string; tiktok?: { advertiserId: string; videoId: string } }) {
  const row = await prisma.creative.findUnique({ where: { id: creativeId }, select: { content: true } });
  if (!row) return;
  const c = { ...obj(row.content) };
  if (patch.metaVideoId) c.videoId = patch.metaVideoId;
  if (patch.tiktok) c.tiktok = { ...obj(c.tiktok), [patch.tiktok.advertiserId]: { videoId: patch.tiktok.videoId } };
  await prisma.creative.update({ where: { id: creativeId }, data: { content: c as Prisma.InputJsonValue } });
}

/** A download link for the video from a TikTok account it's in (lasts a few hours), or null. */
export async function tiktokVideoLink(workspaceId: string, content: unknown, except?: string): Promise<string | null> {
  const ids = tiktokVideosOf(content);
  const advertisers = Object.keys(ids).filter((a) => a !== except);
  if (!advertisers.length) return null;
  const accounts = await prisma.adAccount.findMany({
    where: { workspaceId, platform: "TIKTOK", isActive: true, accountId: { in: advertisers } },
    orderBy: { createdAt: "desc" },
    select: { accountId: true, accessToken: true },
  });
  for (const a of accounts) {
    const v = (await tiktokService.getVideos(decryptToken(a.accessToken), a.accountId, [ids[a.accountId]]).catch(() => []))[0];
    if (v?.previewUrl) return v.previewUrl;
  }
  return null;
}

/** A download link for a video stored on Meta, from any connected Meta account, or null. */
async function metaVideoLink(workspaceId: string, videoId: string): Promise<{ link: string | null; accounts: number }> {
  const accounts = await prisma.adAccount.findMany({
    where: { workspaceId, platform: "META", isActive: true },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { accessToken: true },
  });
  for (const m of accounts) {
    const link = await metaService
      .getVideoSource(metaService.decryptToken(m.accessToken), videoId)
      .then((r) => r.source)
      .catch(() => null);
    if (link) return { link, accounts: accounts.length };
  }
  return { link: null, accounts: accounts.length };
}

/**
 * The video in this TikTok account: the one remembered when it's still
 * there, else copied in (from Meta, another TikTok account, or a pasted link)
 * and remembered. TikTok's own upload errors are thrown as they are.
 */
export async function ensureTikTokVideo(token: string, advertiserId: string, lib: LibVideo): Promise<TikTokVideo & { reused: boolean }> {
  const known = tiktokVideosOf(lib.content)[advertiserId];
  if (known) {
    const v = (await tiktokService.getVideos(token, advertiserId, [known]).catch(() => []))[0];
    if (v) return { ...v, reused: true };
  }
  let source: string | null = null;
  const metaId = metaVideoIdOf(lib.content);
  const meta = metaId ? await metaVideoLink(lib.workspaceId, metaId) : null;
  source = meta?.link ?? (await tiktokVideoLink(lib.workspaceId, lib.content, advertiserId)) ?? pastedVideoLink(lib.content);
  if (!source) {
    if (meta) {
      throw new LibraryVideoError(
        409,
        meta.accounts
          ? "Meta didn't share this video's file, so it can't go to TikTok from the library. Upload the video file here instead."
          : "This video is stored on Meta and no Meta account is connected to fetch it. Upload the video file here instead."
      );
    }
    if (onTikTok(lib.content)) throw new LibraryVideoError(409, "This video is in another TikTok account that isn't connected now, so it can't be copied here. Upload the video file here instead.");
    throw new LibraryVideoError(400, "This library video has no file Advertix can send. Upload the video file here instead.");
  }
  const v = await tiktokService.uploadVideoByUrl(token, advertiserId, source, lib.name || "Library video");
  await rememberVideo(lib.id, { tiktok: { advertiserId, videoId: v.videoId } });
  return { ...v, reused: false };
}

let metaWaitMs = 3000;
/** Tests: how long to wait between Meta status checks. */
export function setMetaVideoWaitMs(ms: number) {
  metaWaitMs = ms;
}

/** Wait until Meta has processed the video (up to ~2 minutes). */
export async function waitForMetaVideo(token: string, videoId: string): Promise<void> {
  const until = Date.now() + 2 * 60 * 1000;
  for (;;) {
    const s = await metaService.getVideoStatus(token, videoId);
    if (s.status === "ready") return;
    if (s.status === "error") throw new LibraryVideoError(502, "Meta couldn't process this video. Upload the video file to Meta instead.");
    if (Date.now() > until) throw new LibraryVideoError(504, "Meta is still processing this video. Try again in a minute.");
    await new Promise((r) => setTimeout(r, metaWaitMs));
  }
}

/**
 * Meta's id for the video: the one stored, else copied from TikTok to this
 * Meta ad account and remembered. With `wait`, also waits until Meta has
 * processed a copy it just made.
 */
export async function ensureMetaVideo(token: string, accountId: string, lib: LibVideo, opts: { wait?: boolean } = {}): Promise<{ videoId: string; copied: boolean }> {
  const have = metaVideoIdOf(lib.content);
  if (have) return { videoId: have, copied: false };
  const link = await tiktokVideoLink(lib.workspaceId, lib.content);
  if (!link) {
    throw new LibraryVideoError(
      409,
      onTikTok(lib.content)
        ? `“${lib.name}” is stored on TikTok, and TikTok didn't share its file (is that TikTok account still connected?). Upload the video file to Meta instead.`
        : `“${lib.name}” has no video file Advertix can send to Meta.`
    );
  }
  const { id } = await metaService.uploadVideoFromUrl(token, accountId, link);
  await rememberVideo(lib.id, { metaVideoId: id });
  if (opts.wait) await waitForMetaVideo(token, id);
  return { videoId: id, copied: true };
}
