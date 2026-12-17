/**
 * Meta connection health check. Runs after OAuth (and on demand) to detect
 * every blocking state up front — expired token, missing permissions, no ad
 * account, disabled/unsettled account, no payment method, our pending App
 * Review — so beta users get plain-English guidance instead of a cryptic
 * failure mid-flow. All checks are read-only and work at our current access
 * tier.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { metaTokenProblem } from "../lib/meta-errors";
import { metaService } from "./meta.service";

export interface HealthCheck {
  status: "ok" | "warning" | "error";
  code: string;
  title: string;
  message: string;
  action: string;
  actionUrl?: string;
  blocking: boolean;
}

export interface MetaHealthReport {
  overall: "healthy" | "degraded" | "blocked";
  checks: HealthCheck[];
  canSync: boolean;
  canPublish: boolean;
  readyForBeta: boolean;
}

// ads_management covers reads (campaigns, insights) too; ads_read isn't requested any more.
const REQUIRED_PERMISSIONS = [
  "ads_management",
  "business_management",
] as const;

const ADS_MANAGER_URL = "https://business.facebook.com/adsmanager";
const BUSINESS_URL = "https://business.facebook.com";
const RECONNECT_URL = "/connections";

/**
 * Whether our Meta app is still waiting on Marketing API Standard Access.
 *
 * This used to be hardcoded `true`, which pinned every connection at
 * "degraded" and `canPublish: false` forever — even after Meta approved the
 * app — so the wizard permanently showed an amber "publishing not available"
 * banner over a flow that actually worked. Now the app is registered, the
 * default is approved; set `META_APP_REVIEW_PENDING=true` to bring the notice
 * back (e.g. for a second app still under review).
 */
const APP_REVIEW_PENDING =
  (process.env.META_APP_REVIEW_PENDING ?? "").toLowerCase() === "true";

function metaCodeOf(err: unknown): number | undefined {
  return err instanceof Error
    ? (err as Error & { metaCode?: number }).metaCode
    : undefined;
}

/** Advertix removed in Facebook settings → Business Integrations (Meta 190/458): this token never works again. */
const APP_REMOVED_CHECK: HealthCheck = {
  status: "error",
  code: "APP_REMOVED",
  title: "Removed on Facebook",
  message:
    "Advertix was removed from this Facebook account's Business Integrations, so it can't read or manage these ads any more. Your campaigns and results are kept. Reconnect Meta to pick up where it left off.",
  action: "Reconnect Meta",
  actionUrl: RECONNECT_URL,
  blocking: true,
};
const TOKEN_EXPIRED_CHECK: HealthCheck = {
  status: "error",
  code: "TOKEN_EXPIRED",
  title: "Meta session expired",
  message: "Your Meta login session has expired.",
  action: "Reconnect Meta Account",
  actionUrl: RECONNECT_URL,
  blocking: true,
};

