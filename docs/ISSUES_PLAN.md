# Known issues and planned fixes

Open problems found during development that are waiting on something before they can be fixed. Remove an entry when it ships.

## TikTok: phases 1 to 3 built, waiting for a live check

**Status:** phase 1 (connect and sync), phase 2 (manage) and phase 3 (publish Spark Ads) built Dec 25 2026 against a fake TikTok API (tests pass); not yet run against a real advertiser. Check them in production with a test advertiser, then remove this entry.

**What changed.** Connecting uses TikTok for Business advertiser authorization (`https://business-api.tiktok.com/portal/auth`, callback `auth_code`, token from `/open_api/v1.3/oauth2/access_token/`), not the consumer Login Kit. The sync reads campaigns, ad groups (stored as ad sets) and ads with every page, including Upgraded Smart+ ones (`/smart_plus/adgroup/get/`, `/smart_plus/ad/get/`), and 30 days of daily results per campaign and per ad, plus 30-day reach and frequency. Revenue is TikTok's purchase value (`total_complete_payment_rate`), or 0 when the account doesn't report one (the old sync stored 2x spend). Field names come from TikTok's official SDK spec (tiktok/tiktok-business-api-sdk, Feb 2026).

**Check live:**
1. Connect a TikTok advertiser; it should appear in the Connect dialog to pick.
2. Sync it; compare a campaign's spend, impressions, clicks and conversions for one day with TikTok Ads Manager (same day, advertiser time zone).
3. Ad groups and ads show on the campaign page with covers; schedule times look right (TikTok sends them in UTC).
4. If purchase value is 0 on a sales campaign that has sales, check Railway logs for "[sync/tiktok] ... report without purchase metrics".

**Phase 2 (manage).** From the campaign page, Command and Undo: pause and resume a campaign (`/campaign/status/update/`), an ad group (`/adgroup/status/update/`) or an ad (`/ad/status/update/`); change a campaign's budget and name (`/campaign/update/`) or an ad group's daily budget (`/adgroup/update/`); change dates on a campaign with one ad group (`/adgroup/update/` schedule, 00:00 to 23:59:59 in the advertiser's time zone, sent in UTC); delete a campaign (status DELETE). Smart+ campaigns (noted by the sync in the ad account's metadata, `tiktokSmartPlus`) use the `/smart_plus/` versions. Owner approvals and "Ask first" apply as on Meta. Not on TikTok yet: audiences, adding ads, launching, smart hours, rules, Autopilot and the budget allocator (they stay Meta only, so existing rules don't start acting on TikTok campaigns).

**Check phase 2 live** on a paused test campaign (one ad group, one ad): pause and resume the campaign, the ad group and the ad from the campaign page and see each switch in TikTok Ads Manager; change the campaign or ad group budget; set and remove an end date and compare the end time shown in Ads Manager (should be 23:59 on that day in the advertiser's time zone); try a budget below TikTok's minimum and check the message is TikTok's reason; Undo one change from the Change log.

**Live redirect URL** (register in the TikTok app and set as `TIKTOK_REDIRECT_URI` on Railway, character for character):
`https://adgeniusapi-production.up.railway.app/api/tiktok/callback`. If the API moves to a custom domain, update TikTok, Meta and Railway together.

**Phase 3 note (creating campaigns).** From 1 Jan 2027 TikTok's legacy create endpoints (`/campaign/create/`, `/adgroup/create/`, `/ad/create/`) no longer accept non-Search Sales, App Promotion and Lead Generation campaigns; those go through the Upgraded Smart+ APIs. Other goals (Traffic, Reach, Video views, Engagement) can still use the legacy flow.

**Phase 3 (publish Spark Ads).** The wizard publishes TikTok campaigns for Website visits (TRAFFIC), Awareness (REACH) and Engagement (VIDEO_VIEWS); Sales and Leads are saved as drafts until Smart+ is built. One campaign (`BUDGET_MODE_INFINITE`, created switched off), one ad group (countries as GeoNames location ids from `apps/api/src/lib/tiktok-geo.ts`, ages, gender, TikTok placement only, daily or total budget, no-bid, smooth pacing) and one Spark Ad running an existing post (`identity_type` AUTH_CODE, `tiktok_item_id`). The budget lives on the ad group and the campaign row stores it as `externalAdSetId`, so budget edits and the sync use the ad group. Posts come from `/tt_video/list/`, or are added with the ad authorization code the owner makes in the TikTok app (`/tt_video/authorize/` then `/tt_video/info/`). A failure deletes the campaign on TikTok (its ad group and ad go with it). In USD accounts the wizard and the API ask for at least $20 a day.

The goal and billing pairs (REACH/CPM; CLICK/CPC then TRAFFIC_LANDING_PAGE_VIEW/OCPM; ENGAGED_VIEW/CPV then VIDEO_VIEW/CPV) and the post-authorization answers come from TikTok's official SDK spec and an unofficial client, because TikTok's docs pages can't be read by our tools. The publish moves to the next pair, or adds a frequency cap or promotion type, when TikTok's refusal names them; Railway logs show each refusal as "[campaigns/publish] TikTok FAILED at …".

**Check phase 3 live** with a test advertiser that has billing set up: in the TikTok app, make an ad authorization code for a video post (⋯ → Ad settings → Ad authorization → Generate code). In the wizard pick TikTok, Website visits, $20 a day, one country, paste the code in the Ads step, keep "Publish paused", publish. In TikTok Ads Manager check the campaign is off, the ad group's country, age, budget and start time, and that the ad shows the post with the button and website. Then Launch from Advertix, check it turns on and goes to review, pause it again, and delete the test campaign. Repeat once for Awareness and once for Engagement (no website). If one is refused, the Railway log line has TikTok's reason.

## Advertix Command: next items

Left from the Command spec after V1–V3 (Meta). Done since: background run with live status (command-run job), owner approval of a whole command (one approval request, path /commands/:id/approved-run), launch to every Meta destination (WhatsApp, Messenger, Instagram messages and profile, calls, Page likes, reactions), a wider Undo (pauses a new ad or a launch; deletes drafts, copies, creatives and audiences the command made while nothing else uses them), Edit that brings back the follow-up answers with picked items as chips, bottom sheets for the chip lists on phones, and carousels added as a new ad to a live campaign (built Dec 25 without a live Meta run: the local Meta app is in development mode, which can't create ads; check it on the test ad account in production). Do these after the current round of fixes from live testing.

1. **Other platforms.** TikTok (phases 1 to 3 are built: Command can pause, resume and change budgets and dates of TikTok campaigns; TikTok drafts publish from the wizard, not Command; adding ads and audiences are still Meta only; Sales, App and Lead campaigns must be created through the Upgraded Smart+ APIs from 1 Jan 2027), Google (after Ads API access), LinkedIn (after API approval). The preview should show "Connect TikTok" for a platform that isn't connected.
