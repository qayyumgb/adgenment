"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { Check, CircleAlert, CircleDashed, Image as ImageIcon, Pencil, Rocket } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import type { Campaign, CampaignAd, MetaTargetingSpec } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmtMoney } from "@/lib/money";
import { ButtonLink, Card, Pill, type PillTone } from "@/components/app/ui";
import { useAccess } from "@/components/app/team/access";
import { objectiveLabel } from "@/components/app/campaigns/CampaignsGrid";
import { publishLabel } from "@/components/app/campaigns/useCampaignMutations";
import { TIKTOK_AGES, TIKTOK_CTAS } from "@/components/app/new-campaign/model";
import { countryName } from "@/components/app/targeting/pickers";
import { creativeThumb } from "./StructureViews";
import { platformWord, type CampaignStructureState } from "./structure";
import { dateWord, scheduleOf, todayYmd } from "./schedule";

/**
 * Campaign details (Overview): what the campaign is set to do, in one place:
 * dates, budget, goal, who it reaches, the ad, where people go, the account
 * and its automation. Published campaigns read their ad sets and ads; drafts
 * read what was saved, with a checklist of what's left before publishing.
 */

const GOAL_WORD: Record<string, string> = {
  LINK_CLICKS: "Link clicks",
  LANDING_PAGE_VIEWS: "Landing page views",
  OFFSITE_CONVERSIONS: "Conversions on the website",
  VALUE: "Purchase value",
  LEAD_GENERATION: "Leads",
  QUALITY_LEAD: "Quality leads",
  CONVERSATIONS: "Conversations",
  REPLIES: "Replies",
  QUALITY_CALL: "Calls",
  REACH: "Reach",
  IMPRESSIONS: "Impressions",
  AD_RECALL_LIFT: "Ad recall",
  THRUPLAY: "Video plays (ThruPlay)",
  POST_ENGAGEMENT: "Post engagement",
  PAGE_LIKES: "Page likes",
  PROFILE_VISIT: "Instagram profile visits",
  APP_INSTALLS: "App installs",
  CLICK: "Clicks",
  TRAFFIC_LANDING_PAGE_VIEW: "Landing page views",
  VIDEO_VIEW: "Video views",
  ENGAGED_VIEW: "Engaged views",
  CONVERT: "Conversions",
};
const goalWord = (g: string) => GOAL_WORD[g.toUpperCase()] ?? objectiveLabel(g);

const host = (url: string | null | undefined) => {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Who a draft reaches: its own targeting, else the saved audience picked for it. */
function draftWho(c: Campaign, tt: TikTokSaved): string | null {
  if (c.platform === "TIKTOK") return tiktokWho(tt);
  const own = c.targeting ? metaWho(c.targeting as MetaTargetingSpec) : null;
  if (own) return own;
  if (!c.audience) return null;
  const spec = c.audience.targeting ? metaWho(c.audience.targeting as MetaTargetingSpec) : null;
  return spec ? `${c.audience.name}: ${spec}` : c.audience.name;
}

/** "Women 25–44 · Pakistan, Lahore · Interests: Shoes, Fashion". */
function metaWho(t: MetaTargetingSpec & { flexible_spec?: Array<{ interests?: Array<{ id: string; name?: string }> }> }): string | null {
  const geo = t.geo_locations ?? {};
  const places = [...(geo.countries ?? []).map(countryName), ...(geo.cities ?? []).map((x) => (x.name ?? x.key).split(",")[0]), ...(geo.regions ?? []).map((x) => (x as { name?: string }).name ?? "a region")];
  const interests = [...(t.interests ?? []), ...(t.flexible_spec ?? []).flatMap((f) => f.interests ?? [])].map((i) => i.name ?? i.id);
  const custom = (t.custom_audiences ?? []).map((x) => x.name ?? "a custom audience");
  if (!places.length && !interests.length && !custom.length) return null;
  const max = t.age_max ?? 65;
  const who = `${t.genders?.length === 1 ? (t.genders[0] === 1 ? "Men" : "Women") : "Everyone"} ${t.age_min ?? 18}–${max >= 65 ? "65+" : max}`;
  return [who, places.join(", "), interests.length ? `Interests: ${interests.join(", ")}` : null, custom.length ? `Custom: ${custom.join(", ")}` : null].filter(Boolean).join(" · ");
}

type TikTokSaved = {
  countries?: string[];
  ages?: string[];
  gender?: string;
  publishDraft?: {
    kind?: string;
    video?: { name?: string; coverUrl?: string; libraryCreativeId?: string };
    post?: { itemId?: string; text?: string };
    identity?: { displayName?: string };
    adText?: string;
    landingUrl?: string;
    callToAction?: string;
    pixelId?: string;
  };
};

function tiktokWho(t: TikTokSaved): string | null {
  if (!t.countries?.length) return null;
  const ages = t.ages?.length ? TIKTOK_AGES.filter((a) => t.ages!.includes(a.id)).map((a) => a.label).join(", ") : "18+";
  const gender = t.gender === "FEMALE" ? "Women" : t.gender === "MALE" ? "Men" : "Everyone";
  return `${gender} ${ages} · ${t.countries.map(countryName).join(", ")}`;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-6 gap-y-1 border-t border-line py-3 first:border-t-0 first:pt-0 min-[640px]:grid-cols-[150px_1fr]">
      <dt className="text-[13px] font-medium text-ink-2">{label}</dt>
      <dd className="m-0 min-w-0 text-sm text-ink [overflow-wrap:anywhere] [text-wrap:pretty]">{children}</dd>
    </div>
  );
}

