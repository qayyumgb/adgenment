"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import toast from "react-hot-toast";
import { AlertTriangle, AtSign, CalendarRange, Check, ExternalLink, Globe, Heart, MessageCircle, MessagesSquare, Phone, Send, ThumbsUp } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import type { AdAccount, Platform } from "@/lib/api";
import { AutoPauseFields } from "@/components/app/campaign/AutoPauseFields";
import { cn } from "@/lib/cn";
import { currencySymbol } from "@/lib/money";
import { Button, ButtonLink, Card, PlatformBadge, Segmented, Toggle, type PlatformKey } from "@/components/app/ui";
import { DESTINATIONS, Step1Page, Step3Audience, Step5Creative, destinationsForGoal, type MetaDestination } from "@/components/app/new-campaign/metaSteps";

const DESTINATION_ICON: Record<MetaDestination, LucideIcon> = {
  WEBSITE: Globe,
  WHATSAPP: MessageCircle,
  MESSENGER: MessagesSquare,
  INSTAGRAM_DIRECT: Send,
  CALL: Phone,
  INSTAGRAM_PROFILE: AtSign,
  PAGE_LIKES: ThumbsUp,
  ON_POST: Heart,
};
import { GOALS, TIKTOK_GOALS, WIZARD_PLATFORMS, budgetFor, budgetInputFor, hasMeta, hasTikTok, mainPlatform, multiPlatform, scheduleCheck, type Floors, tiktokPublishes, todayStr, type Draft, type TikTokDraft } from "./model";
import { TikTokAdCard, TikTokAudienceCard } from "./tiktokSteps";

export const fieldInput =
  "h-10 w-full rounded-ctl border border-line-2 bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-brand focus:ring-[3px] focus:ring-brand-soft disabled:opacity-60";

type Patch = (p: Partial<Draft>) => void;
/** Functional update of the Meta fields: async steps (uploads) must not overwrite edits made meanwhile. */
type PatchMeta = (u: Partial<Draft["meta"]>) => void;
type PatchTikTok = (u: Partial<TikTokDraft>) => void;

export function StepCard({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <Card className="flex flex-col gap-5 p-6">
      <div>
        <h2 className="m-0 text-lg font-semibold">{title}</h2>
        {sub && <p className="mt-1 text-[13px] text-ink-2">{sub}</p>}
      </div>
      {children}
    </Card>
  );
}

function Field({ label, error, hint, children }: { label: string; error?: string | null; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-sm font-medium">
      {label}
      {children}
      {error ? <span className="text-xs font-medium text-neg">{error}</span> : hint ? <span className="text-xs font-normal text-ink-2">{hint}</span> : null}
    </label>
  );
}

/* ── 1 · Goal ───────────────────────────────────────────────────────────── */

