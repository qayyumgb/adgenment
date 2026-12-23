"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import toast from "react-hot-toast";
import { useApi } from "@/hooks/useApi";
import { useApiClient, type CommandCreateOffer, type MentionKind } from "@/lib/api";
import { currencySymbol } from "@/lib/money";
import { Button, Dialog, Drawer, Segmented, Skeleton, useConfirm } from "@/components/app/ui";
import { Studio } from "@/components/app/creatives/Studio";
import { AudienceDialog } from "@/components/app/audiences/AudienceDialog";

/**
 * Command V3: make what a command needs and doesn't have yet, with the flow
 * Advertix already has for it, prefilled from the command's words. A creative
 * opens the creative studio in a side panel; an audience opens the audience
 * drafter ("Describe it"); a campaign opens a short new-draft form. Saving
 * hands the new item back to the command, which carries on with it.
 */

export type Created = { id: string; name: string; kind: MentionKind };

export function CreateSheet({
  offer,
  fallbackClientId,
  onClose,
  onCreated,
}: {
  offer: CommandCreateOffer;
  /** The client in scope, when the command didn't say. */
  fallbackClientId: string | null;
  onClose: () => void;
  onCreated: (item: Created) => void;
}) {
  const clientId = offer.clientId ?? fallbackClientId;
  const start = offer.brief ?? offer.name ?? "";
  if (offer.kind === "creative") return <CreativePanel clientId={clientId} prompt={start} onClose={onClose} onCreated={(c) => onCreated({ ...c, kind: "creative" })} />;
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
        onClose={onClose}
        onSaved={(a) => a && onCreated({ ...a, kind: "audience" })}
      />
    );
  return <NewDraftDialog offer={offer} clientId={clientId} onClose={onClose} onCreated={(c) => onCreated({ ...c, kind: "campaign" })} />;
}

/** The creative studio in a side panel (full width on phones). Drafts cost credits, so closing with some asks first. */
function CreativePanel({ clientId, prompt, onClose, onCreated }: { clientId: string | null; prompt: string; onClose: () => void; onCreated: (c: { id: string; name: string }) => void }) {
  const [dirty, setDirty] = useState(false);
  const { confirm, dialog } = useConfirm();
  const close = async () => {
    if (dirty && !(await confirm({ title: "Close the studio?", body: "Drafts you haven't picked are lost.", confirmLabel: "Close", cancelLabel: "Keep working", danger: true }))) return;
    onClose();
  };
  return (
    <Drawer open onClose={() => void close()} title="New creative" sub="Generate drafts, then pick the one this command uses" width={680}>
      <Studio embedded board={null} clientId={clientId} clientName={null} initialPrompt={prompt} onClose={() => void close()} onSaved={() => undefined} onCreated={onCreated} onDirtyChange={setDirty} />
      {dialog}
    </Drawer>
  );
}

const GOALS = [
  { id: "traffic", value: "Traffic", label: "Website visits", hint: "Sends people to your site. Works without any tracking set up." },
  { id: "sales", value: "Conversions", label: "Sales", hint: "Finds people likely to buy. Needs the Meta Pixel recording purchases." },
  { id: "leads", value: "Lead Generation", label: "Leads", hint: "Finds people likely to get in touch. Needs the Meta Pixel on your site." },
  { id: "awareness", value: "Awareness", label: "Awareness", hint: "Reaches as many people as it can for the money." },
] as const;
type GoalId = (typeof GOALS)[number]["id"];

const fieldCls = "h-11 w-full rounded-ctl border border-line-2 bg-surface px-3 text-[15px] text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft";
const labelCls = "flex flex-col gap-1.5 text-sm font-medium";

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A new Meta draft: name, ad account, goal, budget and dates, prefilled from the command. */
function NewDraftDialog({ offer, clientId, onClose, onCreated }: { offer: CommandCreateOffer; clientId: string | null; onClose: () => void; onCreated: (c: { id: string; name: string }) => void }) {
  const api = useApiClient();
  const accountsQ = useApi((c) => c.getAdAccounts(clientId), [clientId], { key: `command-ad-accounts:${clientId ?? "all"}` });
  const accounts = useMemo(() => (accountsQ.data ?? []).filter((a) => a.platform === "META" && a.isActive), [accountsQ.data]);
  const [name, setName] = useState(offer.name ?? "");
  const [accountId, setAccountId] = useState("");
  const [goal, setGoal] = useState<GoalId>(offer.goal ?? "traffic");
  const [budgetType, setBudgetType] = useState<"DAILY" | "LIFETIME">(offer.budgetType ?? "DAILY");
  const [amount, setAmount] = useState(offer.budget ? String(offer.budget) : "");
  const [startDate, setStartDate] = useState(offer.startDate ?? "");
  const [endDate, setEndDate] = useState(offer.endDate ?? "");
  const [busy, setBusy] = useState(false);

  const account = accounts.find((a) => a.id === accountId) ?? accounts[0] ?? null;
  const today = localToday();
  const budget = Number(amount);
  const problem = (() => {
    if (!name.trim()) return "Give the campaign a name.";
    if (!account) return "Connect a Meta ad account first.";
    if (!(budget > 0)) return "Give it a budget.";
    if (budgetType === "DAILY" && account.minDailyBudget && budget < account.minDailyBudget) return `Meta's minimum daily budget for this account is ${currencySymbol(account.currency)}${account.minDailyBudget}.`;
    if (budgetType === "LIFETIME" && !endDate) return "A total budget needs an end date.";
    if (startDate && startDate < today) return "The start date is in the past.";
    if (endDate && endDate < (startDate || today)) return "The end date has to be after the start date.";
    return null;
  })();

  const save = async () => {
    if (problem || !account) return void toast.error(problem ?? "Connect a Meta ad account first.");
    setBusy(true);
    try {
      const c = await api.createCampaign({
        name: name.trim().slice(0, 200),
        platform: "META",
        objective: GOALS.find((g) => g.id === goal)!.value,
        budget,
        budgetType,
        startDate: startDate || null,
        endDate: endDate || null,
        adAccountId: account.id,
      });
      onCreated({ id: c.id, name: c.name });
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
      sub="On Meta. Nothing goes live or spends until it's launched."
      footer={
        <>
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
          There&apos;s no connected Meta ad account{clientId ? " for this client" : ""}.{" "}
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
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="text-sm text-ink-2">
              Ad account: <span className="font-medium text-ink">{account?.accountName}</span>
            </span>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Goal</span>
            <Segmented label="Goal" stretch value={goal} onChange={setGoal} options={GOALS.map((g) => ({ value: g.id, label: g.label }))} />
            <span className="text-sm text-ink-2">{GOALS.find((g) => g.id === goal)!.hint}</span>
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
