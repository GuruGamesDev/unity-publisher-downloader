# Unity Publisher Sync — v2 spec (contract between Chrome extension and Apps Script)

Repo: /home/claude/unity-publisher-downloader (public, MIT, English docs/code comments).
Goal: anyone with a Unity Asset Store publisher account installs (1) a Google Sheet template with an
Apps Script backend + dashboard and (2) a Chrome MV3 extension. Data syncs automatically, once per day max.

## Target repo layout
```
README.md                  # rewritten: overview, setup (sheet → web app → extension), privacy, legacy
extension/                 # Chrome MV3, load unpacked; store-ready (no remote code, minimal perms)
  manifest.json
  background.js            # service worker (ES module ok)
  lib/*.js                 # unity api client, date utils, sync engine
  options.html/.js/.css    # config: Web App URL + token; "Sync now"; status (last sync, last error, rows)
  popup.html/.js           # optional tiny status + "Sync now" (may reuse options code)
  icons/                   # 16/32/48/128 png (generate simple placeholder icons)
apps-script/
  Code.gs                  # single file: web app + dashboard + migration
  appsscript.json          # manifest (timeZone, webapp config, runtime V8)
legacy/csv_downloader      # the old console script, moved here unchanged
docs/ARCHITECTURE.md       # short: flow diagram (mermaid), contract, design decisions
```

## Unity internal API (unofficial, reverse engineered — may change)
- Host: https://publisher.unity.com (user must be logged in in Chrome).
- `POST /publisher-v2-api/dashboard/package`
  headers: `Content-Type: application/json`, `Accept: application/json`, `x-csrf-token: <value of _csrf cookie>`
  body: `{ "start_date": "YYYY-MM-DDT00:00:00Z", "end_date": "<next day>T00:00:00Z", "package_ids": [] }`
  credentials: include. Response: object keyed by package_id → metrics object with fields
  `sales, revenue, gross, page_views, downloads, wishlisted, refunds, carted, quick_looks, chargebacks, free_obtained` (numbers, may be missing → 0).
  Verified: a month range returns per-package aggregates equal to the sum of daily calls; months before the first package return `{}`.
- Other endpoints seen (shape unknown, do NOT depend on them): `/publisher-v2-api/user`, `/internal-publisher`, `/proxy`, `/package-presets`.
- Not logged in → 401/403 or redirect/HTML. Treat any non-JSON / non-2xx as `NOT_LOGGED_IN` (401/403) or `API_ERROR`.
- Product names: NOT available from the metrics endpoint. Resolve via public page
  `https://assetstore.unity.com/packages/slug/{id}` (redirects to canonical page; parse `<title>` or og:title, strip " | ... | Unity Asset Store" suffix).
  Cache names (chrome.storage + the sheet already stores product_name per row; backend GET returns known names). Fallback name `#<id>`.

## Data model (Google Sheet)
Single sheet `data`, header row 1, exactly these 14 columns (same as legacy CSV/sheets):
`date, product_id, product_name, sales, revenue, gross, page_views, downloads, wishlisted, refunds, carted, quick_looks, chargebacks, free_obtained`
- `date`: real Date value (yyyy-mm-dd format), product_id as plain text/number consistently (store as string key internally), numeric columns as numbers (never locale strings).
- Rows only for (day, product) with any non-zero field (same rule as legacy), BUT upsert must also handle a row that becomes all-zero later (e.g. revised) → keep the row updated with zeros (simplest, correct).
- Key = `date|product_id`. Sorted by date asc, product_id asc after each write.
- Legacy sheets `2024_data`, `2025_data`, `2026_data` (same 14 columns, header row) → migration function copies into `data`, dedups by key, does NOT delete legacy sheets (user deletes manually after check).

## Web App contract (Apps Script `doGet` / `doPost`, deployed "Execute as: Me", "Who has access: Anyone")
Auth: shared secret token stored in Script Properties `SYNC_TOKEN` (created by menu item "Setup sync token" → shows token in a dialog). Every request carries `token`.
Because Apps Script web apps redirect (302 → script.googleusercontent.com), the extension uses `fetch` with redirect: 'follow'; POST body is `text/plain` JSON (avoid CORS preflight; extension has host_permissions anyway).

- `GET  <webAppUrl>?token=...&action=status` →
  `{ ok:true, lastDate:"YYYY-MM-DD"|null, rowCount:n, products:{ "<id>":"<name>", ... }, spreadsheetId:"...", spreadsheetUrl:"https://docs.google.com/spreadsheets/d/<id>/edit", apiVersion:1 }`
- `POST <webAppUrl>` body `{ token, action:"upsert", rows:[ [date,product_id,product_name,...11 numbers] , ... ] }` →
  `{ ok:true, inserted:n, updated:n, skipped:n, unchanged:n, lastDate:"YYYY-MM-DD", rowCount:n }`
  Rows whose 11 metrics are all 0 and whose key does not exist yet are NOT inserted (counted in `skipped`); if the key exists the row is updated to zeros. `unchanged` counts existing rows resent with identical values (not rewritten).
  Must use LockService. Efficient: read data range once, map key→row index, batch setValues. Rows arrive in chunks (≤ 2000 rows per POST).
