"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import toast from "react-hot-toast";
import { useUser } from "@clerk/nextjs";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type CommandCreateOffer, type MentionKind, type PlannerStarter } from "@/lib/api";
import { currencySymbol } from "@/lib/money";
import { Button, ButtonLink, Dialog, Segmented, Skeleton, useConfirm } from "@/components/app/ui";
import { Studio } from "@/components/app/creatives/Studio";
import { AudienceDialog } from "@/components/app/audiences/AudienceDialog";
import { useAccess } from "@/components/app/team/access";
import { ChatPanel } from "@/components/app/planner/Chat";
import { PlanPlaceholder, PlanView } from "@/components/app/planner/PlanView";
import { refinements } from "@/components/app/planner/format";
import { usePlanner } from "@/components/app/planner/usePlanner";

/**
 * Make what a command needs, in a modal, with the AI flow Advertix already has
 * for it: a creative in the creative studio, an audience in the audience
 * drafter ("Describe it"), a campaign in the AI Planner (from the Campaigns
 * chip) or a short new-draft form prefilled from the command (when a command
 * asks for a new campaign). Each has "Create manually", which opens that
 * item's own page. Saving hands the new item back to the command.
 */

export type Created = { id: string; name: string; kind: MentionKind; platform?: string | null };

/** Where "Create manually" goes. */
const MANUAL: Record<MentionKind, string> = { campaign: "/campaigns/new", creative: "/creatives?upload=1", audience: "/audiences?create=build" };

export function CreateSheet({
  offer,
  source = "command",
  fallbackClientId,
  onClose,
  onCreated,
}: {
  offer: CommandCreateOffer;
  /** "command": a command asked for it; "pick": "Create new…" under a chip. */
  source?: "command" | "pick";
  /** The client in scope, when the command didn't say. */
  fallbackClientId: string | null;
  onClose: () => void;
  /** One item, or several (a plan can make more than one draft). */
  onCreated: (items: Created[]) => void;
}) {
  const clientId = offer.clientId ?? fallbackClientId;
  const start = offer.brief ?? offer.name ?? "";
  if (offer.kind === "creative") return <CreativePanel clientId={clientId} prompt={start} onClose={onClose} onCreated={(c) => onCreated([{ ...c, kind: "creative" }])} />;
  if (offer.kind === "audience")
    return (
      <AudienceDialog
        open
        initialTab="describe"
        editing={null}
        seedKey={null}
        board={null}
        clientId={clientId}
        initialPrompt={start}
        hideLookalike
        manualHref={MANUAL.audience}
        onClose={onClose}
        onSaved={(a) => a && onCreated([{ ...a, kind: "audience" }])}
      />
    );
  if (source === "pick") return <PlannerModal clientId={clientId} prompt={start} onClose={onClose} onCreated={onCreated} />;
  return <NewDraftDialog offer={offer} clientId={clientId} onClose={onClose} onCreated={(c) => onCreated([{ ...c, kind: "campaign" }])} />;
}

/** The creative studio in a modal (a bottom sheet on phones). Drafts cost credits, so closing with some asks first. */
function CreativePanel({ clientId, prompt, onClose, onCreated }: { clientId: string | null; prompt: string; onClose: () => void; onCreated: (c: { id: string; name: string }) => void }) {
  const [dirty, setDirty] = useState(false);
  const { confirm, dialog } = useConfirm();
  const close = async () => {
    if (dirty && !(await confirm({ title: "Close the studio?", body: "Drafts you haven't picked are lost.", confirmLabel: "Close", cancelLabel: "Keep working", danger: true }))) return;
    onClose();
  };
  return (
    <Dialog
      open
      onClose={() => void close()}
      title="New creative"
      sub="Describe the ad and generate drafts with AI, then pick the one to use"
      width={760}
      footer={
        <>
          <ButtonLink href={MANUAL.creative} variant="ghost" className="mr-auto">
            Create manually
          </ButtonLink>
          <Button variant="secondary" onClick={() => void close()}>
            Cancel
          </Button>
        </>
      }
    >
      <Studio embedded board={null} clientId={clientId} clientName={null} initialPrompt={prompt} onClose={() => void close()} onSaved={() => undefined} onCreated={onCreated} onDirtyChange={setDirty} />
      {dialog}
    </Dialog>
  );
}

/**
 * The AI Planner in a modal: describe the goal, Advertix drafts the
 * campaigns (saved like any plan), "Create campaigns as drafts" makes them,
 * and the Meta and TikTok drafts go into the command.
 */
