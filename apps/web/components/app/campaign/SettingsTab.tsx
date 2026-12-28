"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { Trash2 } from "lucide-react";
import { useApiClient, type Campaign } from "@/lib/api";
import { currencySymbol } from "@/lib/money";
import { cn } from "@/lib/cn";
import { Button, Card, CardHeader } from "@/components/app/ui";
import { isLive, isReadOnlySync, setsWord } from "@/components/app/campaigns/useCampaignMutations";
import { platformWord } from "@/components/app/campaign/structure";
import { AutoPauseCard } from "./AutoPauseCard";
import { dateWord, scheduleOf, todayYmd } from "./schedule";

const input =
  "h-10 w-full rounded-ctl border bg-surface px-3 text-sm text-ink outline-none transition-colors focus:border-brand focus:ring-[3px] focus:ring-brand-soft";

/**
 * Settings (kept from the old detail page): rename, budget, auto-pause (C6), delete. Saving a
 * campaign that is live on Meta pushes the change to Meta first (PUT
 * /campaigns/:id), and a rejection leaves nothing changed.
 */
export function SettingsTab({ campaign: c, onSaved, onDelete }: { campaign: Campaign; onSaved: () => void; onDelete: () => void }) {
  const api = useApiClient();
  const [name, setName] = useState(c.name);
  // Raw text so the last digit can be deleted (a number state snaps back to 0).
  const [budgetInput, setBudgetInput] = useState(String(Number(c.budget) || 0));
  const [busy, setBusy] = useState(false);
  const n = Number(budgetInput);
  const budget = budgetInput.trim() !== "" && Number.isFinite(n) ? n : 0;
  const minDaily = c.adAccount?.minDailyBudget ?? null;
  const readOnly = isReadOnlySync(c);
  const belowMin = budget <= 0 || (c.budgetType === "DAILY" && !!minDaily && minDaily > 0 && budget < minDaily);
  const sym = currencySymbol(c.adAccount?.currency);
  const money = (v: number) => `${sym}${/[A-Za-z]$/.test(sym) ? " " : ""}${v.toLocaleString()}`;
  // TikTok: its own minimum where the budget sits (ad group about $20, a campaign budget about $50). A warning; TikTok decides.
  const floor = c.platform === "TIKTOK" && c.budgetType === "DAILY" ? c.tiktokBudgetFloor : undefined;
  const tiktokLow = !!floor?.amount && budget > 0 && budget < floor.amount;
  // Dates (calendar days). Once a live campaign has started, its start can't move.
  const today = todayYmd();
  const savedStart = c.startDate?.slice(0, 10) ?? "";
  const savedEnd = c.endDate?.slice(0, 10) ?? "";
  const [start, setStart] = useState(savedStart);
  const [end, setEnd] = useState(savedEnd);
  const started = isLive(c) && (!savedStart || savedStart <= today);
  const lifetime = c.budgetType === "LIFETIME";
  const dateError =
    lifetime && !end && isLive(c)
      ? "A total budget needs an end date, so it can be spread over the days."
      : end && start && end < start
      ? "The end date is before the start date."
      : end && end !== savedEnd && end < today
        ? "The end date can't be in the past."
        : start && start !== savedStart && start < today
          ? "The start date can't be in the past."
          : null;
  const datesDirty = start !== savedStart || end !== savedEnd;
  const dirty = (name.trim() !== "" && name.trim() !== c.name) || budget !== Number(c.budget) || datesDirty;
  const sched = scheduleOf(c);

  const save = async () => {
    if (busy || !dirty || belowMin || readOnly || dateError) return;
    setBusy(true);
    try {
      await api.updateCampaign(c.id, {
        name: name.trim(),
        budget,
        ...(start !== savedStart ? { startDate: start || null } : {}),
        ...(end !== savedEnd ? { endDate: end || null } : {}),
      });
      toast.success(isLive(c) ? `Saved here and on ${platformWord(c.platform)}` : "Campaign saved");
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <Card className="flex flex-col gap-4">
        <CardHeader
          title="Campaign settings"
          sub={
            readOnly
              ? "This campaign is synced from the platform. Change its name, budget and dates there; Advertix picks them up on the next sync."
              : isLive(c)
                ? `Changes are applied on ${platformWord(c.platform)} right away.`
                : "Saved in Advertix. Publish to send it to the platform."
          }
        />
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          Campaign name
          <input value={name} onChange={(e) => setName(e.target.value)} disabled={readOnly} className={cn(input, "border-line-2 disabled:opacity-60")} />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          {c.budgetType === "DAILY" ? "Daily budget" : "Total budget"}
          <span className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">{sym}</span>
            <input
              type="number"
              inputMode="decimal"
              value={budgetInput}
              min={c.budgetType === "DAILY" && minDaily ? minDaily : 1}
              disabled={readOnly}
              onChange={(e) => setBudgetInput(e.target.value)}
              aria-invalid={belowMin}
              className={cn(input, "pl-12 tabular-nums disabled:opacity-60", belowMin ? "border-neg" : "border-line-2")}
            />
          </span>
          {belowMin && !readOnly && (
            <span className="text-xs font-medium text-neg">
              {budget <= 0 ? "Enter a budget above zero." : `Below this account’s minimum of ${sym}${(minDaily ?? 0).toLocaleString()} per day.`}
            </span>
          )}
          {!belowMin && !readOnly && tiktokLow && floor?.amount && (
            <span className="text-xs font-medium text-warn">
              {floor.level === "campaign"
                ? `This campaign's budget is on the campaign itself, where TikTok's smallest daily budget is about ${money(floor.amount)} (US$${floor.usd}), so TikTok may refuse it.`
                : `TikTok's smallest ad group budget is about ${money(floor.amount)} a day (US$${floor.usd}), and this budget is on the ad group, so TikTok may refuse it.`}
            </span>
          )}
        </label>
        <fieldset className="flex flex-col gap-2 border-0 p-0" disabled={readOnly}>
          <legend className="mb-1.5 text-sm font-medium">Dates</legend>
          <div className="grid gap-3 min-[560px]:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-[13px] text-ink-2">
              Starts
              <input
                type="date"
                value={start}
                min={started ? undefined : today}
                disabled={started || readOnly}
                onChange={(e) => setStart(e.target.value)}
                className={cn(input, "border-line-2 disabled:opacity-60")}
              />
              {started && <span className="text-xs">Already started{savedStart ? ` on ${dateWord(savedStart)}` : ""}, so it stays.</span>}
              {!started && !start && <span className="text-xs">Empty: starts as soon as it&apos;s published.</span>}
            </label>
            <label className="flex flex-col gap-1.5 text-[13px] text-ink-2">
              Ends
              <span className="flex items-center gap-2">
                <input
                  type="date"
                  value={end}
                  min={start && start > today ? start : today}
                  disabled={readOnly}
                  onChange={(e) => setEnd(e.target.value)}
                  aria-invalid={Boolean(dateError)}
                  className={cn(input, dateError ? "border-neg" : "border-line-2", "disabled:opacity-60")}
                />
                {end && !readOnly && !lifetime && (
                  <Button variant="ghost" size="sm" onClick={() => setEnd("")}>
                    No end date
                  </Button>
                )}
              </span>
              {!end && !lifetime && <span className="text-xs">No end date: it runs until you pause it.</span>}
            </label>
          </div>
          {dateError ? (
            <span className="text-xs font-medium text-neg">{dateError}</span>
          ) : (
            !datesDirty && sched.note && <span className={cn("text-xs", sched.tone === "neg" ? "font-medium text-neg" : sched.tone === "warn" ? "font-medium text-warn" : "text-ink-2")}>{sched.note}</span>
          )}
        </fieldset>
        <div>
          <Button variant="primary" onClick={save} loading={busy} disabled={!dirty || belowMin || readOnly || Boolean(dateError)}>
            Save changes
          </Button>
        </div>
      </Card>

      {c.platform === "META" && <AutoPauseCard campaign={c} onSaved={onSaved} />}

      <Card className="flex flex-wrap items-center gap-4 border-neg/30">
        <div className="min-w-[220px] flex-1">
          <div className="font-semibold">Delete campaign</div>
          <div className="text-[13px] text-ink-2">
            {isLive(c)
              ? `Deletes it on ${platformWord(c.platform)} too — its ${setsWord(c)} and ads stop delivering immediately — along with its metrics here.`
              : "Removes the campaign and its metrics from Advertix."}{" "}
            This can’t be undone.
          </div>
        </div>
        <Button variant="danger" icon={<Trash2 size={16} />} onClick={onDelete}>
          Delete campaign
        </Button>
      </Card>
    </div>
  );
}