class MetaHealthService {
  /**
   * Run all checks for a connected Meta ad account.
   * @param token  decrypted access token
   * @param adAccountId  Meta numeric account id (without the `act_` prefix)
   */
  async runAllChecks(
    token: string,
    adAccountId: string
  ): Promise<MetaHealthReport> {
    const checks: HealthCheck[] = [];
    // App Review is OUR limitation — surfaced only while it actually applies,
    // never blocking. `pushAppReview` is a no-op once the app is approved.
    const appReviewCheck: HealthCheck = {
      status: "warning",
      code: "PENDING_APP_REVIEW",
      title: "Meta App Review in progress",
      message:
        "Advertix is awaiting Meta's approval to publish ads on your behalf. You can sync and view existing campaigns now. Publishing new ads will be available once approved (usually 5–14 days).",
      action: "Learn what's available now",
      blocking: false,
    };
    const pushAppReview = () => {
      if (APP_REVIEW_PENDING) checks.push(appReviewCheck);
    };

    // ── CHECK 1 — Token valid ──────────────────────────────────────────────
    try {
      await metaService.getMe(token);
    } catch (err) {
      checks.push(metaTokenProblem(err) === "APP_REMOVED" ? APP_REMOVED_CHECK : this.tokenError(metaCodeOf(err)));
      pushAppReview();
      return this.report(checks, { syncTestPassed: false });
    }

    // ── CHECK 2 — Required permissions ─────────────────────────────────────
    try {
      const perms = await metaService.getPermissions(token);
      const granted = new Set(
        perms.filter((p) => p.status === "granted").map((p) => p.permission)
      );
      for (const perm of REQUIRED_PERMISSIONS) {
        if (!granted.has(perm)) {
          checks.push({
            status: "error",
            code: `MISSING_PERMISSION_${perm.toUpperCase()}`,
            title: `Missing permission: ${perm}`,
            message: `Advertix needs the '${perm}' permission to manage your ads. Please reconnect and make sure to approve all requested permissions.`,
            action: "Reconnect Meta with all permissions",
            actionUrl: RECONNECT_URL,
            blocking: true,
          });
        }
      }
    } catch {
      // Non-fatal — if the permissions edge is unavailable, downstream calls
      // will surface the real problem.
    }

    // ── CHECK 3 — Ad account exists ────────────────────────────────────────
    let accountStatus: number | null = null;
    try {
      const accounts = await metaService.getAdAccounts(token);
      const match = accounts.find((a) => {
        const raw = a.id.startsWith("act_") ? a.id.slice(4) : a.id;
        return raw === adAccountId;
      });
      if (!match) {
        // The list came back but this account isn't in it (or list is empty).
        if (accounts.length === 0) {
          checks.push({
            status: "error",
            code: "NO_AD_ACCOUNT",
            title: "No Meta ad account found",
            message:
              "You don't have a Meta ad account yet. You need one to run ads through Advertix.",
            action: "Create a Meta Ad Account",
            actionUrl: ADS_MANAGER_URL,
            blocking: true,
          });
          pushAppReview();
          return this.report(checks, { syncTestPassed: false });
        }
      } else {
        accountStatus = match.accountStatus;
      }
    } catch {
      // Treat an ad-account read failure like a sync problem below.
    }

    // ── CHECK 4 — Ad account status ────────────────────────────────────────
    if (accountStatus !== null) {
      const statusCheck = this.accountStatusCheck(accountStatus);
      if (statusCheck) checks.push(statusCheck);
    }

    // ── CHECK 5 — Payment method ───────────────────────────────────────────
    try {
      const funding = await metaService.getFundingSource(token, adAccountId);
      if (!funding.hasFunding && !funding.isPrepay) {
        checks.push({
          status: "warning",
          code: "NO_PAYMENT_METHOD",
          title: "No payment method on Meta account",
          message:
            "Your Meta ad account doesn't have a payment method. You can sync existing campaigns but won't be able to run new ads until you add one.",
          action: "Add a payment method in Meta Ads Manager",
          actionUrl: ADS_MANAGER_URL,
          blocking: false,
        });
      }
    } catch {
      // best-effort — funding read can fail without blocking the whole report
    }

    // ── CHECK 6 — Meta Pixel ───────────────────────────────────────────────
    // Not blocking: Traffic / Awareness / Engagement campaigns publish fine
    // without one. But Sales and Leads can't, so surfacing it here means the
    // user finds out on the Settings page instead of at the publish step.
    try {
      const pixels = await metaService.getPixels(token, adAccountId);
      // Links that land on this ad account (and, when there is one, its pixel)
      // in Events Manager, not on whichever account Meta last showed.
      const act = adAccountId.replace(/^act_/, "");
      const eventsManager = `https://business.facebook.com/events_manager2/overview?act=${encodeURIComponent(act)}`;
      if (pixels.length === 0) {
        checks.push({
          status: "warning",
          code: "NO_PIXEL",
          title: "No Meta Pixel on this ad account",
          message:
            "Traffic, Awareness and Engagement campaigns work without a pixel. Sales and Lead campaigns need one — it's how Meta learns who converts.",
          action: "Create a pixel in Meta Events Manager",
          actionUrl: eventsManager,
          blocking: false,
        });
      } else if (pixels.every((p) => p.lastFiredTime === null)) {
        const pixel = pixels[0];
        checks.push({
          status: "warning",
          code: "PIXEL_NEVER_FIRED",
          title: "Your Meta Pixel hasn't received any events",
          message: `${pixels.length === 1 ? `“${pixel.name}”` : "Your pixel"} is connected but has never fired. It does once a web page with its code is opened, so it usually isn't installed on your website yet. Sales and Lead campaigns will barely deliver until it is.`,
          action: pixels.length === 1 ? `Open “${pixel.name}” in Events Manager` : "Finish pixel setup in Meta Events Manager",
          actionUrl:
            pixels.length === 1
              ? `https://business.facebook.com/events_manager2/list/pixel/${encodeURIComponent(pixel.id)}/overview?act=${encodeURIComponent(act)}`
              : eventsManager,
          blocking: false,
        });
      }
    } catch {
      // best-effort — a pixel read failure shouldn't fail the whole report
    }

    // ── CHECK 7 — App Review (our limitation, when it applies) ─────────────
    pushAppReview();

    // ── CHECK 8 — Sync test ────────────────────────────────────────────────
    let syncTestPassed = false;
    try {
      await metaService.testReadCampaigns(token, adAccountId);
      syncTestPassed = true;
    } catch {
      checks.push({
        status: "error",
        code: "SYNC_FAILED",
        title: "Couldn't read your campaigns",
        message:
          "We connected to Meta but couldn't read your campaigns. This may be a temporary Meta issue.",
        action: "Try syncing again in a few minutes",
        blocking: false,
      });
    }

    return this.report(checks, { syncTestPassed });
  }