export function GoalStep({ draft, patch }: { draft: Draft; patch: Patch }) {
  const goal = GOALS.find((g) => g.id === draft.goal);
  // Where a Meta ad sends people is asked on the Platforms step; a goal that doesn't allow the current one goes back to a website.
  const destination = draft.meta.destination ?? "WEBSITE";
  const pickGoal = (id: (typeof GOALS)[number]["id"]) =>
    patch({ goal: id, ...(destinationsForGoal(id).includes(destination) ? {} : { meta: { ...draft.meta, destination: "WEBSITE" as const } }) });

  return (
    <StepCard title="What should this campaign do?" sub="This decides what the platforms optimize for. You can't change it after publishing.">
      <div role="radiogroup" aria-label="Goal" className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        {GOALS.map((g) => {
          const on = draft.goal === g.id;
          const Icon = g.icon;
          return (
            <button
              key={g.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => pickGoal(g.id)}
              className={cn(
                "flex flex-col gap-2 rounded-menu border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-soft",
                on ? "border-brand bg-brand-soft" : "border-line bg-surface hover:border-line-2 hover:bg-surface-2"
              )}
            >
              <span className="flex items-center justify-between">
                <span className={cn("flex h-9 w-9 items-center justify-center rounded-ctl", on ? "bg-brand text-white" : "bg-surface-2 text-ink-2")}>
                  <Icon size={18} aria-hidden="true" />
                </span>
                {on && <Check size={16} strokeWidth={2.5} className="text-brand" aria-hidden="true" />}
              </span>
              <span className="font-semibold">{g.name}</span>
              <span className="text-[13px] text-ink-2">{g.desc}</span>
            </button>
          );
        })}
      </div>
      {goal && <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">{goal.explainer}</p>}

      <Field label="Campaign name (optional)" hint="Only you see it. Leave it empty and Advertix names it from the platform, goal and month.">
        <input value={draft.name} maxLength={200} onChange={(e) => patch({ name: e.target.value, nameTouched: true })} className={fieldInput} placeholder="e.g. Autumn sale — prospecting" />
      </Field>
    </StepCard>
  );
}

/**
 * Meta only: where the ad sends people (website, WhatsApp, Messenger…) and the
 * Meta Pixel check for conversion goals. Shown once Meta is picked; TikTok
 * always sends people to the website set on the Ads step.
 */
function MetaDestinationCard({ draft, patch, metaConnected }: { draft: Draft; patch: Patch; metaConnected: boolean }) {
  const goal = GOALS.find((g) => g.id === draft.goal);
  const destinations = destinationsForGoal(draft.goal);
  const destination = draft.meta.destination ?? "WEBSITE";
  // Conversion goals need a Meta Pixel; warn here, not at publish. WhatsApp
  // (and the other no-link destinations) optimize for chats, not the pixel.
  // The account may not be chosen yet on this step; the server then checks the newest one.
  const needsPixel = !!goal?.needsPixel && destination === "WEBSITE";
  const metaAccountId = draft.accountIds.META ?? null;
  const pixels = useApi((c) => (metaConnected && needsPixel ? c.getMetaPixels(metaAccountId) : Promise.resolve([])), [metaConnected, needsPixel, metaAccountId ?? ""], {
    key: "meta-pixels",
  });
  const list = pixels.data ?? [];
  const known = metaConnected && needsPixel && !pixels.loading && !pixels.error;
  const missing = known && list.length === 0;
  const neverFired = known && list.length > 0 && list.every((p) => p.lastFiredTime === null);
  if (destinations.length <= 1 && !missing && !neverFired) return null;
  const tiktokToo = hasTikTok(draft);

  return (
    <StepCard
      title={destinations.length > 1 ? "Where should people go on Meta?" : "Meta Pixel"}
      sub={tiktokToo ? "Only a website needs a link. On TikTok, people always go to the website you add on the Ads step." : "Only a website needs a link."}
    >
      {destinations.length > 1 && (
        <div className="flex flex-col gap-2.5">
          <div role="radiogroup" aria-label="Where should people go" className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5">
            {destinations.map((d) => {
              const on = destination === d;
              const Icon = DESTINATION_ICON[d];
              return (
                <button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => patch({ meta: { ...draft.meta, destination: d } })}
                  className={cn(
                    "flex flex-col gap-1.5 rounded-menu border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-soft",
                    on ? "border-brand bg-brand-soft" : "border-line bg-surface hover:border-line-2 hover:bg-surface-2"
                  )}
                >
                  <span className="flex items-center justify-between">
                    <Icon size={18} className={on ? "text-brand" : "text-ink-2"} aria-hidden="true" />
                    {on && <Check size={15} strokeWidth={2.5} className="text-brand" aria-hidden="true" />}
                  </span>
                  <span className="text-sm font-semibold">{DESTINATIONS[d].label}</span>
                  <span className="text-[12px] leading-snug text-ink-2">{DESTINATIONS[d].desc}</span>
                </button>
              );
            })}
          </div>
          {destination === "WHATSAPP" && (
            <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
              The Facebook Page you pick needs a WhatsApp Business number linked to it (Meta Business Suite → Settings → WhatsApp accounts). Results count as conversations started.
            </p>
          )}
          {destination === "MESSENGER" && (
            <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">Chats go to your Facebook Page&apos;s inbox in Meta Business Suite. Results count as conversations started.</p>
          )}
          {(destination === "INSTAGRAM_DIRECT" || destination === "INSTAGRAM_PROFILE") && (
            <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
              The Facebook Page you pick needs an Instagram account linked to it (Meta Business Suite → Settings → Instagram accounts). The Ads step shows which account the ad runs as.
              {destination === "INSTAGRAM_DIRECT" ? " Results count as conversations started." : ""}
            </p>
          )}
          {destination === "CALL" && (
            <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
              You add the phone number in the Ads step; Meta needs it to be in the country you target. Call ads run on Facebook on phones, to people 18 and over. Results count as calls.
            </p>
          )}
        </div>
      )}

      {missing && (
        <div className="flex items-start gap-3 rounded-menu border border-neg/30 bg-neg-soft p-4 text-sm">
          <AlertTriangle size={18} className="mt-0.5 flex-none text-neg" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold text-neg">You need a Meta Pixel before this can publish</div>
            <p className="mt-1 text-[13px] text-ink-2">
              A {goal?.name} campaign tells Meta to find people who convert, and it can only do that if the pixel on your site reports back. We couldn&apos;t find one on this ad account. Set it up in Events Manager, or pick <strong>Website visits</strong>, which works right now.
            </p>
            <ButtonLink href="https://business.facebook.com/events_manager2" target="_blank" rel="noopener noreferrer" variant="secondary" size="sm" className="mt-2.5" icon={<ExternalLink size={14} />}>
              Open Events Manager
            </ButtonLink>
          </div>
        </div>
      )}
      {neverFired && (
        <div className="flex items-start gap-3 rounded-menu border border-warn/30 bg-warn-soft p-4 text-[13px]">
          <AlertTriangle size={18} className="mt-0.5 flex-none text-warn" aria-hidden="true" />
          <div>
            <div className="font-semibold text-warn">Your pixel hasn&apos;t recorded anything yet</div>
            <p className="mt-1 text-ink-2">It exists, so this will publish, but it has never received an event — usually it isn&apos;t installed on your site yet. Until it is, delivery will be slow and expensive.</p>
          </div>
        </div>
      )}
      {tiktokToo && destination !== "WEBSITE" && (
        <p className="rounded-ctl border border-line bg-surface px-3.5 py-3 text-[13px] text-ink-2">
          TikTok doesn&apos;t have {DESTINATIONS[destination].label}, so the TikTok ad sends people to a website. Add that link on the Ads step.
        </p>
      )}
    </StepCard>
  );
}

