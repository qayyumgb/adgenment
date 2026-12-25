"use client";

import { useState, type ReactNode } from "react";
import { Check, Film, KeyRound, RefreshCw } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type TikTokPost } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Button, Card, PlatformBadge, Segmented } from "@/components/app/ui";
import { CountryPicker } from "@/components/app/targeting/pickers";
import { TIKTOK_AGES, TIKTOK_CTAS, isWebUrl, type Draft, type TikTokDraft } from "./model";

/**
 * TikTok's Audience and Ads cards in the wizard (phase 3). The ad is a Spark
 * Ad: an existing TikTok post its owner allowed for ads, picked from the
 * account's list or added with the code made in the TikTok app.
 */

const input =
  "h-10 w-full rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:opacity-60";

type PatchTikTok = (u: Partial<TikTokDraft>) => void;

function Heading({ title, sub }: { title: string; sub: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <PlatformBadge platform="TIKTOK" size={34} />
      <div className="min-w-0">
        <h2 className="m-0 text-lg font-semibold">{title}</h2>
        <p className="mt-1 text-[13px] text-ink-2">{sub}</p>
      </div>
    </div>
  );
}

/* ── Audience ───────────────────────────────────────────────────────────── */

export function TikTokAudienceCard({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const t = draft.tiktok;
  const metaCountries = draft.platforms.includes("META") ? draft.meta.countries : [];
  const sameAsMeta = metaCountries.length > 0 && metaCountries.length === t.countries.length && metaCountries.every((c) => t.countries.includes(c));
  const toggleAge = (id: string) => patch({ ages: t.ages.includes(id) ? t.ages.filter((a) => a !== id) : [...t.ages, id] });
  return (
    <Card className="flex flex-col gap-5 p-6">
      <Heading title="Who sees it on TikTok" sub="TikTok finds the people most likely to act within these. Broad works well on TikTok." />
      <div className="flex flex-col gap-2">
        <CountryPicker values={t.countries} onChange={(countries) => patch({ countries })} />
        {metaCountries.length > 0 && !sameAsMeta && (
          <Button variant="secondary" size="sm" className="self-start" onClick={() => patch({ countries: [...metaCountries] })}>
            Use the Meta countries
          </Button>
        )}
        {!t.countries.length && <span className="text-xs font-medium text-warn">Pick at least one country.</span>}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-bold uppercase tracking-wider text-ink-2">Ages</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Ages">
          {TIKTOK_AGES.map((a) => {
            const on = t.ages.includes(a.id);
            return (
              <button
                key={a.id}
                type="button"
                aria-pressed={on}
                onClick={() => toggleAge(a.id)}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-semibold transition",
                  on ? "border-brand bg-brand text-white" : "border-line-2 bg-surface text-ink-2 hover:border-brand hover:text-brand"
                )}
              >
                {a.label}
              </button>
            );
          })}
        </div>
        <span className="text-xs text-ink-2">{t.ages.length ? "Only these ages." : "None picked: everyone 18 and over."}</span>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-bold uppercase tracking-wider text-ink-2">Gender</span>
        <Segmented
          label="Gender"
          value={t.gender}
          onChange={(gender) => patch({ gender })}
          options={[
            { value: "ALL", label: "All" },
            { value: "FEMALE", label: "Women" },
            { value: "MALE", label: "Men" },
          ]}
        />
      </div>
    </Card>
  );
}

/* ── Ad (Spark Ads post) ────────────────────────────────────────────────── */

function Poster({ url, className }: { url: string | null; className?: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className={cn("flex items-center justify-center overflow-hidden bg-surface-3 text-ink-3", className)}>
      {url && !broken ? (
        // TikTok's cover links expire after about an hour, so they aren't proxied through next/image.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" className="h-full w-full object-cover" onError={() => setBroken(true)} />
      ) : (
        <Film size={20} aria-hidden="true" />
      )}
    </span>
  );
}

const why = (p: TikTokPost) => (p.itemType === "CAROUSEL" ? "Photo posts can't run from Advertix yet" : !p.identityId ? "TikTok didn't say which account it's from" : "Its ad permission has ended");