  private tokenError(code: number | undefined): HealthCheck {
    if (code === 190) return TOKEN_EXPIRED_CHECK;
    if (code === 200) {
      return {
        status: "error",
        code: "PERMISSION_DENIED",
        title: "Missing Meta permissions",
        message:
          "Advertix doesn't have permission to access your Meta account. This usually happens when not all permissions were granted during login.",
        action: "Reconnect and allow all permissions",
        actionUrl: RECONNECT_URL,
        blocking: true,
      };
    }
    return {
      status: "error",
      code: "TOKEN_INVALID",
      title: "Meta connection failed",
      message:
        "We couldn't verify your Meta connection. Please try reconnecting.",
      action: "Reconnect Meta",
      actionUrl: RECONNECT_URL,
      blocking: true,
    };
  }

  private accountStatusCheck(status: number): HealthCheck | null {
    switch (status) {
      case 1:
        return null; // active
      case 2:
        return {
          status: "error",
          code: "ACCOUNT_DISABLED",
          title: "Meta ad account is disabled",
          message:
            "Your Meta ad account has been disabled by Facebook. This is usually due to a policy violation or suspicious activity.",
          action: "Appeal in Meta Business Manager",
          actionUrl: BUSINESS_URL,
          blocking: true,
        };
      case 3:
        return {
          status: "error",
          code: "ACCOUNT_UNSETTLED",
          title: "Meta ad account has unpaid balance",
          message:
            "Your Meta ad account has an outstanding balance. Pay it in Ads Manager to continue running ads.",
          action: "Pay balance in Meta Ads Manager",
          actionUrl: ADS_MANAGER_URL,
          blocking: true,
        };
      case 7:
        return {
          status: "warning",
          code: "ACCOUNT_UNDER_REVIEW",
          title: "Meta ad account under review",
          message:
            "Your Meta ad account is being reviewed by Facebook. This usually takes 1–2 business days.",
          action: "Check Meta Business Manager for updates",
          actionUrl: BUSINESS_URL,
          blocking: false,
        };
      case 8:
        return {
          status: "warning",
          code: "PENDING_SETTLEMENT",
          title: "Meta account pending settlement",
          message:
            "Your account is pending payment settlement. Ads may be limited.",
          action: "Check payment settings",
          actionUrl: ADS_MANAGER_URL,
          blocking: false,
        };
      case 9:
        return {
          status: "warning",
          code: "GRACE_PERIOD",
          title: "Meta account in grace period",
          message:
            "Your Meta account has a payment issue but is still active for now. Update your payment method to avoid interruption.",
          action: "Update payment method",
          actionUrl: BUSINESS_URL,
          blocking: false,
        };
      default:
        return {
          status: "warning",
          code: "ACCOUNT_STATUS_UNKNOWN",
          title: "Meta ad account isn't fully active",
          message: `Your Meta ad account is in an unexpected state (status ${status}). Some actions may be limited.`,
          action: "Review your account in Meta Business Manager",
          actionUrl: BUSINESS_URL,
          blocking: false,
        };
    }
  }