const platformName = (p: Platform) => WIZARD_PLATFORMS.find((x) => x.id === p)?.name ?? p;

/**
 * One budget field: the campaign's budget, or with several platforms one
 * platform's, in its ad account's currency and checked against its minimum
 * (Meta's account floor; TikTok's US$20 ad group minimum, a warning outside USD).
 */
function BudgetField({ draft, patch, accounts, floors, platform }: { draft: Draft; patch: Patch; accounts: AdAccount[]; floors: Floors; platform: Platform | undefined }) {
  const multi = multiPlatform(draft);
  const account = accounts.find((a) => a.id === (platform ? draft.accountIds[platform] : undefined)) ?? null;
  const sym = currencySymbol(account?.currency ?? null);
  const s = scheduleCheck(draft, floors, sym, platform);
  const raw = platform ? budgetInputFor(draft, platform) : draft.budgetInput;
  const error = raw.trim() ? s.budget : null;
  // TikTok outside USD: its local minimum is about $20 converted. A warning, since TikTok's own figure can be lower.
  const tiktok = platform === "TIKTOK" && tiktokPublishes(draft);
  const tiktokAbout = tiktok && draft.budgetType === "DAILY" && (account?.currency ?? "USD").toUpperCase() !== "USD" && account?.tiktokMinDaily ? account.tiktokMinDaily : null;
  const tiktokLow = !!tiktokAbout && s.amount > 0 && s.amount < tiktokAbout;
  const cur = /[A-Za-z]$/.test(sym) ? `${sym} ` : sym;
  const about = tiktokAbout ? `${cur}${tiktokAbout.toLocaleString()}` : "";
  const floorSet = s.dailyFloor > 1;
  const hint = floorSet
    ? draft.budgetType === "DAILY"
      ? `This account's minimum is ${cur}${s.floor.toLocaleString()} a day.`
      : `This account's minimum is ${cur}${s.floor.toLocaleString()} in total${s.clockChange ? ` (${s.hours} hours: the clocks change during it)` : ""}.`
    : tiktokAbout && !tiktokLow
      ? `TikTok's smallest ad group budget is about ${about} a day (US$20). Advertix puts this budget on the ad group.`
      : multi && account?.currency && !tiktokLow
        ? `In ${account.currency}.`
        : undefined;
  const kind = draft.budgetType === "DAILY" ? "Daily budget" : "Total budget";
  return (
    <Field label={multi && platform ? `${kind} on ${platformName(platform)}` : kind} error={error} hint={hint}>
      <span className="relative">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">{sym}</span>
        <input
          type="number"
          inputMode="decimal"
          min={s.floor}
          value={raw}
          onChange={(e) => patch(multi && platform ? { budgetInputs: { ...draft.budgetInputs, [platform]: e.target.value } } : { budgetInput: e.target.value })}
          placeholder="e.g. 50"
          aria-invalid={!!error}
          aria-label={multi && platform ? `${kind} on ${platformName(platform)}` : undefined}
          className={cn(fieldInput, "pl-12 tabular-nums", error && "border-neg")}
        />
      </span>
      {tiktokLow && !error && (
        <span className="mt-1.5 flex items-start gap-1.5 text-xs font-medium text-warn">
          <AlertTriangle size={13} className="mt-px shrink-0" />
          TikTok&apos;s smallest ad group budget is about {about} a day (US$20). Advertix puts this budget on the ad group, so TikTok may refuse it when you publish.
        </span>
      )}
    </Field>
  );
}