export function TikTokAdCard({ draft, patch }: { draft: Draft; patch: PatchTikTok }) {
  const api = useApiClient();
  const t = draft.tiktok;
  const adAccountId = draft.accountIds.TIKTOK ?? "";
  const postsQ = useApi((c) => (adAccountId ? c.getTikTokPosts(adAccountId) : Promise.resolve({ posts: [] })), [adAccountId], { key: "tiktok-posts" });
  const [code, setCode] = useState("");
  const [checking, setChecking] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const posts = postsQ.data?.posts ?? [];
  // The picked post stays visible even when the list hasn't loaded it (added by code just now, or a restored draft).
  const shown = t.post && !posts.some((p) => p.itemId === t.post!.itemId) ? [t.post, ...posts] : posts;
  const traffic = draft.goal === "traffic";
  const urlError = t.landingUrl.trim() && !isWebUrl(t.landingUrl) ? "Use a full address starting with https://, for example https://yoursite.com/offer" : null;

  const addByCode = async () => {
    const c = code.trim();
    if (!c || !adAccountId) return;
    setChecking(true);
    setCodeError(null);
    try {
      const res = await api.checkTikTokPost(adAccountId, c);
      if (!res.post) {
        setCodeError(res.error ?? "TikTok is still adding this post. Try again in a minute.");
        return;
      }
      if (!res.post.usable) {
        setCodeError(`${why(res.post)}. Pick another post.`);
        return;
      }
      patch({ post: res.post });
      setCode("");
      void postsQ.refetch();
    } catch (err) {
      setCodeError(err instanceof Error ? err.message : "Couldn't check this code. Try again.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <Card className="flex flex-col gap-5 p-6">
      <Heading
        title="The TikTok ad"
        sub="A Spark Ad: it runs an existing TikTok post, with its likes and comments, and people can follow the account from it."
      />

      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">Pick a post</span>
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void postsQ.refetch()} disabled={postsQ.loading}>
            Refresh
          </Button>
        </div>
        {postsQ.loading && !posts.length ? (
          <span className="text-[13px] text-ink-3">Loading this account&apos;s posts…</span>
        ) : postsQ.error && !shown.length ? (
          <span className="text-[13px] text-neg">{postsQ.error}</span>
        ) : !shown.length ? (
          <span className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">No posts are allowed for ads on this account yet. Add one with its code below.</span>
        ) : (
          <div role="radiogroup" aria-label="TikTok post" className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2.5">
            {shown.map((p) => {
              const on = t.post?.itemId === p.itemId;
              return (
                <button
                  key={p.itemId}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={!p.usable}
                  title={p.usable ? undefined : why(p)}
                  onClick={() => patch({ post: p })}
                  className={cn(
                    "flex flex-col overflow-hidden rounded-menu border text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-soft disabled:cursor-not-allowed disabled:opacity-50",
                    on ? "border-brand ring-2 ring-brand" : "border-line hover:border-line-2"
                  )}
                >
                  <span className="relative">
                    <Poster url={p.posterUrl} className="aspect-[9/12] w-full" />
                    {on && (
                      <span className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-brand text-white">
                        <Check size={12} strokeWidth={3} aria-hidden="true" />
                      </span>
                    )}
                  </span>
                  <span className="flex flex-col gap-0.5 p-2.5">
                    <span className="truncate text-xs font-semibold">{p.accountName ? `@${p.accountName}` : "TikTok post"}</span>
                    <span className="line-clamp-2 text-[11px] leading-snug text-ink-2">{p.usable ? p.text || "No caption" : why(p)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2 rounded-menu border border-line bg-surface-2 p-4">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <KeyRound size={15} aria-hidden="true" /> Add a post with its code
        </span>
        <span className="text-[13px] text-ink-2 [text-wrap:pretty]">
          The post&apos;s owner makes the code in the TikTok app: open the post, tap <strong>⋯</strong> → <strong>Ad settings</strong>, turn on <strong>Ad authorization</strong>, then{" "}
          <strong>Generate code</strong> and pick how long ads may use it. Paste it here. Working with a creator? Ask them for the code.
        </span>
        <div className="flex flex-wrap gap-2">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void addByCode();
              }
            }}
            placeholder="#…"
            aria-label="TikTok ad code"
            className={cn(input, "min-w-[220px] flex-1 font-mono text-[13px]")}
          />
          <Button variant="secondary" loading={checking} disabled={!code.trim() || !adAccountId} onClick={() => void addByCode()}>
            Add post
          </Button>
        </div>
        {codeError && <span className="text-xs font-medium text-neg">{codeError}</span>}
      </div>

      <div className="grid gap-4 min-[600px]:grid-cols-[1fr_200px]">
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          {traffic ? "Website" : "Website (optional)"}
          <input
            value={t.landingUrl}
            onChange={(e) => patch({ landingUrl: e.target.value })}
            placeholder="https://yoursite.com/offer"
            inputMode="url"
            aria-invalid={!!urlError}
            className={cn(input, urlError && "border-neg")}
          />
          {urlError ? (
            <span className="text-xs font-medium text-neg">{urlError}</span>
          ) : (
            <span className="text-xs font-normal text-ink-2">{traffic ? "Where people go when they tap the button." : "Adds a button to the post. Leave empty to send people to the TikTok account."}</span>
          )}
        </label>
        {t.landingUrl.trim() && (
          <label className="flex flex-col gap-1.5 text-sm font-medium">
            Button
            <select value={t.callToAction} onChange={(e) => patch({ callToAction: e.target.value })} className={input}>
              {TIKTOK_CTAS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="m-0 text-xs text-ink-2">The ad shows the post&apos;s own caption and sound. TikTok reviews it before it runs.</p>
    </Card>
  );
}