  private report(
    checks: HealthCheck[],
    opts: { syncTestPassed: boolean }
  ): MetaHealthReport {
    const hasBlocking = checks.some((c) => c.blocking);
    const hasWarning = checks.some((c) => c.status === "warning");
    const overall: MetaHealthReport["overall"] = hasBlocking
      ? "blocked"
      : hasWarning
        ? "degraded"
        : "healthy";

    // canSync: no blocking errors on the connection/account checks AND we could
    // actually read campaigns.
    const canSync = !hasBlocking && opts.syncTestPassed;
    // canPublish: requires sync to work AND no pending App Review. The review
    // check is only pushed when META_APP_REVIEW_PENDING is set, so with the app
    // approved this reduces to canSync.
    const hasPendingAppReview = checks.some(
      (c) => c.code === "PENDING_APP_REVIEW"
    );
    const canPublish = canSync && !hasPendingAppReview;

    return {
      overall,
      checks,
      canSync,
      canPublish,
      readyForBeta: !hasBlocking,
    };
  }
}

export const metaHealthService = new MetaHealthService();

// 5-minute in-memory cache, keyed by our AdAccount id. Health checks make
// several Meta calls, so we don't re-run them on every page load. Cleared on
// restart (acceptable — it's a freshness cache, not a source of truth).
const HEALTH_CACHE_MS = 5 * 60 * 1000;
const healthCache = new Map<string, { report: MetaHealthReport; expires: number }>();

/** Drop an account's cached report, so the next read reflects what was just stored. */
export function forgetHealth(accountDbId: string): void {
  healthCache.delete(accountDbId);
}

/* ── Meta security check ("Please authenticate your account") ────────────── */
// Meta locks creating and editing ads on an account when it suspects someone
// else got in (code 31 / subcode 3858385). Nothing in the Graph API reports
// the lock, so Advertix only learns of it when a write fails. That failure is
// saved as `securityCheck` in the account's metadata, next to the stored
// report, and shown as a check of its own until a write on the account works
// again or the user says they've completed Meta's step.

export const SECURITY_CHECK_CODE = "META_SECURITY_CHECK";
export type SecurityFlag = { at: string };

/** The saved security-check flag on an account's metadata, or null. */
export function securityFlag(metadata: unknown): SecurityFlag | null {
  const f = (metadata as { securityCheck?: unknown } | null)?.securityCheck;
  return f && typeof f === "object" && typeof (f as SecurityFlag).at === "string" ? (f as SecurityFlag) : null;
}

/** Meta Ads Manager on this ad account ("act_123" or "123"). */
export function adsManagerUrl(adAccountId: string): string {
  return `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(adAccountId.replace(/^act_/, ""))}`;
}

function securityCheckItem(adAccountId: string): HealthCheck {
  return {
    status: "error",
    code: SECURITY_CHECK_CODE,
    title: "Meta security check: confirm it's you",
    message:
      "Meta has locked creating and editing ads on this account until someone confirms it's really them. The person who connected it should open it in Ads Manager and complete \"Authenticate your account\" (usually a login code or ID check). Ads already running keep running, and syncing still works.",
    action: "Open Ads Manager",
    actionUrl: adsManagerUrl(adAccountId),
    // Reads still work, so this doesn't stop syncing; it stops publishing.
    blocking: false,
  };
}

