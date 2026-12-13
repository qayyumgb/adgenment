/**
 * Start an ad-platform OAuth flow and resolve with its result.
 *
 * Desktop: a popup. It is opened right away (blank) inside the click, then
 * pointed at the platform once our backend returns the dialog URL; opening it
 * only after that request lets Safari and some Chrome setups block it. The
 * platform redirects back to our `/connect/done` page, which messages this
 * window and closes itself.
 *
 * Phones and tablets: the same tab goes to the platform and comes back to
 * /connections (via /connect/done). A mobile "popup" is just a new tab: when
 * Facebook detours through its own pages (Free/Data mode, "Open app"), the
 * person ends up on their feed in that tab with no way back to the
 * permission screen, while Advertix waits in another tab.
 */

const CHANNEL_NAME = "platform-oauth";
const MESSAGE_TYPE = "platform-connect-done";
/** sessionStorage: a same-tab sign-in is under way ({ platform, at }). Read by /connect/done and the Connect dialog. */
export const OAUTH_REDIRECT_KEY = "advertix:oauth-redirect";
/** An attempt older than this is forgotten. */
const REDIRECT_TTL_MS = 30 * 60_000;

export type OAuthPopupResult = {
  success: boolean;
  platform?: string | null;
  error?: string | null;
  /** New accounts waiting to be picked in the Connect dialog (A13). */
  pending?: string | null;
  /** Accounts already in Advertix that got the new token. */
  renewed?: number;
};

type Options = {
  /** Window name passed to window.open — pick something stable per platform. */
  windowName: string;
  /** URL fetcher — returns the OAuth dialog URL to open. */
  getUrl: () => Promise<string>;
  width?: number;
  height?: number;
  /** Expected platform string in the postMessage payload. */
  expectedPlatform?: string;
  /**
   * Stop waiting (another Connect click, the dialog closed, back from the
   * platform via the browser's Back button). Abort with reason "cancel" to
   * also close the popup; any other reason leaves it open (a new attempt
   * with the same window name reuses it).
   */
  signal?: AbortSignal;
};

/** Phones and tablets: touch-first devices, where popups open as tabs. */
export function prefersRedirect(): boolean {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini|IEMobile/i.test(ua)) return true;
  // iPadOS reports itself as a Mac.
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return true;
  return window.matchMedia?.("(pointer: coarse)").matches === true && window.matchMedia?.("(hover: none)").matches === true;
}