/* ── 2 · Platforms & budget ─────────────────────────────────────────────── */

export function PlatformsStep({
  draft,
  patch,
  accounts,
  accountsLoading,
  clientName,
  minDailyBudget,
  currency,
  lockedPlatform,
}: {
  draft: Draft;
  patch: Patch;
  accounts: AdAccount[];
  accountsLoading: boolean;
  clientName: (id: string | null | undefined) => string | null;
  minDailyBudget: Floors;
  currency: string | null;
  /** Resuming an existing campaign: its platform and account can't change. */
  lockedPlatform?: Platform;
}) {
  const sym = currencySymbol(currency);
  // Smart hours is Meta's: its budget (Meta's own when there are several platforms).
  const s = scheduleCheck(draft, minDailyBudget, sym, hasMeta(draft) ? "META" : undefined);
  const multi = multiPlatform(draft);
  const goal = GOALS.find((g) => g.id === draft.goal);
  const meta = hasMeta(draft);
  const metaAccount = accounts.find((a) => a.id === draft.accountIds.META) ?? null;
  // The calendar's read on these dates (C5/C6): Black Friday launch, overlapping campaigns, key dates.
  const datesOk = !s.start && !s.end && !!draft.startDate;
  const checkQ = useApi(
    (c) => (metaAccount && goal && datesOk ? c.checkLaunch({ adAccountId: metaAccount.id, objective: goal.value, start: draft.startDate, end: draft.runContinuously ? null : draft.endDate, excludeId: draft.createdIds.META }) : Promise.resolve(null)),
    [metaAccount?.id, goal?.value, draft.startDate, draft.runContinuously ? "" : draft.endDate, datesOk],
    { key: "launch-check", keepPrevious: true }
  );
  const launchCheck = metaAccount && datesOk ? checkQ.data : null;
  const safety = useApi((c) => (meta ? c.getSafetySettings() : Promise.resolve(null)), [meta], { key: "safety-settings" }).data;
  const metaClient = safety?.clients.find((c) => c.id === metaAccount?.clientId);
  // An empty field isn't an error yet; the footer still says what's missing.
  const byPlatform = (p: Platform) => accounts.filter((a) => a.platform === p && a.isActive);

  const toggle = (p: Platform) => {
    if (lockedPlatform) return;
    const list = byPlatform(p);
    if (!list.length) return;
    const on = draft.platforms.includes(p);
    const platforms = on ? draft.platforms.filter((x) => x !== p) : [...draft.platforms, p];
    const accountIds = { ...draft.accountIds };
    if (on) delete accountIds[p];
    else accountIds[p] = accountIds[p] ?? list[0].id;
    // Back to one platform: its own budget becomes the budget. Several: each starts from the budget typed so far.
    const one = platforms.length === 1 && multi ? { budgetInput: budgetInputFor(draft, platforms[0]), budgetInputs: {} } : {};
    patch({ platforms, accountIds, ...one });
  };

  // Custom and saved audiences live in one Meta ad account; picked under
  // another, they'd fail at publish. The Page is re-checked in the Ads step
  // and the image is copied across at publish.
  const pickAccount = (p: Platform, id: string) => {
    const switching = p === "META" && draft.accountIds.META && draft.accountIds.META !== id;
    const m = draft.meta;
    const dropped = m.customAudiences.length + m.excludedCustomAudiences.length + m.savedAudiences.length;
    // TikTok posts, videos and names/logos belong to one advertiser; under another they can't run.
    const tk = draft.tiktok;
    const tiktokSwitch = p === "TIKTOK" && draft.accountIds.TIKTOK !== id && !!(tk.post || tk.video || tk.identity);
    patch({
      accountIds: { ...draft.accountIds, [p]: id },
      ...(switching && dropped > 0 ? { meta: { ...m, customAudiences: [], excludedCustomAudiences: [], savedAudiences: [] } } : {}),
      ...(tiktokSwitch ? { tiktok: { ...tk, post: null, video: null, identity: null } } : {}),
    });
    if (tiktokSwitch) toast("Cleared the TikTok ad's video, post and logo: they were on the other account. Add them again in the Ads step.");
    if (switching && dropped > 0) toast(`Cleared the custom/saved audiences — they belong to the other ad account. Pick this account's in the Audience step.`);
  };

  return (
    <div className="flex flex-col gap-4">
      <StepCard title="Where should it run?" sub="Meta and TikTok campaigns publish from Advertix. Other platforms are saved as drafts until publishing comes to them.">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3">
          {WIZARD_PLATFORMS.map((p) => {
            const list = byPlatform(p.id);
            const on = draft.platforms.includes(p.id);
            const disabled = !list.length || (!!lockedPlatform && lockedPlatform !== p.id);
            return (
              <div
                key={p.id}
                className={cn(
                  "flex flex-col gap-3 rounded-menu border p-4 transition-colors",
                  on ? "border-brand bg-brand-soft" : "border-line bg-surface",
                  disabled && "opacity-60"
                )}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={disabled}
                  onClick={() => toggle(p.id)}
                  className="flex items-center gap-3 text-left focus-visible:outline-none disabled:cursor-not-allowed"
                >
                  <PlatformBadge platform={p.id as PlatformKey} size={34} />
                  <span className="flex min-w-0 flex-1 flex-col leading-tight">
                    <span className="font-semibold">{p.name}</span>
                    <span className="text-xs text-ink-2">{p.sub}</span>
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn("flex h-5 w-5 flex-none items-center justify-center rounded-[5px] border-[1.5px] text-white", on ? "border-brand bg-brand" : "border-line-2 bg-surface")}
                  >
                    {on && <Check size={12} strokeWidth={3} />}
                  </span>
                </button>
                {accountsLoading ? (
                  <span className="text-xs text-ink-3">Loading accounts…</span>
                ) : !list.length ? (
                  <span className="text-xs text-ink-2">
                    Not connected ·{" "}
                    <Link href="/connections" className="font-semibold text-brand hover:text-brand-hover">
                      Connect
                    </Link>
                  </span>
                ) : (
                  <>
                    {on && list.length > 1 ? (
                      <select
                        aria-label={`${p.name} ad account`}
                        value={draft.accountIds[p.id] ?? ""}
                        disabled={!!lockedPlatform}
                        onChange={(e) => pickAccount(p.id, e.target.value)}
                        className={cn(fieldInput, "h-9 text-[13px]")}
                      >
                        {list.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.accountName}
                            {clientName(a.clientId) ? ` · ${clientName(a.clientId)}` : ""}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="truncate text-xs text-ink-2">
                        {list[0].accountName}
                        {clientName(list[0].clientId) ? ` · ${clientName(list[0].clientId)}` : ""}
                      </span>
                    )}
                    {(() => {
                      const publishes = p.id === "META" || (p.id === "TIKTOK" && (!draft.goal || TIKTOK_GOALS.includes(draft.goal)));
                      return (
                        <span className={cn("self-start rounded-full px-2 py-px text-[11px] font-semibold", publishes ? "bg-pos-soft text-pos" : "bg-surface-3 text-ink-2")}>
                          {p.id === "META"
                            ? "Publishes from Advertix"
                            : p.id === "TIKTOK"
                              ? publishes
                                ? "Publishes from Advertix"
                                : `Saved as draft · ${goal?.name ?? "This goal"} on TikTok comes later`
                              : "Saved as draft · publishing coming soon"}
                        </span>
                      );
                    })()}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </StepCard>

      {hasMeta(draft) && <MetaDestinationCard draft={draft} patch={patch} metaConnected={accounts.some((a) => a.platform === "META")} />}

      <StepCard title="Budget and schedule" sub={currency ? `In the ad account's currency (${currency}).` : undefined}>
        <div className="flex flex-wrap items-start gap-4">
          <div className="flex flex-col gap-1.5 text-sm font-medium">
            Budget type
            <Segmented
              label="Budget type"
              value={draft.budgetType}
              onChange={(v) => patch({ budgetType: v, ...(v === "LIFETIME" ? { runContinuously: false } : {}) })}
              options={[
                { value: "DAILY", label: "Daily" },
                { value: "LIFETIME", label: "Total" },
              ]}
            />
          </div>
          {!multi && (
            <div className="min-w-[200px] flex-1">
              <BudgetField draft={draft} patch={patch} accounts={accounts} floors={minDailyBudget} platform={mainPlatform(draft)} />
            </div>
          )}
        </div>
        {multi && (
          <div className="flex flex-col gap-3">
            <p className="m-0 rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
              Advertix makes one campaign on each platform, named {draft.platforms.map((p) => `\u201c${draft.name.trim() || "Campaign"} (${platformName(p)})\u201d`).join(" and ")}. Each spends its own budget, in its ad account&apos;s currency.
            </p>
            <div className="grid gap-4 min-[640px]:grid-cols-2">
              {draft.platforms.map((p) => (
                <BudgetField key={p} draft={draft} patch={patch} accounts={accounts} floors={minDailyBudget} platform={p} />
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-col gap-1.5 text-sm font-medium">
          Schedule
          <Segmented
            label="Schedule"
            value={draft.runContinuously ? "always" : "end"}
            onChange={(v) => patch({ runContinuously: v === "always", ...(v === "always" ? { endDate: "" } : {}) })}
            options={[
              { value: "always", label: "Run continuously", disabled: draft.budgetType === "LIFETIME" },
              { value: "end", label: "Set an end date" },
            ]}
          />
          <span className="text-xs font-normal text-ink-2">
            {draft.runContinuously ? "Starts at 00:00 on the start date, with no end date: pause it whenever you like." : `Runs from 00:00 on the start date to 23:59 on the last day${draft.budgetType === "LIFETIME" ? " (a total budget needs an end date, so the platform can spread it)" : ""}.`}
            {metaAccount?.timezone && ` Times are in the ad account's time zone (${metaAccount.timezone.replace(/_/g, " ")}).`}
          </span>
        </div>
        <div className="grid gap-4 min-[600px]:grid-cols-2">
          <Field label="Start date" error={s.start}>
            <input type="date" value={draft.startDate} min={todayStr()} onChange={(e) => patch({ startDate: e.target.value })} className={fieldInput} />
          </Field>
          {!draft.runContinuously && (
            <Field label="End date" error={s.end} hint={s.days ? `${s.days} day${s.days === 1 ? "" : "s"}` : undefined}>
              <input type="date" value={draft.endDate} min={draft.startDate} onChange={(e) => patch({ endDate: e.target.value })} className={fieldInput} />
            </Field>
          )}
        </div>
        {launchCheck && (launchCheck.peak || launchCheck.overlaps.length > 0) && (
          <div className="flex flex-col gap-2">
            {launchCheck.peak && (
              <p className="m-0 rounded-ctl bg-warn-soft px-3.5 py-2.5 text-[13px] text-ink [text-wrap:pretty]">
                <span className="font-semibold text-warn">Starts in Black Friday week. </span>
                Ads cost the most from Thanksgiving to Cyber Monday, and a new campaign spends its first days learning. Starting a week or two earlier lets it settle before the peak.
              </p>
            )}
            {launchCheck.overlaps.length > 0 && (
              <p className="m-0 rounded-ctl bg-warn-soft px-3.5 py-2.5 text-[13px] text-ink [text-wrap:pretty]">
                <span className="font-semibold text-warn">
                  Overlaps with {launchCheck.overlaps.length === 1 ? "a running" : `${launchCheck.overlaps.length} running`} {goal?.name.toLowerCase()} campaign{launchCheck.overlaps.length === 1 ? "" : "s"}{" "}
                </span>
                on {metaAccount?.accountName}: {launchCheck.overlaps.slice(0, 3).map((o) => `“${o.name}”`).join(", ")}
                {launchCheck.overlaps.length > 3 ? ` and ${launchCheck.overlaps.length - 3} more` : ""}. If they reach the same people they bid against each other, so check the audiences or add this to the existing campaign.{" "}
                <Link href="/calendar" className="inline-flex items-center gap-1 font-semibold text-brand no-underline hover:underline">
                  <CalendarRange size={13} aria-hidden="true" /> See the calendar
                </Link>
              </p>
            )}
          </div>
        )}
      </StepCard>

      {meta && (
        <StepCard title="Pause automatically" sub="Optional, for the Meta campaign. Advertix checks every hour, and each pause shows in Activity with Undo.">
          <AutoPauseFields
            value={draft.autoPause}
            onChange={(autoPause) => patch({ autoPause })}
            currencySymbol={sym}
            trackingRelevant={!!goal?.needsPixel}
            trackingCoveredBy={metaClient?.pixel && goal?.needsPixel ? metaClient.name : null}
            keyDates={launchCheck?.keyDates ?? []}
            minDate={draft.startDate || todayStr()}
            maxDate={draft.runContinuously ? undefined : draft.endDate || undefined}
          />
          {safety?.automationPaused && (
            <p className="m-0 text-xs font-medium text-warn">Automation is paused for this workspace (Settings › AI &amp; automation), so these won&apos;t act until it&apos;s turned back on.</p>
          )}
        </StepCard>
      )}

      {meta && (
        <Card className="flex items-start gap-4 p-6">
          <Toggle checked={draft.smartHours} onChange={(v) => patch({ smartHours: v })} label="Smart hours" className="mt-0.5" />
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="font-semibold">Smart hours</span>
            <span className="text-[13px] text-ink-2 [text-wrap:pretty]">
              Advertix checks this campaign&apos;s hours every day. After 7 days and 300 conversions, it suggests switching off hours that cost 40%+ more than average. Each change goes to Approvals first and can be undone.
            </span>
            {draft.smartHours && draft.budgetType === "DAILY" && (
              <span className="flex flex-col items-start gap-2 rounded-ctl bg-warn-soft px-3 py-2.5 text-xs text-ink">
                <span>
                  <span className="font-semibold text-warn">Meta needs a total budget for hour schedules. </span>
                  {draft.runContinuously
                    ? "Set an end date, then switch to a total budget, so Advertix can change its hours in one click. With a daily budget you'll get the steps instead."
                    : s.amount > 0 && s.days
                      ? `Your ${sym}${s.amount.toLocaleString()} a day becomes ${sym}${(s.amount * s.days).toLocaleString()} in total over ${s.days} days.`
                      : "Switch to a total budget so Advertix can change its hours in one click."}
                </span>
                {!draft.runContinuously && s.amount > 0 && s.days && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      patch({
                        budgetType: "LIFETIME",
                        ...(multi
                          ? { budgetInputs: Object.fromEntries(draft.platforms.map((p) => [p, String(Math.round(budgetFor(draft, p) * s.days! * 100) / 100)])) }
                          : { budgetInput: String(Math.round(s.amount * s.days! * 100) / 100) }),
                      })
                    }
                  >
                    Use {sym}
                    {(s.amount * s.days).toLocaleString()} in total
                  </Button>
                )}
              </span>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

/* ── 3 · Audience ───────────────────────────────────────────────────────── */

function NotMetaNote({ what }: { what: string }) {
  return (
    <StepCard title={what} sub="The platforms you picked are saved as drafts.">
      <p className="rounded-ctl bg-surface-2 px-3.5 py-3 text-[13px] text-ink-2">
        Set their {what.toLowerCase()} in each platform&apos;s own ads manager for now. Advertix will cover it when publishing arrives there. Meta and TikTok (Website visits, Awareness and Engagement) publish from Advertix today.
      </p>
    </StepCard>
  );
}

export function AudienceStep({ draft, patchMeta, patchTikTok }: { draft: Draft; patchMeta: PatchMeta; patchTikTok: PatchTikTok }) {
  const meta = hasMeta(draft);
  const tiktok = tiktokPublishes(draft);
  if (!meta && !tiktok) return <NotMetaNote what="Audience" />;
  return (
    <div className="flex flex-col gap-4">
      {meta && (
        <Card className="p-6">
          <Step3Audience state={draft.meta} patch={patchMeta} adAccountId={draft.accountIds.META} />
        </Card>
      )}
      {tiktok && <TikTokAudienceCard draft={draft} patch={patchTikTok} />}
    </div>
  );
}

/* ── 4 · Ads ────────────────────────────────────────────────────────────── */

export function AdsStep({ draft, patchMeta: metaPatch, patchTikTok }: { draft: Draft; patchMeta: PatchMeta; patchTikTok: PatchTikTok }) {
  const meta = hasMeta(draft);
  const tiktok = tiktokPublishes(draft);
  if (!meta && !tiktok) return <NotMetaNote what="Ads" />;
  return (
    <div className="flex flex-col gap-4">
      {meta && (
        <>
          <Card className="p-6">
            <Step1Page state={draft.meta} patch={metaPatch} adAccountId={draft.accountIds.META} />
          </Card>
          <Card className="p-6">
            <Step5Creative state={draft.meta} patch={metaPatch} pageName={draft.meta.pageName} adAccountId={draft.accountIds.META} />
          </Card>
        </>
      )}
      {tiktok && <TikTokAdCard draft={draft} patch={patchTikTok} />}
    </div>
  );
}