/** The report with the security check added (first) when the account is flagged. */
export function withSecurityFlag(report: MetaHealthReport, flag: SecurityFlag | null, adAccountId: string): MetaHealthReport & { securityCheck?: SecurityFlag } {
  const rest = report.checks.filter((c) => c.code !== SECURITY_CHECK_CODE);
  if (!flag) return { ...report, checks: rest };
  return { ...report, overall: "blocked", canPublish: false, checks: [securityCheckItem(adAccountId), ...rest], securityCheck: flag };
}

/**
 * Run (or reuse a cached) health report for one of the workspace's AdAccounts,
 * persisting the latest report on the row. `force` bypasses the cache.
 */
export async function healthForAdAccount(
  accountDbId: string,
  force: boolean
): Promise<MetaHealthReport> {
  // Meta only: never send another platform's token to Meta.
  const account = await prisma.adAccount.findFirst({ where: { id: accountDbId, platform: "META" } });
  if (!account) throw Object.assign(new Error("AD_ACCOUNT_NOT_FOUND"), { status: 404 });

  if (!force) {
    const cached = healthCache.get(accountDbId);
    if (cached && cached.expires > Date.now()) return cached.report;
  }

  const token = metaService.decryptToken(account.accessToken);
  // A fresh check can't see Meta's security lock, so keep the saved one.
  const report = withSecurityFlag(await metaHealthService.runAllChecks(token, account.accountId), securityFlag(account.metadata), account.accountId);

  healthCache.set(accountDbId, {
    report,
    expires: Date.now() + HEALTH_CACHE_MS,
  });
  await prisma.adAccount
    .update({
      where: { id: accountDbId },
      data: {
        metadata: report as unknown as Prisma.InputJsonValue,
        lastHealthCheck: new Date(),
        accountStatus:
          report.checks.find((c) => c.code === "ACCOUNT_DISABLED")
            ? 2
            : account.accountStatus,
      },
    })
    .catch(() => undefined);

  return report;
}

/* ── Lost access (Advertix removed on Facebook, or a dead token) ──────────── */

/** The stored report says Meta access is gone for good (removed on Facebook). Such accounts aren't auto-synced. */
export function metaAppRemoved(metadata: unknown): boolean {
  const checks = (metadata as { checks?: { code?: string }[] } | null)?.checks;
  return Array.isArray(checks) && checks.some((c) => c?.code === "APP_REMOVED");
}

/**
 * Meta answered 190 for this token: save it on every account of the workspace
 * that uses the same token (one sign-in stores one token on all the accounts it
 * added), so Connections shows "Removed on Facebook" / "expired" with Reconnect
 * straight away. Data is kept; reconnecting gives a new token and a fresh check.
 */
export async function recordMetaAccessLost(workspaceId: string, encryptedToken: string, kind: "APP_REMOVED" | "TOKEN_EXPIRED"): Promise<void> {
  const report: MetaHealthReport = { overall: "blocked", checks: [kind === "APP_REMOVED" ? APP_REMOVED_CHECK : TOKEN_EXPIRED_CHECK], canSync: false, canPublish: false, readyForBeta: false };
  const rows = await prisma.adAccount.findMany({ where: { workspaceId, platform: "META", accessToken: encryptedToken }, select: { id: true } });
  if (!rows.length) return;
  const expires = Date.now() + HEALTH_CACHE_MS;
  for (const r of rows) healthCache.set(r.id, { report, expires });
  await prisma.adAccount.updateMany({
    where: { id: { in: rows.map((r) => r.id) } },
    data: { metadata: report as unknown as Prisma.InputJsonValue, lastHealthCheck: new Date() },
  });
}