function readRedirect(): { platform: string; at: number } | null {
  try {
    const raw = sessionStorage.getItem(OAUTH_REDIRECT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { platform?: unknown; at?: unknown };
    if (typeof v.platform !== "string" || typeof v.at !== "number" || Date.now() - v.at > REDIRECT_TTL_MS) return null;
    return { platform: v.platform, at: v.at };
  } catch {
    return null;
  }
}

export function clearOAuthRedirect(): void {
  try {
    sessionStorage.removeItem(OAUTH_REDIRECT_KEY);
  } catch {
    // storage unavailable
  }
}

/**
 * /connect/done: was this tab sent to the platform by a same-tab sign-in?
 * Consumes the marker, so it's acted on once.
 */
export function takeOAuthRedirect(): boolean {
  const r = readRedirect();
  clearOAuthRedirect();
  return r !== null;
}

/**
 * A same-tab sign-in that left for the platform and never reached
 * /connect/done (Facebook showed the feed, the person pressed Back…), so the
 * Connect dialog can say what to do. Null when there's none.
 */
export function interruptedOAuth(): string | null {
  return readRedirect()?.platform ?? null;
}

export function openOAuthPopup({
  windowName,
  getUrl,
  width = 600,
  height = 720,
  expectedPlatform,
  signal,
}: Options): Promise<OAuthPopupResult> {
  if (signal?.aborted) return Promise.resolve({ success: false, error: "popup_closed" });

  // Open now, while the click still counts as a user gesture; the URL comes after.
  const dualScreenLeft = window.screenLeft ?? window.screenX ?? 0;
  const dualScreenTop = window.screenTop ?? window.screenY ?? 0;
  const screenWidth = window.innerWidth ?? document.documentElement.clientWidth;
  const screenHeight = window.innerHeight ?? document.documentElement.clientHeight;
  const left = dualScreenLeft + (screenWidth - width) / 2;
  const top = dualScreenTop + (screenHeight - height) / 2;
  // A stale same-tab marker would be copied into the popup's sessionStorage.
  clearOAuthRedirect();
  let popup: Window | null = null;
  try {
    popup = window.open("", windowName, `popup=yes,width=${width},height=${height},left=${left},top=${top},scrollbars=yes,resizable=yes`);
  } catch {
    popup = null;
  }
  if (!popup || popup.closed) return Promise.resolve({ success: false, error: "popup_blocked" });
  try {
    // Reused window (a second click): it may still show the platform; only fill a blank one.
    if (popup.location.href === "about:blank") {
      popup.document.title = "Connecting…";
      popup.document.body.style.cssText = "font:14px system-ui,sans-serif;color:#555;display:flex;align-items:center;justify-content:center;height:100vh;margin:0";
      popup.document.body.textContent = "Opening sign-in…";
    }
  } catch {
    // cross-origin (already on the platform): leave it
  }
  const win = popup;

  return new Promise((resolve) => {
    let settled = false;
    let channel: BroadcastChannel | null = null;
    let closedPoller: number | undefined;
    let hardTimeout: number | undefined;

    function cleanup() {
      window.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
      window.clearInterval(closedPoller);
      window.clearTimeout(hardTimeout);
      try {
        channel?.close();
      } catch {
        // ignore
      }
    }

    function settle(result: OAuthPopupResult, closePopup = true) {
      if (settled) return;
      settled = true;
      cleanup();
      if (closePopup) {
        try {
          win.close();
        } catch {
          // ignore
        }
      }
      resolve(result);
    }

    function onAbort() {
      settle({ success: false, error: "popup_closed" }, signal?.reason === "cancel");
    }
    signal?.addEventListener("abort", onAbort);

    function isMatch(data: unknown): data is {
      type: string;
      platform: string | null;
      success: boolean;
      error: string | null;
      pending?: string | null;
      renewed?: number;
    } {
      if (!data || typeof data !== "object") return false;
      const obj = data as { type?: unknown; platform?: unknown };
      if (obj.type !== MESSAGE_TYPE) return false;
      if (expectedPlatform && obj.platform && obj.platform !== expectedPlatform) return false;
      return true;
    }

    function handlePayload(data: unknown) {
      if (!isMatch(data)) return;
      settle({
        success: !!data.success,
        platform: data.platform ?? null,
        error: data.error ?? null,
        pending: data.pending ?? null,
        renewed: Number(data.renewed) || 0,
      });
    }

    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      handlePayload(event.data);
    }

    window.addEventListener("message", onMessage);
    try {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (event) => handlePayload(event.data);
    } catch {
      // BroadcastChannel unavailable — postMessage path still works in
      // browsers where opener is preserved.
    }

    // We cannot trust `popup.closed` while the popup is on the OAuth
    // provider's origin — providers like accounts.google.com set
    // `Cross-Origin-Opener-Policy: same-origin`, which makes the browser
    // block the read and return `true` (with a noisy console warning).
    // Polling would resolve as `popup_closed` before OAuth even starts.
    //
    // Strategy: poll slowly (2s), guard with try/catch, and only resolve
    // after seeing `closed === true` 3 times in a row. By that point any
    // in-flight postMessage / BroadcastChannel signal will have settled
    // the promise first.
    let closedReadings = 0;
    closedPoller = window.setInterval(() => {
      let isClosed = false;
      try {
        isClosed = win.closed;
      } catch {
        return;
      }
      if (!isClosed) {
        closedReadings = 0;
        return;
      }
      closedReadings += 1;
      if (closedReadings >= 3) settle({ success: false, error: "popup_closed" });
    }, 2000);

    // Hard ceiling — if neither message nor close fires, give up after
    // 5 minutes so the promise doesn't leak.
    hardTimeout = window.setTimeout(() => settle({ success: false, error: "popup_timeout" }), 5 * 60 * 1000);

    getUrl().then(
      (url) => {
        if (settled) return;
        try {
          win.location.href = url;
        } catch {
          settle({ success: false, error: "popup_blocked" });
        }
      },
      (err) => settle({ success: false, error: err instanceof Error ? err.message : "Could not start connect" })
    );
  });
}

/**
 * Same-tab sign-in: go to the platform; /connect/done brings the person back
 * to /connections with the result. Resolves only if it fails to start or is
 * aborted (e.g. the page comes back from the browser's back-forward cache).
 */
function startOAuthRedirect(platform: string, getUrl: () => Promise<string>, signal?: AbortSignal): Promise<OAuthPopupResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ success: false, error: "popup_closed" });
    signal?.addEventListener("abort", () => resolve({ success: false, error: "popup_closed" }), { once: true });
    getUrl().then(
      (url) => {
        if (signal?.aborted) return;
        try {
          sessionStorage.setItem(OAUTH_REDIRECT_KEY, JSON.stringify({ platform, at: Date.now() }));
        } catch {
          // Without storage /connect/done still offers "Continue to Connections".
        }
        window.location.assign(url);
      },
      (err) => resolve({ success: false, error: err instanceof Error ? err.message : "Could not start connect" })
    );
  });
}

export type OAuthPlatform = "meta" | "google" | "tiktok" | "linkedin";
const LABEL: Record<OAuthPlatform, string> = { meta: "Meta", google: "Google", tiktok: "TikTok", linkedin: "LinkedIn" };

/**
 * Start a platform's OAuth (via our same-origin `/api/<platform>/connect`
 * proxy, which returns the dialog URL): a popup on desktop, the same tab on
 * phones and tablets.
 */
export function openPlatformOAuthPopup(platform: OAuthPlatform, opts: { signal?: AbortSignal } = {}): Promise<OAuthPopupResult> {
  const getUrl = async () => {
    const res = await fetch(`/api/${platform}/connect`, { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.url) throw new Error(data?.error ?? `Could not start ${LABEL[platform]} connect`);
    return data.url as string;
  };
  if (prefersRedirect()) return startOAuthRedirect(platform, getUrl, opts.signal);
  return openOAuthPopup({ windowName: `advertix_${platform}_connect`, expectedPlatform: platform, getUrl, signal: opts.signal });
}
