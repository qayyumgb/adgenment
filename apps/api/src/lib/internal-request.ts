/**
 * Run an API request inside the server, as a given user, through the normal
 * /api router: the same role check, client limits, plan gate, approval gate,
 * route code, platform push and change log as a request from the browser.
 *
 * Used by Approvals (replaying a held change once an owner approves it) and
 * by Advertix Command (running each confirmed action). Nothing here is
 * reachable over HTTP: the caller has already authenticated the user.
 */

import type { Request, Response, Router } from "express";
import type { User } from "@prisma/client";

let apiRouter: Router | null = null;

/** The /api router (routes/index.ts registers it once at start-up). */
export function registerApiRouter(router: Router) {
  apiRouter = router;
}

export type InternalResult = { status: number; body: unknown };

export function internalRequest(opts: {
  method: string;
  /** Path under /api, e.g. `/campaigns/abc/launch`. */
  path: string;
  body?: unknown;
  user: User;
  /** Extra request fields, e.g. `approvalReplay` to skip the approval gate. */
  extra?: Record<string, unknown>;
}): Promise<InternalResult> {
  const router = apiRouter;
  if (!router) return Promise.resolve({ status: 503, body: { error: "Advertix is starting up. Try again in a moment." } });
  return new Promise((resolve) => {
    let code = 200;
    let settled = false;
    const done = (body: unknown) => {
      if (settled) return;
      settled = true;
      resolve({ status: code, body });
    };
    const req = {
      method: opts.method,
      url: opts.path,
      originalUrl: `/api${opts.path}`,
      baseUrl: "",
      // roleGuard only runs when a bearer header is present; with it, the
      // user's current role and client limits are checked again (the token
      // itself isn't read: requireAuth sees dbUserId already set).
      headers: { authorization: "Bearer internal-request" },
      query: {},
      params: {},
      body: (opts.body ?? {}) as unknown,
      dbUserId: opts.user.id,
      user: opts.user,
      get: () => undefined,
      header: () => undefined,
      ...opts.extra,
    } as unknown as Request;
    Object.defineProperty(req, "path", { get: () => String((req as { url: string }).url).split("?")[0] });
    const res = {
      statusCode: 200,
      headersSent: false,
      locals: {},
      status(c: number) {
        code = c;
        (res as unknown as { statusCode: number }).statusCode = c;
        return res;
      },
      json: done,
      send: done,
      end: () => done(null),
      set: () => res,
      header: () => res,
      type: () => res,
      setHeader: () => undefined,
      getHeader: () => undefined,
    } as unknown as Response;
    router(req, res, (err?: unknown) => {
      if (err) {
        const e = err as { status?: number; statusCode?: number; message?: string };
        code = e.status ?? e.statusCode ?? 500;
        done({ error: e.message || "The change failed." });
      } else {
        code = 404;
        done({ error: "This change can't be run any more." });
      }
    });
  });
}
