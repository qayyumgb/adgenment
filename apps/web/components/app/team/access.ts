"use client";

import { useEffect } from "react";
import { useApi } from "@/hooks/useApi";
import type { Capability, WorkspaceRole } from "@/lib/api";

/**
 * The signed-in member's role and client access (B6), from `/auth/me`. The
 * API enforces the same rules (lib/access.ts); the UI uses this to disable
 * what a role can't do and say why, instead of failing on click.
 */

export const ROLE_LABEL: Record<WorkspaceRole, string> = { OWNER: "Owner", MEDIA_BUYER: "Media buyer", ANALYST: "Analyst", CLIENT_VIEWER: "Client viewer" };
export const ROLE_SUB: Record<WorkspaceRole, string> = {
  OWNER: "Everything, including team and billing",
  MEDIA_BUYER: "Runs campaigns, creatives, audiences and connections",
  ANALYST: "Sees and exports everything, changes nothing",
  CLIENT_VIEWER: "Read-only, only the clients you pick",
};

const CAPS: Record<WorkspaceRole, Capability[]> = {
  OWNER: ["view", "export", "edit", "connect", "clients", "team", "workspace"],
  MEDIA_BUYER: ["view", "export", "edit", "connect"],
  ANALYST: ["view", "export"],
  CLIENT_VIEWER: ["view", "export"],
};

/** Why a role can't do something, for disabled buttons' tooltips. */
export const cannotReason = (role: WorkspaceRole | null, cap: Capability) =>
  !role
    ? "Loading your access…"
    : cap === "edit"
      ? `${ROLE_LABEL[role]}s can view and export, but not make changes. Ask an owner for Media buyer access.`
      : cap === "connect"
        ? `${ROLE_LABEL[role]}s can't connect ad accounts.`
        : cap === "team"
          ? "Only owners can invite people and change roles."
          : cap === "clients"
            ? "Only owners can set up clients."
            : "Only owners can change this.";

/** Retries of a failed /auth/me, shared by every useAccess on the page. */
const meRetry = { count: 0, last: 0 };

export function useAccess() {
  const me = useApi((c) => c.getMe(), [], { key: "me" });
  const access = me.data?.access ?? null;

  // A failed /auth/me (API waking up, session token not ready yet) used to
  // leave every role-gated button disabled ("Loading your access…") until a
  // reload. Retry a few times with backoff, and again when the tab comes back.
  const failed = Boolean(me.error) && !me.data;
  const { refetch } = me;
  useEffect(() => {
    if (!failed) {
      if (me.data) meRetry.count = 0;
      return;
    }
    let stopped = false;
    let t: number | undefined;
    const retry = async () => {
      if (Date.now() - meRetry.last < 1500) return; // another useAccess just did
      meRetry.last = Date.now();
      meRetry.count += 1;
      await refetch().catch(() => undefined);
    };
    // 1.5 s, 3 s, 6 s, 12 s; stops as soon as one succeeds (this effect is cleaned up).
    const schedule = () => {
      if (stopped || meRetry.count >= 4) return;
      t = window.setTimeout(() => void retry().then(schedule), 1500 * 2 ** meRetry.count);
    };
    schedule();
    const onVisible = () => {
      if (document.visibilityState === "visible") void retry();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(t);
    };
  }, [failed, refetch, me.data]);

  const role = access?.role ?? null;
  return {
    role,
    /** null = all clients. */
    clientIds: access?.clientIds ?? null,
    limited: Boolean(access?.clientIds),
    loading: me.loading,
    can: (cap: Capability) => (role ? CAPS[role].includes(cap) : false),
    why: (cap: Capability) => cannotReason(role, cap),
  };
}