const SCHEDULE_TONE: Record<string, PillTone> = { neutral: "neutral", pos: "pos", warn: "warn", neg: "neg" };

/** The ad as it runs (published) or as saved (draft): picture, text, button and where it goes. */
function AdSummary({ thumb, kind, text, headline, cta, link, showsAs, more }: { thumb: string | null; kind: string; text?: string | null; headline?: string | null; cta?: string | null; link?: string | null; showsAs?: string | null; more?: ReactNode }) {
  return (
    <span className="flex items-start gap-3">
      <span className="flex h-16 w-16 flex-none items-center justify-center overflow-hidden rounded-lg bg-surface-2 text-ink-3">
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt="" className="h-full w-full object-cover" loading="lazy" />
        ) : (
          <ImageIcon size={22} aria-hidden="true" />
        )}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[13px] text-ink-2">{[kind, showsAs ? `shows as ${showsAs}` : null].filter(Boolean).join(" · ")}</span>
        {headline && <span className="font-semibold">{headline}</span>}
        {text && <span className="line-clamp-2 text-ink">{text}</span>}
        {(cta || link) && (
          <span className="text-[13px] text-ink-2">
            {[cta, link ? `→ ${host(link)}` : null].filter(Boolean).join(" ")}
          </span>
        )}
        {more}
      </span>
    </span>
  );
}

/** A Meta draft's linked creatives; shared (one request) by the checklist and the details card. */
function useLinkedCreatives(c: Campaign) {
  const wanted = !c.externalId && c.platform !== "TIKTOK";
  return useApi((api) => (wanted ? api.getCreatives({ campaignId: c.id, limit: 5 }) : Promise.resolve(null)), [c.id, wanted], { key: "draft-creatives" });
}

const CTA_WORD = (id: string | null | undefined) => (id ? TIKTOK_CTAS.find((x) => x.id === id)?.label ?? objectiveLabel(id) : null);