function PlannerModal({ clientId, prompt, onClose, onCreated }: { clientId: string | null; prompt: string; onClose: () => void; onCreated: (items: Created[]) => void }) {
  const { user } = useUser();
  const access = useAccess();
  const canEdit = access.can("edit");
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useState(prompt);
  const requested = clientId ?? picked;
  const ctx = useApi((c) => c.getPlannerContext(requested), [requested], { key: "planner-context" });
  const planClient = requested ?? ctx.data?.client?.id ?? null;
  const planner = usePlanner({ clientId: planClient });

  const pickClient = (id: string) => {
    if (id === planClient) return;
    if (planner.messages.length) planner.reset();
    setPicked(id);
  };
  const onStarter = (s: PlannerStarter) => {
    if (!clientId && s.clientId !== planClient) {
      if (planner.messages.length) planner.reset();
      setPicked(s.clientId);
    }
    if (s.send) void planner.send(s.brief, { clientId: s.clientId });
    else setDraft(s.brief);
  };
  const made = planner.created?.created ?? [];
  const meta = made.filter((c) => c.platform === "META" || c.platform === "TIKTOK");
  const clientName = ctx.data?.clients.find((c) => c.id === planClient)?.name ?? null;

  return (
    <Dialog
      open
      onClose={onClose}
      title="New campaign"
      sub="Describe the goal. Advertix plans the campaigns with AI and saves them as paused drafts. Plans are kept in AI Planner."
      width={1120}
      footer={
        <>
          <ButtonLink href={MANUAL.campaign} variant="ghost" className="mr-auto">
            Create manually
          </ButtonLink>
          {made.length > 0 && !meta.length && <span className="text-sm text-ink-2">Command works with Meta and TikTok campaigns for now.</span>}
          <Button variant="secondary" onClick={onClose}>
            {made.length ? "Close" : "Cancel"}
          </Button>
          {meta.length > 0 && (
            <Button variant="primary" onClick={() => onCreated(meta.map((c) => ({ id: c.id, name: c.name, kind: "campaign", platform: c.platform })))}>
              {meta.length === 1 ? `Use “${meta[0].name}”` : `Use the ${meta.length} drafts`}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-row flex-wrap items-start gap-4">
        <ChatPanel
          className="h-[min(620px,64vh)] min-h-[440px] min-[900px]:static"
          firstName={user?.firstName ?? null}
          context={ctx.data ?? null}
          contextLoading={ctx.loading}
          messages={planner.messages}
          thinking={planner.thinking}
          chips={planner.plan ? refinements(planner.plan) : []}
          usedChips={planner.used}
          suggestions={planner.suggestions}
          canEdit={canEdit}
          cannotReason={access.why("edit")}
          draft={draft}
          setDraft={setDraft}
          onSend={(t) => void planner.send(t)}
          onChip={(r) => void planner.send(r.message, { chip: r.label })}
          onRetry={planner.retry}
          onStarter={onStarter}
          pickClient={clientId ? null : { value: planClient, onChange: pickClient }}
        />
        <div className="flex min-w-0 flex-[1.2_1_420px] flex-col gap-4">
          {planner.plan && !planner.thinking ? (
            <PlanView
              plan={planner.plan}
              version={planner.version}
              versions={planner.versions}
              onVersion={planner.showVersion}
              created={planner.created}
              creating={planner.creating}
              canEdit={canEdit}
              cannotReason={access.why("edit")}
              onCreate={() => void planner.createDrafts()}
            />
          ) : (
            <PlanPlaceholder thinking={planner.thinking} clientName={clientName} />
          )}
        </div>
      </div>
    </Dialog>
  );
}

/** Goals, and the platforms each publishes on from Advertix (TikTok: Sales and Leads as Smart+, plus Video views). */
const GOALS = [
  { id: "traffic", value: "Traffic", label: "Website visits", hint: "Sends people to your site. Works without any tracking set up.", on: ["META", "TIKTOK"] },
  { id: "sales", value: "Conversions", label: "Sales", hint: "Finds people likely to buy. Needs the pixel (Meta's or TikTok's) recording purchases.", on: ["META", "TIKTOK"] },
  { id: "leads", value: "Lead Generation", label: "Leads", hint: "Finds people likely to get in touch. Needs the pixel (Meta's or TikTok's) on your site.", on: ["META", "TIKTOK"] },
  { id: "awareness", value: "Awareness", label: "Awareness", hint: "Reaches as many people as it can for the money.", on: ["META", "TIKTOK"] },
  { id: "engagement", value: "Engagement", label: "Engagement", hint: "Chats on WhatsApp, Messenger or Instagram, calls, Page likes, or reactions on the ad.", on: ["META"] },
  { id: "video", value: "Video Views", label: "Video views", hint: "Shows the video to people likely to watch it.", on: ["TIKTOK"] },
] as const;
type GoalId = (typeof GOALS)[number]["id"];
/** TikTok's smallest daily budget, for US dollar accounts. */
const TIKTOK_MIN_DAILY_USD = 20;

const fieldCls = "h-11 w-full rounded-ctl border border-line-2 bg-surface px-3 text-[15px] text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft";
const labelCls = "flex flex-col gap-1.5 text-sm font-medium";

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A new Meta or TikTok draft: name, ad account, goal, budget and dates, prefilled from the command. */
function NewDraftDialog({ offer, clientId, onClose, onCreated }: { offer: CommandCreateOffer; clientId: string | null; onClose: () => void; onCreated: (c: { id: string; name: string; platform: string }) => void }) {
  const api = useApiClient();
  const accountsQ = useApi((c) => c.getAdAccounts(clientId), [clientId], { key: `command-ad-accounts:${clientId ?? "all"}` });
  const accounts = useMemo(() => (accountsQ.data ?? []).filter((a) => (a.platform === "META" || a.platform === "TIKTOK") && a.isActive), [accountsQ.data]);
  const both = accounts.some((a) => a.platform === "META") && accounts.some((a) => a.platform === "TIKTOK");
  const [name, setName] = useState(offer.name ?? "");
  const [accountId, setAccountId] = useState("");
  const [goal, setGoal] = useState<GoalId>(offer.goal ?? "traffic");
  const [budgetType, setBudgetType] = useState<"DAILY" | "LIFETIME">(offer.budgetType ?? "DAILY");
  const [amount, setAmount] = useState(offer.budget ? String(offer.budget) : "");
  const [startDate, setStartDate] = useState(offer.startDate ?? "");
  const [endDate, setEndDate] = useState(offer.endDate ?? "");
  const [busy, setBusy] = useState(false);

  const account = accounts.find((a) => a.id === accountId) ?? accounts[0] ?? null;
  const tiktok = account?.platform === "TIKTOK";
  const goals = GOALS.filter((g) => (g.on as readonly string[]).includes(account?.platform ?? "META"));
  // A goal this platform doesn't publish (Engagement on TikTok, Video views on Meta) falls back to Traffic.
  const goalNow = goals.find((g) => g.id === goal) ?? goals[0];
  const today = localToday();
  const budget = Number(amount);
  // Outside USD, TikTok's minimum is about $20 converted: a warning, not a block.
  const tiktokLow = tiktok && budgetType === "DAILY" && (account?.currency ?? "USD").toUpperCase() !== "USD" && !!account?.tiktokMinDaily && budget > 0 && budget < account.tiktokMinDaily;
  const problem = (() => {
    if (!name.trim()) return "Give the campaign a name.";
    if (!account) return "Connect a Meta or TikTok ad account first.";
    if (!(budget > 0)) return "Give it a budget.";
    if (tiktok && budgetType === "DAILY" && (account.currency ?? "USD").toUpperCase() === "USD" && budget < TIKTOK_MIN_DAILY_USD) return `TikTok's smallest daily budget is $${TIKTOK_MIN_DAILY_USD}.`;
    if (!tiktok && budgetType === "DAILY" && account.minDailyBudget && budget < account.minDailyBudget) return `Meta's minimum daily budget for this account is ${currencySymbol(account.currency)}${account.minDailyBudget}.`;
    if (budgetType === "LIFETIME" && !endDate) return "A total budget needs an end date.";
    if (startDate && startDate < today) return "The start date is in the past.";
    if (endDate && endDate < (startDate || today)) return "The end date has to be after the start date.";
    return null;
  })();

  const save = async () => {
    if (problem || !account) return void toast.error(problem ?? "Connect a Meta or TikTok ad account first.");
    setBusy(true);
    try {
      const c = await api.createCampaign({
        name: name.trim().slice(0, 200),
        platform: account.platform,
        objective: goalNow.value,
        budget,
        budgetType,
        startDate: startDate || null,
        endDate: endDate || null,
        adAccountId: account.id,
      });
      onCreated({ id: c.id, name: c.name, platform: account.platform });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't create the draft. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const loading = accountsQ.loading && !accountsQ.data;
  return (
    <Dialog
      open
      onClose={onClose}
      title="New draft campaign"
      sub={`On ${both ? "Meta or TikTok" : tiktok ? "TikTok" : "Meta"}. Nothing goes live or spends until it's launched.`}
      footer={
        <>
          <ButtonLink href={MANUAL.campaign} variant="ghost" className="mr-auto">
            Create manually
          </ButtonLink>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} loading={busy} disabled={loading || !accounts.length}>
            Create draft
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-11" />
          <Skeleton className="h-11" />
          <Skeleton className="h-11" />
        </div>
      ) : accountsQ.error && !accountsQ.data ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-ink-2">
          <span className="flex-1">Couldn&apos;t load your ad accounts.</span>
          <Button size="sm" onClick={() => void accountsQ.refetch()}>
            Try again
          </Button>
        </div>
      ) : !accounts.length ? (
        <p className="m-0 text-sm text-ink-2">
          There&apos;s no connected Meta or TikTok ad account{clientId ? " for this client" : ""}.{" "}
          <Link href="/connections" className="font-semibold text-brand no-underline hover:underline">
            Connect one in Connections
          </Link>
          , then run the command again.
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <label className={labelCls}>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} className={fieldCls} autoFocus={!name} />
          </label>
          {accounts.length > 1 ? (
            <label className={labelCls}>
              Ad account
              <select value={account?.id ?? ""} onChange={(e) => setAccountId(e.target.value)} className={fieldCls}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.accountName}
                    {both ? ` · ${a.platform === "TIKTOK" ? "TikTok" : "Meta"}` : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="text-sm text-ink-2">
              Ad account: <span className="font-medium text-ink">{account?.accountName}</span>
              {tiktok ? " (TikTok)" : " (Meta)"}
            </span>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Goal</span>
            <Segmented label="Goal" stretch value={goalNow.id} onChange={setGoal} options={goals.map((g) => ({ value: g.id, label: g.label }))} />
            <span className="text-sm text-ink-2">{goalNow.hint}</span>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Budget</span>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex h-11 min-w-0 flex-1 items-center rounded-ctl border border-line-2 bg-surface px-3 focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand-soft">
                <span className="text-[15px] text-ink-2">{currencySymbol(account?.currency)}</span>
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
                  inputMode="decimal"
                  aria-label="Budget amount"
                  placeholder="50"
                  className="h-full min-w-0 flex-1 border-0 bg-transparent pl-1 text-[15px] text-ink outline-none"
                />
              </div>
              <Segmented
                label="Budget type"
                value={budgetType}
                onChange={setBudgetType}
                options={[
                  { value: "DAILY", label: "A day" },
                  { value: "LIFETIME", label: "In total" },
                ]}
              />
            </div>
            {tiktokLow && (
              <span className="text-sm font-medium text-warn">
                TikTok&apos;s smallest ad group budget is about {`${currencySymbol(account?.currency)}${/[A-Za-z]$/.test(currencySymbol(account?.currency)) ? " " : ""}${account!.tiktokMinDaily!.toLocaleString()}`} a day (US$20). Advertix puts this budget on the ad group, so TikTok may refuse it when it&apos;s launched.
              </span>
            )}
          </div>
          <div className="grid gap-3 min-[480px]:grid-cols-2">
            <label className={labelCls}>
              Starts
              <input type="date" value={startDate} min={today} onChange={(e) => setStartDate(e.target.value)} className={fieldCls} />
              <span className="text-sm font-normal text-ink-2">{startDate ? "" : "Empty: when it's launched"}</span>
            </label>
            <label className={labelCls}>
              Ends
              <input type="date" value={endDate} min={startDate || today} onChange={(e) => setEndDate(e.target.value)} className={fieldCls} />
              <span className="text-sm font-normal text-ink-2">{endDate ? "" : budgetType === "LIFETIME" ? "Needed for a total budget" : "Empty: keeps running"}</span>
            </label>
          </div>
          <p className="m-0 text-sm text-ink-2">After you save, Advertix carries on with the rest of the command (its creative, audience, launch), and shows you a preview first.</p>
        </div>
      )}
    </Dialog>
  );
}
