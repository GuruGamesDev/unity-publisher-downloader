# Unity Publisher CSV Downloader

A small browser-console script that exports your **Unity Asset Store Publisher** analytics
(sales, revenue, downloads, wishlists, refunds, etc.) as a CSV file, day by day, for any date
range you choose — something the Publisher Portal UI doesn't let you do directly.

## How it works

The script calls the same internal API used by the Publisher Portal dashboard
(`/publisher-v2-api/dashboard/package`), reusing your existing session cookie and CSRF token.
It loops over every day in the selected range, collects the metrics for each of your packages,
skips days/packages with no activity, and triggers a CSV download in the browser.

## Requirements

- A Unity Publisher account with access to the [Publisher Portal](https://publisher.unity.com/)

## Usage

1. Go to the [Unity Publisher Portal](https://publisher.unity.com/) and log in.
2. Open the browser DevTools Console (`Cmd+Option+J` on macOS, `Ctrl+Shift+J` on Windows/Linux).
3. If prompted, type `allow pasting` and press Enter (Chrome blocks pasting by default).
4. Copy [`csv_downloader`](./csv_downloader) content, paste it into the console, and press Enter.
5. Before running, edit the `START` and `END` constants.
6. Wait for the script to finish — it logs progress every 30 days processed — and the CSV will
   be downloaded automatically.

## Output format

The generated CSV (`unity_analytics_<START>_<END>.csv`) uses `;` as the column separator and
`,` as the decimal separator, and includes the following columns:

`date, product_id, product_name, sales, revenue, gross, page_views, downloads, wishlisted, refunds, carted, quick_looks, chargebacks, free_obtained`

## Notes

- The script only reads data through your own authenticated session; it doesn't send data
  anywhere outside unity.com.
- Exported CSV files may contain confidential sales data — the `csv/` folder is excluded from
  version control via `.gitignore`. Avoid committing your own exports.
- This is an unofficial tool and isn't affiliated with or endorsed by Unity Technologies. Use
  at your own risk — Unity's internal API may change without notice.

## License

Released under the [MIT License](./LICENSE) — free and open source.