- Errors: `{ ok:false, error:"BAD_TOKEN"|"BAD_REQUEST"|"..." , message }` (HTTP 200 always — Apps Script can't set status codes).
- Dashboard does not need rebuilding after upsert (formulas + open-ended chart ranges). Optional: after upsert call `SpreadsheetApp.flush()`.

## Sync algorithm (extension)
Triggers: `chrome.runtime.onStartup`, `chrome.runtime.onInstalled`, and when a tab finishes loading the configured spreadsheet (`tabs.onUpdated`, status complete, URL contains `/spreadsheets/d/<spreadsheetId>`; spreadsheetId cached from last status call), plus manual "Sync now" (bypasses daily skip).
Daily gate: `chrome.storage.local.lastSyncDay` (local date, YYYY-MM-DD) === today → skip (automatic triggers only). Set ONLY after a fully successful sync. Single-flight guard (no concurrent syncs; MV3 SW can die → persist a `syncInProgressSince` timestamp, treat as stale after 10 min).
Steps:
1. Load config (webAppUrl, token). Missing → badge "SET", stop.
2. GET status → lastDate, products, spreadsheetId.
3. Compute range: end = yesterday (UTC date). If lastDate: start = min(lastDate - 13 days, lastDate+1) i.e. re-fetch a rolling 14-day window ending at lastDate, then continue to end. If no lastDate (first run): discover start by probing month ranges backward from current month (one request per month, using month aggregate); stop after 3 consecutive months with zero activity across all packages, or at hard floor 2010-01-01; start = first day of the earliest month with activity.
4. Fetch day by day (concurrency 3–4, small retry with backoff on 429/5xx, abort on 401/403 → badge "!" title "Log in to publisher.unity.com", no lastSyncDay update).
5. Resolve unknown product names (from status.products, cache, else public page fetch).
6. POST rows in chunks of ≤ 2000. Update storage: lastSyncDay, lastSyncAt, lastResult {inserted, updated, range}, lastError null. Badge cleared.
7. On errors: store lastError {code, message, at}, badge "!" (red). No notifications (user explicitly doesn't want alerts beyond the passive badge).
CSRF: read `_csrf` cookie via `chrome.cookies.get({url:"https://publisher.unity.com", name:"_csrf"})`. Do fetches from the service worker with `credentials:"include"`.
[Probable] cookies are sent from the SW thanks to host_permissions. FALLBACK (implement behind a function, used automatically if SW fetch returns 401/403/non-JSON while the _csrf cookie exists): open an inactive background tab on https://publisher.unity.com/ (`chrome.tabs.create({active:false})`), run the fetch loop inside it with `chrome.scripting.executeScript` (world MAIN or ISOLATED, same-origin fetch), return rows, close tab.

Permissions (minimal): `storage`, `cookies`, `scripting`, `tabs` (only if needed for URL matching; prefer host-permission-based tabs URL visibility), `alarms` not needed.
host_permissions: `https://publisher.unity.com/*`, `https://assetstore.unity.com/*`, `https://script.google.com/*`, `https://script.googleusercontent.com/*`, `https://docs.google.com/spreadsheets/*`.

## Dashboard (Apps Script `buildDashboard`) — keep legacy look (see legacy_Codice.gs)
Changes vs legacy:
1. Source = single `data` sheet (`data!A2:N`), no DATA_SHEETS list.
2. Charts on OPEN-ENDED ranges (e.g. `_dash!P1:Z` for the pivot with a generous column count, `_dash!Y1:AB`) so new months/products appear without rebuild. If a fixed column count is unavoidable for the pivot, reserve e.g. 20 product columns.
3. Free products: no hard-coded 'Free Fence Pack'. A product is free if its total revenue = 0 and total free_obtained > 0 (compute in `_dash`, e.g. a helper product table with isFree flag) — traffic chart becomes "visite prodotti a pagamento" vs "visite prodotti gratuiti" vs "free ottenuti"; KPI card 4 = "Prodotti gratuiti · ottenuti". UI labels stay in Italian (owner's sheet) — keep labels in a single `LABELS` const object so they are easy to translate; default Italian is fine.
4. NEW section "Ultimi 30 giorni" placed right after the KPI cards (before monthly charts), anchored on the last data date L2:
   - KPI row: ricavi netti 30gg, vendite 30gg, visite 30gg, free ottenuti 30gg, each with % delta vs the previous 30 days (green/red conditional format).
   - Daily line/column chart (last 30 days): ricavi netti per day (column) + visite per day (line, secondary axis) — combo chart. Data in `_dash` computed by formulas from data (SEQUENCE of 30 dates ending at L2, SUMIFS), so it auto-updates.
   - Small table: top products last 30 days (ricavi, vendite, visite, conversione).
   Shift the following sections down accordingly (compute row offsets from constants, not magic numbers).
5. Keep locale handling (needsSemicolons / toLocaleFormula / fixLocale) — it works.
6. Menu "Unity Sync": "Ricostruisci dashboard", "Migra fogli legacy → data", "Setup sync token / mostra token", "Info deploy web app".
7. Notes section updated (no more "rilancia se aggiungi un foglio").