/**
 * Page-load check (Connections, the sidebar's account list): is each Meta
 * token of the workspace still accepted? One cheap /me call per distinct token,
 * at most every 10 minutes per workspace; calls arriving meanwhile share it.
 * Callers wait at most `waitMs`, so a slow Meta never holds a page up; a check
 * that takes longer still saves its result for the next load.
 */
const ACCESS_CHECK_MS = 10 * 60_000;
const accessChecks = new Map<string, { at: number; run: Promise<void> }>();

export function checkMetaAccess(workspaceId: string, waitMs = 2500): Promise<void> {
  let entry = accessChecks.get(workspaceId);
  if (!entry || Date.now() - entry.at > ACCESS_CHECK_MS) {
    const run = (async () => {
      const accounts = await prisma.adAccount.findMany({ where: { workspaceId, platform: "META", archivedAt: null }, select: { accessToken: true, metadata: true, platformUserId: true } });
      // Accounts already flagged (removed or expired) need a reconnect, not another call.
      const live = accounts.filter((a) => !((a.metadata as { checks?: { code?: string }[] } | null)?.checks ?? []).some((c) => c?.code === "APP_REMOVED" || c?.code === "TOKEN_EXPIRED"));
      const tokens = [...new Set(live.map((a) => a.accessToken))];
      const unnamed = new Set(live.filter((a) => !a.platformUserId).map((a) => a.accessToken));
      await Promise.all(
        tokens.map(async (enc) => {
          try {
            const me = await metaService.getMe(metaService.decryptToken(enc));
            // Connections made before platformUserId existed: fill it in, so the deauthorize callback can find them.
            if (unnamed.has(enc) && me.id) await prisma.adAccount.updateMany({ where: { workspaceId, platform: "META", accessToken: enc, platformUserId: null }, data: { platformUserId: me.id } });
          } catch (err) {
            const kind = metaTokenProblem(err);
            if (kind) await recordMetaAccessLost(workspaceId, enc, kind);
          }
        })
      );
    })().catch((err) => console.warn("[meta-access] check failed:", err instanceof Error ? err.message : err));
    entry = { at: Date.now(), run };
    accessChecks.set(workspaceId, entry);
  }
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([entry.run, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]).finally(() => clearTimeout(timer));
}

/**
 * Meta's deauthorize callback: someone removed Advertix in Facebook settings
 * (Business Integrations / Apps and websites). Finds every Meta account their
 * sign-in connected, in any workspace, and flags it like a failed sync would.
 *
 * Each token is checked with Meta first, and flagged only when Meta refuses it
 * (or can't be reached). So a late or replayed callback never marks a
 * connection the person has since renewed: the new token still works.
 */
export async function handleMetaDeauthorize(metaUserId: string): Promise<{ accounts: number; flagged: number }> {
  const accounts = await prisma.adAccount.findMany({ where: { platform: "META", platformUserId: metaUserId, archivedAt: null }, select: { workspaceId: true, accessToken: true, metadata: true } });
  // Pending pickers from that sign-in can't be used any more.
  await prisma.pendingConnection.deleteMany({ where: { platform: "META", platformUserId: metaUserId } });
  const groups = new Map<string, { workspaceId: string; accessToken: string }>();
  for (const a of accounts) if (!metaAppRemoved(a.metadata)) groups.set(`${a.workspaceId}:${a.accessToken}`, a);
  let flagged = 0;
  for (const g of groups.values()) {
    let kind: "APP_REMOVED" | "TOKEN_EXPIRED" | null = "APP_REMOVED";
    try {
      await metaService.getMe(metaService.decryptToken(g.accessToken));
      kind = null; // still works: renewed since, or the callback is stale
    } catch (err) {
      // Meta's own answer when it gives one; a network failure still trusts the signed callback.
      kind = metaTokenProblem(err) ?? (err instanceof Error && "metaCode" in err ? null : "APP_REMOVED");
    }
    if (!kind) continue;
    await recordMetaAccessLost(g.workspaceId, g.accessToken, kind);
    flagged += 1;
  }
  return { accounts: accounts.length, flagged };
}
