# Unity Publisher Sync

Automatically sync your **Unity Asset Store Publisher** analytics (sales, revenue, page views,
wishlists, refunds, free downloads…) into a **Google Sheet** with a ready-made dashboard —
once a day, without lifting a finger.

- **Chrome extension (MV3)** — reads your data from the Publisher Portal using your own logged-in session.
- **Google Sheet + Apps Script** — stores daily rows in a single `data` sheet and builds a formula-driven dashboard
  (monthly revenue per product, traffic, last 30 days, per-product and per-year tables).

> Unofficial tool, not affiliated with Unity Technologies. It relies on the Publisher Portal's internal
> API, which may change without notice.

## How it works

```mermaid
flowchart LR
  A[Chrome starts<br/>or you open the sheet] --> B{Synced today?}
  B -- yes --> Z[skip]
  B -- no --> C[GET status from Web App<br/>last date in sheet]
  C --> D[Fetch daily metrics from<br/>publisher.unity.com]
  D --> E[POST rows to Web App<br/>upsert into data]
  E --> F[Dashboard updates by itself]
```

- **Incremental**: only the missing days are downloaded (plus the last 14 days, to pick up late revisions such as refunds).
- **First run**: the start date is discovered automatically (month-by-month probing back to your first package).
- **At most once a day**: triggered when Chrome starts and when you open your sheet. Manual "Sync now" is always available.
- **Passive status**: the toolbar badge shows `SET` (not configured), `…` (syncing) or `!` (error, e.g. not logged in to the portal).

## Setup (≈10 minutes)

### 1. Google Sheet + Apps Script
1. **[Make a copy of the template sheet](https://docs.google.com/spreadsheets/d/1UZ2yYVaRSru8PzYcQBMd_aPcCUiepKdxN62LwoDemlk/copy)**
   — it already contains the Apps Script and the (empty) dashboard.
2. In your copy: *Unity Sync → Setup sync token* — authorize the script (Google shows an "unverified app"
   warning for personal scripts: *Advanced → Go to Unity Publisher Sync*) and copy the token shown.
3. *Extensions → Apps Script → Deploy → New deployment → Web app*,
   **Execute as: Me**, **Who has access: Anyone**. Copy the Web App URL (ends with `/exec`).
   ("Anyone" is required so the extension can call it without a Google login; every request is protected by the token.)

<details><summary>Manual install in an existing sheet</summary>

Paste [`apps-script/Code.gs`](apps-script/Code.gs) into *Extensions → Apps Script*, reload the sheet, then follow
steps 2–3 and run *Unity Sync → Rebuild dashboard* once.
</details>

Coming from the legacy CSV workflow with yearly sheets (`2025_data`, …)? Run *Unity Sync → Migrate legacy sheets → data*:
rows are copied and de-duplicated into `data`; legacy sheets are left untouched for you to check and delete.

### 2. Chrome extension
1. Download this repository (*Code → Download ZIP*) and unzip it.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the `extension/` folder.
3. Open the extension options, paste the **Web App URL** and the **token**, click **Save & test connection**.
4. Log in to [publisher.unity.com](https://publisher.unity.com) in the same Chrome profile and click **Sync now**.

## Data

Sheet `data`, one row per day and product with any activity:

`date, product_id, product_name, sales, revenue, gross, page_views, downloads, wishlisted, refunds, carted, quick_looks, chargebacks, free_obtained`

## Privacy

- Your Unity session never leaves your browser: the extension only talks to `publisher.unity.com`,
  `assetstore.unity.com` (public product pages, for names) and **your own** Apps Script Web App.
- No analytics, no third-party servers. The Web App token is stored in `chrome.storage.local`.
- Your sales data lives only in your Google Sheet.

## Repository layout

| Path | Content |
|---|---|
| `extension/` | Chrome MV3 extension |
| `apps-script/` | Apps Script backend (Web App + migration + dashboard) |
| `docs/SPEC.md` | Contract between extension and Web App, sync algorithm |
| `legacy/csv_downloader` | Original console script (manual CSV export), kept for reference |

## Legacy: console script

The original one-shot script is still available in [`legacy/csv_downloader`](legacy/csv_downloader):
paste it in the DevTools console on publisher.unity.com after editing `START`/`END`; it downloads a CSV
(`;` separator, `,` decimals).

## License

[MIT](LICENSE)
