# Known issues and planned fixes

Open problems found during development that are waiting on something before they can be fixed. Remove an entry when it ships.

## TikTok: OAuth uses the consumer login, not the advertiser login

**Status:** waiting for the TikTok developer app (app ID, secret, approval). Fix it before the first live TikTok connection.

**Problem.** `apps/api/src/services/tiktok.service.ts` sends users to TikTok's consumer Login Kit instead of the Marketing API's advertiser authorization. Connecting a TikTok ad account will most likely fail even with the redirect URL set correctly.

| | Now in code | Marketing API (advertiser auth) |
|---|---|---|
| Authorize URL | `https://www.tiktok.com/v2/auth/authorize` | `https://business-api.tiktok.com/portal/auth?app_id=…&state=…&redirect_uri=…` |
| Callback query | reads `code` (`routes/tiktok.ts`) | TikTok sends `auth_code` (and `state`) |
| Token exchange | `…/open_api/v2/oauth2/access_token` | `https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/` |
| Scopes | `scope=tt.advertiser.read,tt.advertiser.write` in the URL | Set on the app in the TikTok developer portal, not in the URL |

The Marketing API column is from memory. Check it against TikTok's current docs before changing code.

**Fix plan.**
1. Confirm the endpoints and parameters in the TikTok Marketing API docs (Authentication → Advertiser authorization).
2. `getOAuthUrl`: switch to the `portal/auth` URL with `app_id`, `state`, `redirect_uri`.
3. `/tiktok/callback`: accept `auth_code` (fall back to `code`), keep the signed-state check.
4. `exchangeCodeForToken`: v1.3 token URL; check the response shape (`access_token`, `advertiser_ids`, expiry, if any).
5. Test end to end with a TikTok sandbox or test advertiser before live use.

**Live redirect URL** (register in the TikTok app and set as `TIKTOK_REDIRECT_URI` on Railway, character for character):
`https://<live API host>/api/tiktok/callback`. Use the same host as the live `META_REDIRECT_URI` on Railway (per `IMPLEMENTATION.md`: `https://adgeniusapi-production.up.railway.app`). If the API moves to a custom domain, update TikTok, Meta and Railway together.

## Advertix Command: next items

Left from the Command spec after V1–V3 (Meta). Do these after the current round of fixes from live testing.

1. **Run in the background with live status.** Confirm and Retry run every change inside the request today (`runItems` in `command.service.ts`), so the page shows "Running" and then the result. Move the run onto the pg-boss job queue and show each change's status live (pending, running, done, failed). Needed before slower platforms (TikTok, Google).
2. **One approval card for the owner.** A media buyer's command goes to Approvals as one item per change. The spec wants the owner to see the command's preview card and approve the whole command.
3. **Mention list as a bottom sheet on phones.** It opens above the input today (`CommandBox.tsx`).
4. **Launch for other destinations.** Command launches website-link ads only; drafts going to WhatsApp, Messenger, calls or Page likes are sent to the campaign wizard.
5. **Smaller limits.**
   - A carousel can't be added as a new ad to a live campaign.
   - Undo doesn't remove a new ad, unpublish a launch, or delete items made with AI.
   - Edit puts back the original command but not the answers to its follow-up questions.
6. **Other platforms.** TikTok (after the OAuth fix above; Sales, App and Lead campaigns may need the Smart+ APIs, claim unverified), Google (after Ads API access), LinkedIn (after API approval). The preview should show "Connect TikTok" for a platform that isn't connected.
