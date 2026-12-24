"use client";

import { useState } from "react";
import { Check, ChevronDown, Layers, Search } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { cn } from "@/lib/cn";
import { Menu, useInSheet } from "@/components/app/ui";
import { useClientScope } from "@/components/app/shell/ClientContext";

/**
 * Which client the command is for, in the Command box's chip row. The same
 * choice as the client switcher in the top bar (switching here switches
 * there), so the suggestions, chip lists and recent commands follow it.
 * Hidden with one client or none; members limited to some clients don't get
 * "All clients".
 */
export function ClientChip({ disabled = false, disabledWhy, onSwitch }: { disabled?: boolean; disabledWhy?: string; onSwitch: (id: string | null) => void }) {
  const { clients, client, clientId, hasMultiple } = useClientScope();
  const me = useApi((api) => api.getMe(), [], { key: "me" });
  if (!hasMultiple) return null;
  const limited = Boolean(me.data?.access?.clientIds);
  const name = client?.name ?? "All clients";
  return (
    <Menu
      width={300}
      sheet="Client"
      trigger={(p) => (
        <button
          {...p}
          type="button"
          disabled={disabled}
          title={disabled ? disabledWhy : undefined}
          aria-label={`Client: ${name}. Change client`}
          className={cn(
            "flex h-8 max-w-[220px] items-center gap-1.5 whitespace-nowrap rounded-full border border-line-2 bg-surface-2 pl-1 pr-2.5 text-[13px] font-semibold text-ink transition-colors hover:border-brand disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-line-2",
            p.className
          )}
        >
          <Mark short={client?.short ?? null} />
          <span className="min-w-0 truncate">{name}</span>
          <ChevronDown size={13} className="flex-none text-ink-3" aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <ClientList
          clients={clients}
          clientId={clientId}
          showAll={!limited}
          onPick={(id) => {
            close();
            if (id !== clientId) onSwitch(id);
          }}
        />
      )}
    </Menu>
  );
}

function Mark({ short }: { short: string | null }) {
  return (
    <span className="flex h-6 w-6 flex-none items-center justify-center rounded-full bg-surface-3 text-[9px] font-semibold text-ink-2" aria-hidden="true">
      {short ?? <Layers size={13} />}
    </span>
  );
}

function ClientList({
  clients,
  clientId,
  showAll,
  onPick,
}: {
  clients: ReturnType<typeof useClientScope>["clients"];
  clientId: string | null;
  showAll: boolean;
  onPick: (id: string | null) => void;
}) {
  const [q, setQ] = useState("");
  const sheet = useInSheet();
  const needle = q.trim().toLowerCase();
  const shown = needle ? clients.filter((c) => c.name.toLowerCase().includes(needle)) : clients;
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const rows = [
    ...(showAll && !needle ? [{ id: null as string | null, short: null as string | null, name: "All clients", sub: plural(clients.length, "client") }] : []),
    ...shown.map((c) => ({ id: c.id as string | null, short: c.short as string | null, name: c.name, sub: plural(c.campaignCount, "campaign") })),
  ];
  return (
    <div className="flex flex-col">
      {clients.length > 6 && (
        <label className={cn("mb-1 flex items-center gap-2 rounded-ctl border border-line-2 bg-surface px-2.5 focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand-soft", sheet ? "sticky top-0 z-[1] h-11" : "h-9")}>
          <Search size={15} className="flex-none text-ink-3" aria-hidden="true" />
          <span className="sr-only">Search clients</span>
          <input
            autoFocus={!sheet}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search clients"
            className={cn("h-full min-w-0 flex-1 border-0 bg-transparent text-ink outline-none placeholder:text-ink-3", sheet ? "text-base" : "text-[13px]")}
          />
        </label>
      )}
      <div className={sheet ? "" : "max-h-[300px] overflow-y-auto"} role="menu" aria-label="Clients">
        {!rows.length && <p className="m-0 px-2.5 py-2.5 text-[13px] text-ink-2">No client matches “{q.trim()}”.</p>}
        {rows.map((r) => {
          const on = r.id === clientId;
          return (
            <button
              key={r.id ?? "all"}
              type="button"
              role="menuitemradio"
              aria-checked={on}
              onClick={() => onPick(r.id)}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-ctl px-2.5 text-left text-ink hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none",
                sheet ? "min-h-[56px] gap-3 py-2" : "min-h-[40px] py-1.5",
                on && !sheet && "bg-brand-soft hover:bg-brand-soft"
              )}
            >
              <Mark short={r.short} />
              <span className={cn("flex min-w-0 flex-1 flex-col", sheet ? "gap-0.5 leading-snug" : "leading-tight")}>
                <span className={cn("truncate font-medium", sheet ? "text-[15px]" : "text-[13px]")}>{r.name}</span>
                <span className={cn("truncate text-ink-3", sheet ? "text-[13px]" : "text-xs")}>{r.sub}</span>
              </span>
              {on && <Check size={sheet ? 18 : 15} strokeWidth={2.5} className={cn("flex-none", sheet ? "text-brand" : "text-brand-ink")} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