export function DetailsCard({ campaign: c, structure, clientName }: { campaign: Campaign; structure: CampaignStructureState; clientName: string | null }) {
  const canEdit = useAccess().can("edit");
  const draft = !c.externalId;
  const currency = c.adAccount?.currency ?? null;
  const sched = scheduleOf(c);
  const sets = structure.data?.adSets ?? [];
  const ads = [...(structure.data?.ads ?? [])].filter((a) => a.status !== "ENDED").sort((a, b) => b.totals.spend - a.totals.spend);
  // A draft's ad: the creative linked to it (Meta) or the video saved from the wizard (TikTok).
  const linked = useLinkedCreatives(c);
  const tt = (c.platform === "TIKTOK" ? (c.targeting ?? {}) : {}) as TikTokSaved;
  const saved = tt.publishDraft;
  const budget = Number(c.budget) || 0;
  const goals = [...new Set(sets.map((s) => s.optimizationGoal).filter((g): g is string => !!g))];
  const where = platformWord(c.platform);
  const setWord = c.platform === "TIKTOK" ? "ad group" : "ad set";

  // Who it reaches.
  const who: string[] = sets.length
    ? sets.filter((s) => s.audience).map((s) => (sets.length > 1 ? `${s.name}: ${s.audience}` : s.audience))
    : [draftWho(c, tt)].filter((x): x is string => !!x);

  // The ad.
  const top: CampaignAd | undefined = ads[0];
  const firstLinked = linked.data?.creatives?.[0];
  const ad: ReactNode = top ? (
    <AdSummary
      thumb={top.imageUrl ?? top.cards?.[0]?.imageUrl ?? null}
      kind={{ IMAGE: "Image ad", VIDEO: "Video ad", CAROUSEL: `Carousel, ${top.cards?.length ?? 0} cards`, UNKNOWN: "Ad" }[top.format]}
      headline={top.headline}
      text={top.body}
      cta={top.callToAction ? objectiveLabel(top.callToAction) : null}
      link={top.linkUrl}
      showsAs={top.pageName}
      more={
        ads.length > 1 ? (
          <Link href={`/campaigns/${c.id}?tab=ads`} className="text-[13px] font-semibold text-brand no-underline hover:underline">
            All {ads.length} ads
          </Link>
        ) : null
      }
    />
  ) : saved && (saved.video || saved.post) ? (
    <AdSummary
      thumb={saved.video?.coverUrl ?? null}
      kind={saved.kind === "spark" || saved.post ? "TikTok post (Spark Ad)" : `Video${saved.video?.name ? `: ${saved.video.name}` : ""}`}
      text={saved.adText ?? saved.post?.text ?? null}
      cta={CTA_WORD(saved.callToAction)}
      link={saved.landingUrl}
      showsAs={saved.identity?.displayName}
    />
  ) : firstLinked ? (
    <AdSummary thumb={creativeThumb(firstLinked.content)} kind={`${objectiveLabel(firstLinked.type)}: ${firstLinked.name}`} />
  ) : null;

  // Automation: auto-pause and smart hours.
  const cap = Number(c.spendCap) || 0;
  const auto = [
    cap > 0 ? `Pauses at ${fmtMoney(cap, currency, { whole: true })} spent` : null,
    c.blackouts?.length ? `${c.blackouts.length} blackout date${c.blackouts.length === 1 ? "" : "s"}` : null,
    c.pauseOnTrackingLoss ? "pauses if tracking stops" : null,
    c.smartHours ? "Smart hours on" : null,
  ].filter(Boolean);

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <span className="flex flex-col leading-tight">
          <span className="text-base font-semibold">Campaign details</span>
          <span className="mt-0.5 text-[13px] text-ink-2">{draft ? "As saved in Advertix. It goes to " + where + " when you publish it." : `As it runs on ${where}.`}</span>
        </span>
        {canEdit && !draft && (
          <ButtonLink href={`/campaigns/${c.id}?tab=settings`} variant="secondary" size="sm" icon={<Pencil size={14} />}>
            Edit
          </ButtonLink>
        )}
      </div>
      <dl className="m-0 flex flex-col">
        <Row label="Dates">
          <span className="flex flex-wrap items-center gap-2">
            <span>{sched.range}</span>
            {sched.note && <Pill tone={SCHEDULE_TONE[sched.tone]}>{sched.note.replace(/\.$/, "")}</Pill>}
          </span>
        </Row>
        <Row label="Budget">
          {budget > 0
            ? `${fmtMoney(budget, currency, { whole: true })} ${c.budgetType === "DAILY" ? "a day" : "in total"}${sets.length > 1 && structure.data?.campaignBudget ? `, shared across its ${sets.length} ${setWord}s` : ""}`
            : sets.length
              ? `Set on each ${setWord}: ${sets.map((s) => (s.dailyBudget ? `${fmtMoney(s.dailyBudget, currency, { whole: true })} a day` : s.lifetimeBudget ? `${fmtMoney(s.lifetimeBudget, currency, { whole: true })} in total` : "—")).join(", ")}`
              : "Not set"}
        </Row>
        <Row label="Goal">
          {[objectiveLabel(c.objective) || "—", goals.length ? `optimizes for ${goals.map(goalWord).join(", ").toLowerCase()}` : null].filter(Boolean).join(", ")}
        </Row>
        <Row label="Who it reaches">
          {who.length ? (
            <span className="flex flex-col gap-1">
              {who.map((w) => (
                <span key={w}>{w}</span>
              ))}
            </span>
          ) : (
            <span className="text-ink-2">{draft ? "Not set yet" : "Not synced yet"}</span>
          )}
        </Row>
        <Row label="The ad">{ad ?? <span className="text-ink-2">{draft ? "No ad yet" : "Not synced yet"}</span>}</Row>
        {c.platform === "TIKTOK" && saved?.pixelId && <Row label="Pixel">TikTok pixel {saved.pixelId}</Row>}
        <Row label="Account">
          {[clientName ? `${clientName}:` : null, c.adAccount?.accountName, c.adAccount?.accountId ? `(${c.adAccount.accountId})` : null, c.adAccount?.currency, c.adAccount?.timezone].filter(Boolean).join(" ")}
        </Row>
        {(auto.length > 0 || !draft) && (
          <Row label="Automation">
            {auto.length ? auto.join(" · ") : <span className="text-ink-2">No auto-pause or smart hours. Set them in Settings and Hours.</span>}
          </Row>
        )}
        <Row label="History">
          {[`Created ${dateWord(c.createdAt.slice(0, 10))}`, c.publishedAt ? `published ${dateWord(c.publishedAt.slice(0, 10))}` : draft ? "not published yet" : null].filter(Boolean).join(", ")}
        </Row>
      </dl>
    </Card>
  );
}

type CheckItem = { label: string; state: "done" | "todo" | "problem"; detail: string };

