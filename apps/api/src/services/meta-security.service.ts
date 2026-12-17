/**
 * Meta's security check on an ad account ("Please authenticate your account",
 * code 31 / subcode 3858385): record it when a write fails, clear it when a
 * write works again (or the user says they've completed Meta's step), and
 * email the owners and media buyers once per episode so someone chases the
 * person who has to do it. The flag lives in the account's metadata (see
 * meta-health.service), so Connections, the alerts inbox and the Review step
 * all read the same thing.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { escapeHtml } from "../lib/email";
import { isMetaAuthCheckpoint } from "../lib/meta-errors";
import { adsManagerUrl, forgetHealth, securityFlag, withSecurityFlag, type MetaHealthReport } from "./meta-health.service";
import { notifyMembers } from "./notifications.service";

const EMPTY_REPORT: MetaHealthReport = { overall: "healthy", checks: [], canSync: true, canPublish: true, readyForBeta: true };

/** Flag the account. True when it wasn't flagged before (a new episode: the team is emailed). */
export async function recordMetaSecurityCheck(adAccountDbId: string): Promise<boolean> {
  const a = await prisma.adAccount.findUnique({
    where: { id: adAccountDbId },
    select: { id: true, workspaceId: true, clientId: true, accountId: true, accountName: true, metadata: true, client: { select: { name: true } } },
  });
  if (!a || securityFlag(a.metadata)) return false;
  const at = new Date().toISOString();
  const stored = (a.metadata && typeof a.metadata === "object" && Array.isArray((a.metadata as { checks?: unknown }).checks) ? a.metadata : EMPTY_REPORT) as unknown as MetaHealthReport;
  await prisma.adAccount.update({
    where: { id: a.id },
    data: { metadata: withSecurityFlag(stored, { at }, a.accountId) as unknown as Prisma.InputJsonValue },
  });
  forgetHealth(a.id);

  const who = `${escapeHtml(a.accountName)}${a.client ? ` (${escapeHtml(a.client.name)})` : ""}`;
  await notifyMembers(
    a.workspaceId,
    (m) => m.role === "OWNER" || m.role === "MEDIA_BUYER",
    "ACCESS",
    {
      key: `${a.id}:security:${at.slice(0, 10)}`,
      clientId: a.clientId,
      line: `Meta · ${who}: Meta has locked creating and editing ads until the person who connected the account confirms it's them. They should open <a href="${adsManagerUrl(a.accountId)}" style="color:#6448f2">the account in Ads Manager</a> and complete "Authenticate your account" (usually a login code or ID check). Ads already running keep running.`,
    },
    `Meta locked changes on ${a.accountName}`,
    "Meta asked for a security check on an ad account, so Advertix can't publish or edit ads on it until it's done:",
    { label: "Open Connections", path: "/connections?filter=attention" }
  ).catch((err) => console.error("[meta-security] email", err instanceof Error ? err.message : err));
  return true;
}

/** Remove the flag. True when there was one. */
export async function clearMetaSecurityCheck(adAccountDbId: string): Promise<boolean> {
  const a = await prisma.adAccount.findUnique({ where: { id: adAccountDbId }, select: { id: true, accountId: true, metadata: true } });
  if (!a || !securityFlag(a.metadata)) return false;
  const report = withSecurityFlag(a.metadata as unknown as MetaHealthReport, null, a.accountId);
  const { securityCheck: _dropped, ...rest } = report as MetaHealthReport & { securityCheck?: unknown };
  const hasError = rest.checks.some((c) => c.status === "error");
  await prisma.adAccount.update({
    where: { id: a.id },
    data: {
      metadata: { ...rest, overall: hasError ? "blocked" : rest.checks.some((c) => c.status === "warning") ? "degraded" : "healthy" } as unknown as Prisma.InputJsonValue,
    },
  });
  forgetHealth(a.id);
  return true;
}

/**
 * After a Meta write on an account: a security-check failure flags it; a
 * success clears an earlier flag. `metadata` (when the caller has the account
 * loaded) saves a read when there's nothing to clear. Never throws.
 */
export async function noteMetaWrite(account: { id: string; metadata?: unknown }, err: unknown | null): Promise<void> {
  try {
    if (err) {
      if (isMetaAuthCheckpoint(err)) await recordMetaSecurityCheck(account.id);
    } else if (account.metadata === undefined || securityFlag(account.metadata)) {
      await clearMetaSecurityCheck(account.id);
    }
  } catch (e) {
    console.error("[meta-security]", e instanceof Error ? e.message : e);
  }
}