/** A draft's checklist: what's ready, what's missing, then "Continue setup". */
export function DraftChecklist({ campaign: c }: { campaign: Campaign }) {
  const canEdit = useAccess().can("edit");
  const linked = useLinkedCreatives(c);
  const sched = scheduleOf(c, todayYmd());
  const budget = Number(c.budget) || 0;
  const min = c.adAccount?.minDailyBudget ?? null;
  const tt = (c.platform === "TIKTOK" ? (c.targeting ?? {}) : {}) as TikTokSaved;
  const saved = tt.publishDraft;
  const who = draftWho(c, tt);
  const money = (n: number) => fmtMoney(n, c.adAccount?.currency ?? null, { whole: true });

  const checks: CheckItem[] = [
    budget <= 0
      ? { label: "Budget", state: "todo", detail: "Not set" }
      : c.budgetType === "DAILY" && min && budget < min
        ? { label: "Budget", state: "problem", detail: `${money(budget)} a day is below the account's minimum of ${money(min)}` }
        : { label: "Budget", state: "done", detail: `${money(budget)} ${c.budgetType === "DAILY" ? "a day" : "in total"}` },
    sched.tone === "neg" ? { label: "Dates", state: "problem", detail: sched.note ?? sched.range } : { label: "Dates", state: "done", detail: sched.note ? `${sched.range}. ${sched.note}` : sched.range },
    who ? { label: "Who it reaches", state: "done", detail: who } : { label: "Who it reaches", state: "todo", detail: c.platform === "TIKTOK" ? "Pick at least one country" : "Pick places, ages and interests" },
  ];
  if (c.platform === "TIKTOK") {
    checks.push(
      saved?.video || saved?.post ? { label: "Video", state: "done", detail: saved.post ? "A TikTok post (Spark Ad)" : saved.video?.name ?? "Uploaded to TikTok" } : { label: "Video", state: "todo", detail: "Upload a video or pick a TikTok post" },
      ...(saved?.post ? [] : [saved?.identity?.displayName ? ({ label: "Name and logo", state: "done", detail: saved.identity.displayName } as CheckItem) : ({ label: "Name and logo", state: "todo", detail: "Pick the name and logo shown on the ad" } as CheckItem)]),
      ...(saved?.post ? [] : [saved?.adText ? ({ label: "Ad text", state: "done", detail: saved.adText } as CheckItem) : ({ label: "Ad text", state: "todo", detail: "Up to 100 characters" } as CheckItem)]),
      saved?.landingUrl ? { label: "Website", state: "done", detail: saved.landingUrl } : { label: "Website", state: "todo", detail: "Where people go when they tap the button" }
    );
  } else {
    const n = linked.data?.creatives?.length ?? 0;
    checks.push(n ? { label: "Ad", state: "done", detail: linked.data!.creatives.map((x) => x.name).join(", ") } : { label: "Ad", state: "todo", detail: linked.loading ? "Checking…" : "Pick or make the creative" });
  }
  if (c.publishError) checks.push({ label: "Last publish", state: "problem", detail: "Didn't go through. See the reason above." });

  const left = checks.filter((x) => x.state !== "done").length;
  const icon = (s: CheckItem["state"]) =>
    s === "done" ? <Check size={16} className="text-pos" aria-hidden="true" /> : s === "problem" ? <CircleAlert size={16} className="text-neg" aria-hidden="true" /> : <CircleDashed size={16} className="text-ink-3" aria-hidden="true" />;

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <span className="flex flex-col leading-tight">
          <span className="text-base font-semibold">{left ? `${left} thing${left === 1 ? "" : "s"} left before publishing` : "Ready to publish"}</span>
          <span className="mt-0.5 text-[13px] text-ink-2">
            This draft is saved in Advertix only. {publishLabel(c)} opens the campaign wizard where you left off.
          </span>
        </span>
        {canEdit && (
          <ButtonLink href={`/campaigns/new?from=${c.id}`} variant="primary" icon={<Rocket size={15} />}>
            {left ? "Continue setup" : publishLabel(c)}
          </ButtonLink>
        )}
      </div>
      <ul className="m-0 flex list-none flex-col p-0">
        {checks.map((x) => (
          <li key={x.label} className="flex items-start gap-3 border-t border-line py-2.5 first:border-t-0 first:pt-0">
            <span className="mt-0.5 flex-none">{icon(x.state)}</span>
            <span className="flex min-w-0 flex-col gap-0.5 min-[640px]:flex-row min-[640px]:gap-4">
              <span className={cn("w-[140px] flex-none text-sm font-medium", x.state === "problem" ? "text-neg" : "text-ink")}>{x.label}</span>
              <span className={cn("min-w-0 text-sm [overflow-wrap:anywhere]", x.state === "done" ? "text-ink" : x.state === "problem" ? "text-neg" : "text-ink-2")}>{x.detail}</span>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
