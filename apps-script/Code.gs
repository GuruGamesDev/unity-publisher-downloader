/**
 * Unity Publisher Sync - Google Apps Script backend + dashboard.
 *
 * Three parts in one file:
 *   1. Web App (doGet / doPost): token-protected API used by the Chrome extension
 *      to read the sync status and upsert rows into the `data` sheet.
 *   2. Migration of legacy yearly sheets (2024_data, 2025_data, ...) into `data`.
 *   3. Dashboard builder (formulas only, open-ended chart ranges: no rebuild needed
 *      when new data arrives).
 *
 * OAuth scopes (see appsscript.json), decision record:
 *   - A web app execution has no "active" spreadsheet that is guaranteed to exist, so the
 *     web app opens the sheet with SpreadsheetApp.openById(). The id is stored in Script
 *     Properties by the menu item "Setup sync token", which runs in the container context.
 *     openById needs the full `spreadsheets` scope (`spreadsheets.currentonly` is not enough).
 *   - `script.container.ui` is needed for the custom menu and dialogs.
 *   - LockService, PropertiesService, ContentService, HtmlService and Utilities need no scope.
 *   - If the script is copied together with the sheet (template use), the stored id no longer
 *     matches the active spreadsheet: setupSyncToken then discards the inherited token.
 *
 * ASSUMPTION: the Date <-> serial conversion done by Sheets uses the spreadsheet time zone.
 *   To stay independent from it when writing, dates are written as serial numbers (days since
 *   1899-12-30) in a yyyy-mm-dd formatted column; only reading relies on the assumption
 *   (Date values are formatted back with Utilities.formatDate and the spreadsheet time zone).
 */

// ============================================================================
// Constants
// ============================================================================
const API_VERSION = 1;
const DATA_SHEET = 'data';
const DASH = 'Dashboard';
const HELP = '_dash';
const LEGACY_SHEET_RE = /^\d{4}_data$/;
const DATA_COLUMNS = ['date', 'product_id', 'product_name', 'sales', 'revenue', 'gross', 'page_views',
  'downloads', 'wishlisted', 'refunds', 'carted', 'quick_looks', 'chargebacks', 'free_obtained'];
const DATE_FORMAT = 'yyyy-mm-dd';
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_ROWS_PER_REQUEST = 5000;
const LOCK_TIMEOUT_MS = 30000;
const PROP = { TOKEN: 'SYNC_TOKEN', SS_ID: 'SPREADSHEET_ID' };

// Dashboard layout
const CHART_ROWS = 17;     // sheet rows reserved for one chart (320px)
const TOP_N = 10;          // rows in the "top products last 30 days" table
const PRODUCT_ROWS = 15;   // max rows of the all-time product table
const YEAR_ROWS = 10;      // max rows of the per-year table
const PIVOT_COLS = 21;     // month + 20 product columns reserved for the monthly revenue chart
const PROBE_CELL = 'M1';   // unused _dash cell used to detect the formula separator

/** _dash column blocks (1-based start column). Pivot is last so it can grow freely. */
const COL = { scalars: 14, daily: 21, traffic: 26, totals: 31, pivot: 41 };
const at = (start, i) => colLetter(start + i);
/** _dash column letters. Unified data occupies A:L; M is the locale probe cell column. */
const H = {
  month: 'A', prod: 'B', sales: 'C', rev: 'D', gross: 'E', vis: 'F', wish: 'G', cart: 'H', free: 'I',
  year: 'J', isFree: 'K', day: 'L',
  last: at(COL.scalars, 0), lastMonth: at(COL.scalars, 1), lastYear: at(COL.scalars, 2),
  l30From: at(COL.scalars, 3), p30From: at(COL.scalars, 4), p30To: at(COL.scalars, 5),
  dDate: at(COL.daily, 0), dLabel: at(COL.daily, 1), dRev: at(COL.daily, 2), dVis: at(COL.daily, 3),
  tName: at(COL.totals, 0), tRev: at(COL.totals, 1), tFree: at(COL.totals, 7), tIsFree: at(COL.totals, 8),
};
/** Rows of the 30-day metrics table in _dash (cols N:P: label, last 30, previous 30). */
const MROW = { rev: 5, sales: 6, vis: 7, free: 8 };

/** All user-facing text lives here (translate this object to localize). */
const LABELS = {
  menu: { title: 'Unity Sync', rebuild: 'Rebuild dashboard', migrate: 'Migrate legacy sheets → data',
    token: 'Setup sync token / show token', info: 'Web app deploy info' },
  title: 'Unity Asset Store · Dashboard',
  updated: '"Data through "yyyy-mm-dd',
  months: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  cards: {
    revTotal: 'Net revenue · all time', grossFmt: '"gross "$#,##0.00',
    ytd: 'Net revenue · Jan–', ytdSub: '+0.0%" vs same period last year";-0.0%" vs same period last year"',
    salesTotal: 'Sales · all time', convSub: '0.00%" visit→sale conversion"',
    freeTotal: 'Free products · obtained', freeSub: 'free, since launch',
  },
  l30: {
    title: 'Last 30 days', from: '"from "yyyy-mm-dd', to: '"to "yyyy-mm-dd',
    rev: 'Net revenue · 30 days', sales: 'Sales · 30 days', vis: 'Visits · 30 days (paid products)',
    free: 'Free obtained · 30 days',
    delta: '+0.0%" vs previous 30 days";-0.0%" vs previous 30 days"',
    chart: 'Daily net revenue and visits', topTitle: 'Top products · last 30 days',
    topHead: ['Product', 'Net revenue', 'Sales', 'Visits', 'Conversion'],
    seriesRev: 'Net revenue', seriesVis: 'Visits (paid products)',
  },
  monthly: 'Monthly net revenue per product',
  traffic: 'Monthly traffic: page visits, free downloads and sales',
  trafficCols: ['Month', 'Visits · paid products', 'Visits · free products', 'Free obtained', 'Sales (right axis)'],
  products: 'Products · all time',
  productHead: ['Product', 'Net revenue', 'Revenue share', 'Sales', 'Avg. price', 'Visits', 'Conversion',
    'Wishlist', 'Cart', 'Free obtained'],
  years: 'By year',
  yearHead: ['Year', 'Months with data', 'Net revenue', 'Sales', 'Net / month', 'Visits · paid products', 'Conversion'],
  notesTitle: 'Notes',
  notes: [
    'Net revenue = "revenue" column (after the store share, ~70% of gross). Currency as in the Publisher Portal.',
    'Conversion = sales / page visits, paid products only. "downloads" is not used: it includes re-downloads.',
    'Data is pushed by the Chrome extension (Unity Publisher Sync): tables and charts update by themselves, no rebuild needed.',
    'Free product = total revenue 0 and free obtained > 0 (detected automatically). The monthly chart shows up to 20 paid products.',
  ],
  help: {
    data: ['month', 'product', 'sales', 'revenue', 'gross', 'visits', 'wishlist', 'cart', 'free', 'year', 'is free', 'day'],
    scalars: ['last date', 'last month', 'year', '30d start', 'prev. 30d start', 'prev. 30d end'],
    metrics: ['metric', 'last 30', 'previous 30', 'revenue', 'sales', 'paid visits', 'free obtained'],
    daily: ['date', 'day', 'Net revenue', 'Visits (paid products)'],
    isFree: 'is free',
  },
  setup: {
    title: 'Unity Sync · token',
    body: 'Copy this token into the extension options, together with the web app URL.',
    steps: ['Extensions > Apps Script > Deploy > New deployment > type "Web app"',
      'Execute as: Me · Who has access: Anyone',
      'Copy the web app URL (ends with /exec) into the extension options',
      'After any code change: Deploy > Manage deployments > Edit > New version'],
  },
  alerts: {
    busy: 'Another process is writing to the sheet. Try again in a moment.',
    migrated: (r) => `Sheets read: ${r.sheets.join(', ') || 'none'}\nRows read: ${r.read}\nInvalid rows: ${r.invalid}\n` +
      `Duplicates: ${r.duplicates}\nInserted into "${DATA_SHEET}": ${r.inserted}\nAlready present: ${r.alreadyPresent}\n\n` +
      'Legacy sheets were not deleted: remove them manually after checking.',
  },
};

// ============================================================================
// Menu and setup
// ============================================================================

/** Simple trigger: adds the "Unity Sync" menu. */
function onOpen() {
  const m = LABELS.menu;
  SpreadsheetApp.getUi().createMenu(m.title)
    .addItem(m.rebuild, 'buildDashboard')
    .addItem(m.migrate, 'migrateLegacySheets')
    .addItem(m.token, 'setupSyncToken')
    .addItem(m.info, 'showDeployInfo')
    .addToUi();
}

/**
 * Stores the spreadsheet id, creates the sync token if missing and shows it in a dialog.
 * Must run from the spreadsheet menu (container context).
 */
function setupSyncToken() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const storedId = props.getProperty(PROP.SS_ID);
  if (storedId && storedId !== ss.getId()) props.deleteProperty(PROP.TOKEN); // copied template: never reuse
  props.setProperty(PROP.SS_ID, ss.getId());
  let token = props.getProperty(PROP.TOKEN);
  if (!token) {
    token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    props.setProperty(PROP.TOKEN, token);
  }
  const s = LABELS.setup;
  const html = `<div style="font:14px sans-serif"><p>${s.body}</p>` +
    `<input readonly value="${token}" onclick="this.select()" style="width:100%;font:13px monospace;padding:6px">` +
    `<ol>${s.steps.map((x) => `<li>${x}</li>`).join('')}</ol></div>`;
  SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutput(html).setWidth(560).setHeight(340), s.title);
}

/** Shows the web app deployment instructions. */
function showDeployInfo() {
  const s = LABELS.setup;
  SpreadsheetApp.getUi().alert(s.title, s.steps.map((x, i) => `${i + 1}. ${x}`).join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}

// ============================================================================
// Pure helpers (no Apps Script services: unit-tested in Node)
// ============================================================================

/** Converts column index (1-based) to A1 letters. */
function colLetter(n) {
  let s = '';
  while (n > 0) { s = String.fromCharCode(65 + ((n - 1) % 26)) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** 'YYYY-MM-DD' -> Sheets serial number (timezone independent), NaN if invalid. */
function isoToSerial(iso) {
  const m = ISO_RE.exec(iso);
  if (!m) return NaN;
  return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) + 25569;
}

/** Sheets serial number -> 'YYYY-MM-DD' (timezone independent). */
function serialToIso(serial) {
  return new Date(Math.round((Math.floor(serial) - 25569) * 86400000)).toISOString().slice(0, 10);
}

function isValidIso(s) {
  return ISO_RE.test(s) && serialToIso(isoToSerial(s)) === s;
}

/**
 * Normalizes a date cell/value to 'YYYY-MM-DD' ('' if not understood).
 * Accepts Date (formatted with `fmt`, which must use the spreadsheet time zone), serial numbers,
 * ISO strings (optionally with time) and dd/mm/yyyy strings.
 * ASSUMPTION: slash dates in legacy sheets are day-first (Italian sheet).
 */
function toIsoDate(v, fmt) {
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v.getTime()) ? '' : fmt(v);
  if (typeof v === 'number') return isFinite(v) && v > 0 ? serialToIso(v) : '';
  if (typeof v !== 'string') return '';
  const s = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s);
  let iso = m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  if (!m && (m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) iso = `${m[3]}-${('0' + m[2]).slice(-2)}-${('0' + m[1]).slice(-2)}`;
  return isValidIso(iso) ? iso : '';
}

/**
 * Normalizes a number that may be a string with comma decimals ("12,5"), thousand separators
 * ("1.234,56" / "1,234.56") or a currency symbol. Empty -> 0. Not parseable -> NaN.
 * ASSUMPTION: a single comma with no dot is a decimal separator (legacy sheets used comma decimals).
 */
function normalizeNumber(v) {
  if (typeof v === 'number') return isFinite(v) ? v : NaN;
  if (v === '' || v == null) return 0;
  if (typeof v !== 'string') return NaN;
  let s = v.trim().replace(/[\s$€£]/g, '');
  if (s === '') return 0;
  const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
  if (lc > -1 && ld > -1) s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lc > -1) s = s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(',', '.');
  else if (ld > -1 && s.split('.').length > 2) s = s.replace(/\./g, '');
  return /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN;
}

/** Numeric product ids are stored as numbers, anything else (e.g. leading zeros) as text. */
function normalizeProductId(v) {
  const s = String(v == null ? '' : v).trim();
  return /^[1-9]\d{0,14}$/.test(s) ? Number(s) : s;
}

/** Builds a normalized 14-column row from raw values. Returns {row} or {error}. */
function buildRow(raw, fmt) {
  if (!Array.isArray(raw) || raw.length < DATA_COLUMNS.length) return { error: 'expected 14 columns' };
  const iso = toIsoDate(raw[0], fmt);
  if (!iso) return { error: 'invalid date' };
  const id = normalizeProductId(raw[1]);
  if (id === '') return { error: 'missing product_id' };
  const row = [iso, id, String(raw[2] == null ? '' : raw[2]).trim() || '#' + id];
  for (let i = 3; i < DATA_COLUMNS.length; i++) {
    const n = normalizeNumber(raw[i]);
    if (Number.isNaN(n)) return { error: `invalid number in ${DATA_COLUMNS[i]}` };
    row.push(n);
  }
  return { row };
}

function rowKey(r) {
  return typeof r[0] === 'string' && ISO_RE.test(r[0]) ? r[0] + '|' + r[1] : '';
}

function isAllZero(r) {
  return r.slice(3).every((v) => v === 0);
}

/** Sort by date asc then product_id asc; rows with an unreadable date go last. */
function compareRows(a, b) {
  const da = typeof a[0] === 'string' && ISO_RE.test(a[0]) ? a[0] : '￿';
  const db = typeof b[0] === 'string' && ISO_RE.test(b[0]) ? b[0] : '￿';
  if (da !== db) return da < db ? -1 : 1;
  const ia = String(a[1]), ib = String(b[1]);
  if (/^\d+$/.test(ia) && /^\d+$/.test(ib)) return Number(ia) - Number(ib);
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/** Removes duplicate keys keeping the last occurrence. */
function dedupeRows(rows) {
  const map = new Map();
  rows.forEach((r) => map.set(rowKey(r), r));
  return Array.from(map.values());
}

/**
 * Merges incoming rows (already normalized and de-duplicated) into existing rows.
 * mode 'upsert': existing key -> replace if values differ; new key -> append, except all-zero rows
 *   whose key does not exist (skipped). mode 'insertOnly': existing keys are never touched.
 * Returns the sorted rows, `start` (first index that differs from `existing`, so callers write
 * only rows[start:]) and the counters inserted / updated / unchanged / skipped.
 * Array.prototype.sort is stable in V8, so unchanged rows keep their order.
 */
function mergeRows(existing, incoming, mode) {
  const index = new Map();
  existing.forEach((r, i) => { const k = rowKey(r); if (k) index.set(k, i); });
  const rows = existing.slice();
  const stat = { inserted: 0, updated: 0, unchanged: 0, skipped: 0 };
  incoming.forEach((r) => {
    const k = rowKey(r);
    const i = index.get(k);
    if (i === undefined) {
      if (mode === 'upsert' && isAllZero(r)) { stat.skipped++; return; }
      index.set(k, rows.length); rows.push(r); stat.inserted++;
    } else if (mode === 'insertOnly' || r.slice(2).every((v, j) => v === rows[i][j + 2])) {
      stat.unchanged++;
    } else {
      rows[i] = r; stat.updated++;
    }
  });
  rows.sort(compareRows);
  let start = 0;
  while (start < existing.length && existing[start] === rows[start]) start++;
  return Object.assign({ rows, start }, stat);
}

/** Latest valid ISO date in a sorted row list, or null. */
function lastIso(rows) {
  for (let i = rows.length - 1; i >= 0; i--) if (rowKey(rows[i])) return rows[i][0];
  return null;
}

/** Length-independent comparison (does not return early on the first different char). */
function safeEqual(a, b) {
  a = String(a == null ? '' : a); b = String(b == null ? '' : b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ============================================================================
// Sheet access
// ============================================================================

/** Date -> 'yyyy-MM-dd' in the spreadsheet time zone, memoized per instant. */
function makeDateFormatter(ss) {
  // getSpreadsheetTimeZone() can be empty on old sheets: fall back to the script time zone.
  const tz = String(ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Etc/UTC');
  const cache = new Map();
  return (d) => {
    const t = d.getTime();
    let s = cache.get(t);
    if (s === undefined) { s = Utilities.formatDate(d, tz, 'yyyy-MM-dd'); cache.set(t, s); }
    return s;
  };
}

/** Returns the `data` sheet, creating it (with header and formats) when missing or empty. */
function ensureDataSheet(ss) {
  let sh = ss.getSheetByName(DATA_SHEET);
  if (!sh) sh = ss.insertSheet(DATA_SHEET);
  const n = DATA_COLUMNS.length;
  const header = sh.getRange(1, 1, 1, n).getValues()[0];
  if (header.join('|') !== DATA_COLUMNS.join('|')) {
    if (sh.getLastRow() > 1 || header.some((c) => c !== '')) {
      throw new ApiError('BAD_SHEET', `Sheet "${DATA_SHEET}" exists but its header is not the expected 14 columns.`);
    }
    sh.getRange(1, 1, 1, n).setValues([DATA_COLUMNS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  if (sh.getRange('A2').getNumberFormat() !== DATE_FORMAT) {
    sh.getRange('A2:A').setNumberFormat(DATE_FORMAT);
    sh.getRange('B2:B').setNumberFormat('0');
    sh.getRange('E2:F').setNumberFormat('0.00');
  }
  return sh;
}

/** Reads data rows (first `width` columns) with dates normalized to ISO strings. */
function readDataRows(sheet, fmt, width) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  const rows = sheet.getRange(2, 1, last - 1, width || DATA_COLUMNS.length).getValues();
  rows.forEach((r) => { r[0] = toIsoDate(r[0], fmt) || r[0]; });
  return rows;
}

/** Writes rows[start:] back; dates become serial numbers. */
function writeDataRows(sheet, rows, start) {
  const slice = rows.slice(start);
  if (!slice.length) return;
  const needed = rows.length + 1;
  if (sheet.getMaxRows() < needed) sheet.insertRowsAfter(sheet.getMaxRows(), needed - sheet.getMaxRows());
  const values = slice.map((r) => r.map((v, i) => (i === 0 && typeof v === 'string' && ISO_RE.test(v) ? isoToSerial(v) : v)));
  sheet.getRange(start + 2, 1, values.length, DATA_COLUMNS.length).setValues(values);
}

// ============================================================================
// Web App
// ============================================================================

class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * GET ?token=...&action=status
 * @return {GoogleAppsScript.Content.TextOutput} JSON {ok, lastDate, rowCount, products, spreadsheetId, spreadsheetUrl, apiVersion}
 */
function doGet(e) {
  return respond(() => {
    const p = (e && e.parameter) || {};
    authorize(p.token);
    if ((p.action || 'status') !== 'status') throw new ApiError('BAD_REQUEST', 'Unknown action.');
    return statusPayload();
  });
}

/**
 * POST (text/plain JSON) {token, action:"upsert", rows:[[date, product_id, name, ...11 numbers], ...]}
 * @return {GoogleAppsScript.Content.TextOutput} JSON {ok, inserted, updated, skipped, unchanged, lastDate, rowCount}
 */
function doPost(e) {
  return respond(() => {
    let req;
    try { req = JSON.parse((e && e.postData && e.postData.contents) || ''); } catch (err) { req = null; }
    if (!req || typeof req !== 'object') throw new ApiError('BAD_REQUEST', 'Body must be a JSON object.');
    authorize(req.token);
    if (req.action !== 'upsert') throw new ApiError('BAD_REQUEST', 'Unknown action.');
    return upsertRows(req.rows);
  });
}

/** Runs fn and serializes the result; every failure becomes {ok:false} (Apps Script cannot set HTTP status). */
function respond(fn) {
  let out;
  try {
    out = Object.assign({ ok: true }, fn());
  } catch (err) {
    if (!(err instanceof ApiError)) console.error(err && err.stack || err);
    out = { ok: false, error: err instanceof ApiError ? err.code : 'INTERNAL', message: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function authorize(token) {
  const expected = PropertiesService.getScriptProperties().getProperty(PROP.TOKEN);
  if (!expected) throw new ApiError('NOT_CONFIGURED', 'Run "Unity Sync > Setup sync token" in the spreadsheet first.');
  if (!safeEqual(token, expected)) throw new ApiError('BAD_TOKEN', 'Invalid token.');
}

/**
 * ASSUMPTION: falling back to getActiveSpreadsheet() works for a bound script web app; the
 * primary path is the id saved by setupSyncToken.
 */
function openSpreadsheet() {
  const id = PropertiesService.getScriptProperties().getProperty(PROP.SS_ID);
  const ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new ApiError('NOT_CONFIGURED', 'Spreadsheet not found: run "Setup sync token" from the sheet menu.');
  return ss;
}

function statusPayload() {
  const ss = openSpreadsheet();
  const sheet = ss.getSheetByName(DATA_SHEET);
  const rows = sheet ? readDataRows(sheet, makeDateFormatter(ss), 3) : [];
  const products = {};
  rows.forEach((r) => { // sorted by date: newest name wins; fallback names "#id" are ignored
    const name = String(r[2] || '');
    if (name && name.charAt(0) !== '#' && r[1] !== '') products[String(r[1])] = name;
  });
  return { lastDate: lastIso(rows), rowCount: rows.length, products, spreadsheetId: ss.getId(),
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${ss.getId()}/edit`, apiVersion: API_VERSION };
}

/** Validates the payload and returns de-duplicated normalized rows (last duplicate wins). */
function parseIncomingRows(rows) {
  if (!Array.isArray(rows)) throw new ApiError('BAD_REQUEST', 'rows must be an array.');
  if (rows.length > MAX_ROWS_PER_REQUEST) throw new ApiError('BAD_REQUEST', `Too many rows (max ${MAX_ROWS_PER_REQUEST}).`);
  const noDates = () => '';
  return dedupeRows(rows.map((raw, i) => {
    const res = buildRow(raw, noDates);
    if (res.error) throw new ApiError('BAD_REQUEST', `Row ${i}: ${res.error}.`);
    return res.row;
  }));
}

function upsertRows(rawRows) {
  const incoming = parseIncomingRows(rawRows);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) throw new ApiError('BUSY', 'Another write is in progress, retry later.');
  try {
    const ss = openSpreadsheet();
    const sheet = ensureDataSheet(ss);
    const existing = readDataRows(sheet, makeDateFormatter(ss));
    const m = mergeRows(existing, incoming, 'upsert');
    writeDataRows(sheet, m.rows, m.start);
    SpreadsheetApp.flush();
    return { inserted: m.inserted, updated: m.updated, skipped: m.skipped, unchanged: m.unchanged,
      lastDate: lastIso(m.rows), rowCount: m.rows.length };
  } finally {
    lock.releaseLock();
  }
}

// ============================================================================
// Legacy migration
// ============================================================================

/** Menu entry: copies rows of every `YYYY_data` sheet into `data` (existing `data` rows win). */
function migrateLegacySheets() {
  const ui = SpreadsheetApp.getUi();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) { ui.alert(LABELS.alerts.busy); return; }
  try {
    ui.alert(LABELS.menu.migrate, LABELS.alerts.migrated(migrateLegacy(SpreadsheetApp.getActiveSpreadsheet())), ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Migration core (legacy sheets are read, never modified or deleted).
 * Legacy values may be strings with comma decimals or text dates: they are normalized first.
 * @return {{sheets:string[], read:number, invalid:number, duplicates:number, inserted:number, alreadyPresent:number}}
 */
function migrateLegacy(ss) {
  const fmt = makeDateFormatter(ss);
  const sheets = ss.getSheets().filter((s) => LEGACY_SHEET_RE.test(s.getName()))
    .sort((a, b) => (a.getName() < b.getName() ? -1 : 1)); // later years win on duplicate keys
  const parsed = [];
  let read = 0, invalid = 0;
  sheets.forEach((sh) => {
    const n = sh.getLastRow();
    if (n < 2) return;
    sh.getRange(2, 1, n - 1, DATA_COLUMNS.length).getValues().forEach((raw) => {
      if (raw.every((c) => c === '')) return;
      read++;
      const res = buildRow(raw, fmt);
      if (res.row) parsed.push(res.row); else invalid++;
    });
  });
  const unique = dedupeRows(parsed);
  const sheet = ensureDataSheet(ss);
  const m = mergeRows(readDataRows(sheet, fmt), unique, 'insertOnly');
  writeDataRows(sheet, m.rows, m.start);
  SpreadsheetApp.flush();
  return { sheets: sheets.map((s) => s.getName()), read, invalid, duplicates: parsed.length - unique.length,
    inserted: m.inserted, alreadyPresent: m.unchanged };
}

// ============================================================================
// Dashboard
// ============================================================================

/** Computes dashboard row offsets from the layout constants. */
function layout() {
  const L = {};
  let r = 4;
  const take = (name, n) => { L[name] = r; r += n; };
  take('kpi', 4); take('l30Title', 1); take('l30Kpi', 4); take('l30ChartTitle', 1); take('l30Chart', CHART_ROWS + 1);
  take('topTitle', 1); take('topHead', 1); take('top', TOP_N + 1);
  take('monthTitle', 1); take('monthChart', CHART_ROWS + 1); take('trafficTitle', 1); take('trafficChart', CHART_ROWS + 1);
  take('prodTitle', 1); take('prodHead', 1); take('prod', PRODUCT_ROWS + 1);
  take('yearTitle', 1); take('yearHead', 1); take('year', YEAR_ROWS + 1); take('notes', 1);
  return L;
}

/** (Re)builds the Dashboard sheet and the hidden _dash helper sheet. Everything is formulas. */
function buildDashboard() {
  const ss = SpreadsheetApp.getActive();
  ensureDataSheet(ss);
  const help = ss.getSheetByName(HELP) || ss.insertSheet(HELP);
  help.clear();
  const needCols = COL.pivot + PIVOT_COLS;
  if (help.getMaxColumns() < needCols) help.insertColumnsAfter(help.getMaxColumns(), needCols - help.getMaxColumns());
  const dash = ss.getSheetByName(DASH) || ss.insertSheet(DASH, 0);
  dash.getCharts().forEach((c) => dash.removeChart(c));
  dash.clear();
  dash.clearConditionalFormatRules();

  const L = layout();
  writeHelper(help);
  writeDashboard(dash, L);
  const semi = needsSemicolons(help);
  [help, dash].forEach((s) => fixLocale(s, semi));
  SpreadsheetApp.flush();
  addCharts(dash, help, L);
  help.hideSheet();
  dash.activate();
}

// Open-ended column range inside _dash (rows 2..end), and with sheet prefix for Dashboard formulas.
const lr = (l) => `${l}2:${l}`;
const hr = (l) => `${HELP}!${l}2:${l}`;
const hc = (l, row) => `${HELP}!${l}${row}`;

/** Writes the _dash aggregates. ASSUMPTION: LET/LAMBDA/MAP/HSTACK/CHOOSECOLS/SEQUENCE exist in the sheet's locale. */
function writeHelper(help) {
  const Hh = LABELS.help;
  const dataLet = (tail) => `=IFERROR(LET(d,${DATA_SHEET}!A2:N,f,FILTER(d,CHOOSECOLS(d,1)<>""),dt,CHOOSECOLS(f,1),${tail}),"")`;
  help.getRange(1, 1, 1, 12).setValues([Hh.data]);
  // unified rows: month (text), product, sales, revenue, gross, visits, wishlist, cart, free
  help.getRange('A2').setFormula(dataLet('HSTACK(ARRAYFORMULA(IF(ISNUMBER(dt),YEAR(dt)&"-"&TEXT(MONTH(dt),"00"),LEFT(dt,7))),CHOOSECOLS(f,3,4,5,6,7,9,11,14))'));
  help.getRange('J2').setFormula(`=ARRAYFORMULA(IF(${lr('A')}="",,VALUE(LEFT(${lr('A')},4))))`);
  // free product = zero revenue and some free_obtained (computed in the totals block)
  help.getRange('K2').setFormula(`=ARRAYFORMULA(IF(${lr('B')}="",,IFERROR(VLOOKUP(${lr('B')},{${lr(H.tName)},${lr(H.tIsFree)}},2,FALSE),0)))`);
  help.getRange('L2').setFormula(dataLet('ARRAYFORMULA(IF(ISNUMBER(dt),dt,DATEVALUE(LEFT(dt,10))))'));

  // scalars: last date, last month, year, 30-day windows
  const sc = (i) => at(COL.scalars, i);
  help.getRange(`${sc(0)}1:${sc(5)}1`).setValues([Hh.scalars]);
  help.getRange(`${sc(0)}2:${sc(5)}2`).setFormulas([[`=IF(COUNT(${DATA_SHEET}!A2:A),MAX(${DATA_SHEET}!A2:A),TODAY()-1)`, `=YEAR(${H.last}2)&"-"&TEXT(MONTH(${H.last}2),"00")`,
    `=YEAR(${H.last}2)`, `=${H.last}2-29`, `=${H.last}2-59`, `=${H.last}2-30`]]);
  help.getRange(`${sc(0)}2`).setNumberFormat('yyyy-mm-dd');
  help.getRange(`${sc(3)}2:${sc(5)}2`).setNumberFormat('yyyy-mm-dd');

  // last 30 days vs previous 30 days (rows 5-8, cols N:P)
  const win = (val, from, to, extra) =>
    `SUMIFS(${lr(val)},${lr(H.day)},">="&${from}2,${lr(H.day)},"<="&${to}2${extra || ''})`;
  const paid = `,${lr(H.isFree)},0`;
  help.getRange(`${sc(0)}4:${sc(2)}4`).setValues([Hh.metrics.slice(0, 3)]);
  [[MROW.rev, H.rev, ''], [MROW.sales, H.sales, ''], [MROW.vis, H.vis, paid], [MROW.free, H.free, '']].forEach(([row, val, extra], i) => {
    help.getRange(`${sc(0)}${row}`).setValue(Hh.metrics[3 + i]);
    help.getRange(`${sc(1)}${row}`).setFormula('=' + win(val, H.l30From, H.last, extra));
    help.getRange(`${sc(2)}${row}`).setFormula('=' + win(val, H.p30From, H.p30To, extra));
  });

  // daily series for the last 30 days (A: date, B: label, C: revenue, D: paid visits)
  const d = (i) => at(COL.daily, i);
  help.getRange(`${d(0)}1:${d(3)}1`).setValues([Hh.daily]);
  help.getRange(`${d(0)}2`).setFormula(`=SEQUENCE(30,1,${H.l30From}2,1)`).setNumberFormat('yyyy-mm-dd');
  const days = `${d(0)}2:${d(0)}31`;
  help.getRange(`${d(1)}2`).setFormula(`=ARRAYFORMULA(TEXT(MONTH(${days}),"00")&"-"&TEXT(DAY(${days}),"00"))`);
  // SUMIFS does not spill over an array criterion: MAP evaluates it once per day.
  help.getRange(`${d(2)}2`).setFormula(`=MAP(${days},LAMBDA(x,SUMIFS(${lr(H.rev)},${lr(H.day)},x)))`);
  help.getRange(`${d(3)}2`).setFormula(`=MAP(${days},LAMBDA(x,SUMIFS(${lr(H.vis)},${lr(H.day)},x${paid})))`);

  // monthly traffic: paid visits, free-product visits, free obtained, total sales
  const q = `ARRAYFORMULA({${lr('A')},IF(${lr(H.isFree)}=1,0,${lr(H.vis)}),IF(${lr(H.isFree)}=1,${lr(H.vis)},0),${lr(H.free)},${lr(H.sales)}})`;
  const t = LABELS.trafficCols;
  help.getRange(`${at(COL.traffic, 0)}1`).setFormula(`=QUERY(${q},"select Col1,sum(Col2),sum(Col3),sum(Col4),sum(Col5) where Col1 <> '' group by Col1 ` +
    `label Col1 '${t[0]}',sum(Col2) '${t[1]}',sum(Col3) '${t[2]}',sum(Col4) '${t[3]}',sum(Col5) '${t[4]}'",0)`);

  // totals per product (+ isFree flag), ordered by revenue
  help.getRange(`${H.tName}1`).setFormula(`=QUERY(A1:I,"select B,sum(D),sum(C),sum(E),sum(F),sum(G),sum(H),sum(I) where B <> '' group by B order by sum(D) desc, sum(I) desc",1)`);
  help.getRange(`${H.tIsFree}1`).setValue(Hh.isFree);
  help.getRange(`${H.tIsFree}2`).setFormula(`=ARRAYFORMULA(IF(${lr(H.tName)}="",,IF((${lr(H.tRev)}=0)*(${lr(H.tFree)}>0),1,0)))`);

  // monthly revenue pivot, paid products only
  help.getRange(`${at(COL.pivot, 0)}1`).setFormula(`=QUERY(A1:K,"select A,sum(D) where A <> '' and K = 0 group by A pivot B",1)`);
}

/** One KPI card: 3 rows x 2 merged columns. */
function drawCard(dash, col, row, label, value, fmt, sub, subFmt) {
  const c2 = String.fromCharCode(col.charCodeAt(0) + 1);
  dash.getRange(`${col}${row}:${c2}${row + 2}`).setBackground('#f3f4f6')
    .setBorder(true, true, true, true, false, false, '#e5e7eb', SpreadsheetApp.BorderStyle.SOLID);
  [0, 1, 2].forEach((i) => dash.getRange(`${col}${row + i}:${c2}${row + i}`).merge());
  const put = (cell, v) => (String(v).charAt(0) === '=' ? cell.setFormula(v) : cell.setValue(v));
  put(dash.getRange(`${col}${row}`), label).setFontColor('#6b7280').setFontSize(9);
  dash.getRange(`${col}${row + 1}`).setFormula(value).setNumberFormat(fmt).setFontSize(20).setFontWeight('bold').setHorizontalAlignment('left');
  put(dash.getRange(`${col}${row + 2}`), sub).setNumberFormat(subFmt).setFontColor('#6b7280').setFontSize(9).setHorizontalAlignment('left');
  dash.setRowHeight(row + 1, 34);
}

function writeDashboard(dash, L) {
  const C = LABELS.cards, T = LABELS.l30;
  const sc = (i) => at(COL.scalars, i);
  dash.setHiddenGridlines(true);
  dash.setColumnWidth(1, 16);
  dash.setColumnWidths(2, 10, 118);
  dash.getRange('B1').setValue(LABELS.title).setFontSize(18).setFontWeight('bold');
  dash.getRange('B2').setFormula(`=${hc(H.last, 2)}`).setNumberFormat(LABELS.updated).setFontColor('#6b7280');

  // overall KPI cards
  const lastM = hc(H.lastMonth, 2), lastY = hc(H.lastYear, 2), lastD = hc(H.last, 2);
  const ytdCur = `SUMPRODUCT((${hr(H.year)}=${lastY})*(${hr(H.month)}<=${lastM})*${hr(H.rev)})`;
  const ytdPrev = `SUMPRODUCT((${hr(H.year)}=${lastY}-1)*(${hr(H.month)}<=(${lastY}-1)&"-"&TEXT(MONTH(${lastD}),"00"))*${hr(H.rev)})`;
  const months = LABELS.months.map((m) => `"${m}"`).join(',');
  const deltaCells = [];
  drawCard(dash, 'B', L.kpi, C.revTotal, `=SUM(${hr(H.rev)})`, '$#,##0.00', `=SUM(${hr(H.gross)})`, C.grossFmt);
  drawCard(dash, 'D', L.kpi, `="${C.ytd}"&CHOOSE(MONTH(${lastD}),${months})&" "&${lastY}`, `=${ytdCur}`, '$#,##0.00',
    `=IFERROR(${ytdCur}/${ytdPrev}-1,"")`, C.ytdSub);
  deltaCells.push(`D${L.kpi + 2}`);
  drawCard(dash, 'F', L.kpi, C.salesTotal, `=SUM(${hr(H.sales)})`, '0',
    `=IFERROR(SUM(${hr(H.sales)})/SUMIFS(${hr(H.vis)},${hr(H.isFree)},0),"")`, C.convSub);
  drawCard(dash, 'H', L.kpi, C.freeTotal, `=SUM(${hr(H.free)})`, '#,##0', C.freeSub, '@');

  // last 30 days section
  dash.getRange(`B${L.l30Title}`).setValue(T.title).setFontWeight('bold').setFontSize(12);
  dash.getRange(`C${L.l30Title}`).setFormula(`=${hc(H.l30From, 2)}`).setNumberFormat(T.from).setFontColor('#6b7280').setFontSize(9).setHorizontalAlignment('left');
  dash.getRange(`D${L.l30Title}`).setFormula(`=${lastD}`).setNumberFormat(T.to).setFontColor('#6b7280').setFontSize(9).setHorizontalAlignment('left');
  const m = (row, which) => hc(sc(which), row);
  [['B', T.rev, MROW.rev, '$#,##0.00'], ['D', T.sales, MROW.sales, '0'], ['F', T.vis, MROW.vis, '#,##0'], ['H', T.free, MROW.free, '#,##0']]
    .forEach(([col, label, row, fmt]) => {
      drawCard(dash, col, L.l30Kpi, label, `=${m(row, 1)}`, fmt, `=IFERROR(${m(row, 1)}/${m(row, 2)}-1,"")`, T.delta);
      deltaCells.push(`${col}${L.l30Kpi + 2}`);
    });
  const red = SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(0).setFontColor('#b91c1c');
  const green = SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(0).setFontColor('#15803d');
  const ranges = deltaCells.map((a) => dash.getRange(a));
  dash.setConditionalFormatRules([red.setRanges(ranges).build(), green.setRanges(ranges).build()]);
  dash.getRange(`B${L.l30ChartTitle}`).setValue(T.chart).setFontWeight('bold').setFontSize(12);

  // top products, last 30 days
  dash.getRange(`B${L.topTitle}`).setValue(T.topTitle).setFontWeight('bold').setFontSize(12);
  dash.getRange(`B${L.topHead}:F${L.topHead}`).setValues([T.topHead]);
  const win = (val, x) => `SUMIFS(${hr(val)},${hr(H.prod)},${x},${hr(H.day)},">="&s,${hr(H.day)},"<="&e)`;
  dash.getRange(`B${L.top}`).setFormula(
    `=IFERROR(LET(s,${hc(H.l30From, 2)},e,${lastD},` +
    `n,UNIQUE(FILTER(${hr(H.prod)},${hr(H.day)}>=s,${hr(H.day)}<=e)),` +
    `rev,MAP(n,LAMBDA(x,${win(H.rev, 'x')})),sal,MAP(n,LAMBDA(x,${win(H.sales, 'x')})),vis,MAP(n,LAMBDA(x,${win(H.vis, 'x')})),` +
    `t,SORT(HSTACK(n,rev,sal,vis),2,FALSE,4,FALSE),top,ARRAY_CONSTRAIN(t,MIN(${TOP_N},ROWS(t)),4),` +
    `HSTACK(top,MAP(CHOOSECOLS(top,1),CHOOSECOLS(top,3),CHOOSECOLS(top,4),` +
    `LAMBDA(a,b,c,IF(COUNTIFS(${hr(H.tName)},a,${hr(H.tIsFree)},1)>0,"",IFERROR(b/c,"")))))),"")`);
  fmtColumns(dash, L.top, TOP_N, { C: '$#,##0.00', D: '0', E: '#,##0', F: '0.00%' });

  // monthly + traffic section titles (charts are added later)
  dash.getRange(`B${L.monthTitle}`).setValue(LABELS.monthly).setFontWeight('bold').setFontSize(12);
  dash.getRange(`B${L.trafficTitle}`).setValue(LABELS.traffic).setFontWeight('bold').setFontSize(12);

  // all-time product table
  dash.getRange(`B${L.prodTitle}`).setValue(LABELS.products).setFontWeight('bold').setFontSize(12);
  dash.getRange(`B${L.prodHead}:K${L.prodHead}`).setValues([LABELS.productHead]);
  const totals = `${HELP}!${H.tName}2:${at(COL.totals, 8)}`;
  dash.getRange(`B${L.prod}`).setFormula(
    `=IFERROR(LET(p,${totals},f,FILTER(p,CHOOSECOLS(p,1)<>""),n,CHOOSECOLS(f,1),r,CHOOSECOLS(f,2),s,CHOOSECOLS(f,3),` +
    `g,CHOOSECOLS(f,4),v,CHOOSECOLS(f,5),fr,CHOOSECOLS(f,9),` +
    `ARRAY_CONSTRAIN(ARRAYFORMULA(HSTACK(n,r,IFERROR(r/SUM(r),""),s,IFERROR(g/s,""),v,IF(fr=1,"",IFERROR(s/v,"")),` +
    `CHOOSECOLS(f,6),CHOOSECOLS(f,7),CHOOSECOLS(f,8))),${PRODUCT_ROWS},10)),"")`);
  fmtColumns(dash, L.prod, PRODUCT_ROWS, { C: '$#,##0.00', D: '0.0%', E: '0', F: '$#,##0.00', G: '#,##0', H: '0.00%', I: '#,##0', J: '#,##0', K: '#,##0' });
  dash.setColumnWidth(2, 270);

  // per-year table
  dash.getRange(`B${L.yearTitle}`).setValue(LABELS.years).setFontWeight('bold').setFontSize(12);
  dash.getRange(`B${L.yearHead}:H${L.yearHead}`).setValues([LABELS.yearHead]);
  dash.getRange(`B${L.year}`).setFormula(
    `=IFERROR(LET(q,QUERY(ARRAYFORMULA({${hr(H.year)},${hr(H.rev)},${hr(H.sales)},IF(${hr(H.isFree)}=1,0,${hr(H.vis)})}),` +
    `"select Col1,sum(Col2),sum(Col3),sum(Col4) where Col1 is not null group by Col1 label sum(Col2) '',sum(Col3) '',sum(Col4) ''",0),` +
    `y,CHOOSECOLS(q,1),m,MAP(y,LAMBDA(x,COUNTUNIQUEIFS(${hr(H.month)},${hr(H.year)},x))),r,CHOOSECOLS(q,2),s,CHOOSECOLS(q,3),v,CHOOSECOLS(q,4),` +
    `ARRAY_CONSTRAIN(ARRAYFORMULA(HSTACK(y,m,r,s,IFERROR(r/m,""),v,IFERROR(s/v,""))),${YEAR_ROWS},7)),"")`);
  fmtColumns(dash, L.year, YEAR_ROWS, { B: '0', C: '0', D: '$#,##0.00', E: '0', F: '$#,##0.00', G: '#,##0', H: '0.00%' });
  dash.getRange(`B${L.year}:B${L.year + YEAR_ROWS - 1}`).setHorizontalAlignment('left');

  [`B${L.topHead}:F${L.topHead}`, `B${L.prodHead}:K${L.prodHead}`, `B${L.yearHead}:H${L.yearHead}`].forEach((a) =>
    dash.getRange(a).setFontWeight('bold').setFontColor('#6b7280').setFontSize(9)
      .setBorder(null, null, true, null, null, null, '#d1d5db', SpreadsheetApp.BorderStyle.SOLID));

  dash.getRange(`B${L.notes}`).setValue(LABELS.notesTitle).setFontWeight('bold');
  dash.getRange(`B${L.notes + 1}:B${L.notes + LABELS.notes.length}`).setValues(LABELS.notes.map((n) => [n]))
    .setFontColor('#6b7280').setFontSize(9);
}

/** Applies number formats to `rows` rows starting at `row`, given {columnLetter: format}. */
function fmtColumns(sheet, row, rows, formats) {
  Object.keys(formats).forEach((c) => sheet.getRange(`${c}${row}:${c}${row + rows - 1}`).setNumberFormat(formats[c]));
}

/**
 * Charts use open-ended ranges (no end row) so new months/products show without a rebuild.
 * ASSUMPTION: trailing empty rows of an open range are ignored by Sheets charts, and empty
 * reserved pivot columns do not add legend entries. Verify in the real sheet.
 * ASSUMPTION: Charts.ChartType.COMBO with `series` {type, targetAxisIndex} options is honored.
 */
function addCharts(dash, help, L) {
  const size = (b) => b.setOption('legend', { position: 'bottom' }).setOption('width', 1180).setOption('height', 320);
  const open = (start, width) => help.getRange(`${at(start, 0)}1:${at(start, width - 1)}`);

  dash.insertChart(size(dash.newChart().setChartType(Charts.ChartType.COMBO)
    .addRange(help.getRange(`${H.dLabel}1:${H.dVis}31`)).setNumHeaders(1)
    .setOption('seriesType', 'bars')
    .setOption('series', { 0: { type: 'bars', targetAxisIndex: 0 }, 1: { type: 'line', targetAxisIndex: 1 } })
    .setOption('vAxes', { 0: { format: '$#,##0' }, 1: { format: '#,##0' } }))
    .setPosition(L.l30Chart, 2, 0, 0).build());

  dash.insertChart(size(dash.newChart().asColumnChart().addRange(open(COL.pivot, PIVOT_COLS)).setNumHeaders(1).setStacked()
    .setOption('vAxis', { format: '$#,##0' }))
    .setPosition(L.monthChart, 2, 0, 0).build());

  // traffic as lines (left axis) + total sales as columns (right axis: a much smaller scale)
  dash.insertChart(size(dash.newChart().setChartType(Charts.ChartType.COMBO)
    .addRange(open(COL.traffic, 5)).setNumHeaders(1)
    // Sheets ignores `seriesType` for the first series of a combo: set every series explicitly
    .setOption('series', { 0: { type: 'line' }, 1: { type: 'line' }, 2: { type: 'line' },
      3: { type: 'bars', targetAxisIndex: 1 } })
    .setOption('vAxes', { 0: { format: '#,##0' }, 1: { format: '0' } }))
    .setPosition(L.trafficChart, 2, 0, 0).build());
}

// ============================================================================
// Locale handling
// ============================================================================

// A sheet in a ';' locale (e.g. Italian) rejects formulas written with ',': setFormula stores the
// text as-is, so formulas are converted after being written. NOTE: formulas must not contain
// decimal literals (use integers only).

/** True when the spreadsheet locale expects ';' as argument separator. */
function needsSemicolons(sheet) {
  const c = sheet.getRange(PROBE_CELL);
  c.setFormula('=SUM(1,2)');
  SpreadsheetApp.flush();
  const ok = c.getValue() === 3;
  c.clearContent();
  return !ok;
}

/** ',' -> ';' outside strings; inside {} array literals ',' -> '\' (column separator). */
function toLocaleFormula(f) {
  let out = '', inStr = false;
  const stack = [];
  for (const ch of f) {
    if (ch === '"') { inStr = !inStr; out += ch; continue; }
    if (inStr) { out += ch; continue; }
    if (ch === '(' || ch === '{') stack.push(ch);
    else if (ch === ')' || ch === '}') stack.pop();
    if (ch === ',') { out += stack[stack.length - 1] === '{' ? '\\' : ';'; continue; }
    out += ch;
  }
  return out;
}

/** Rewrites every formula of the sheet for a ';' locale (no-op otherwise). */
function fixLocale(sheet, semi) {
  if (!semi) return;
  sheet.getDataRange().getFormulas().forEach((row, i) => row.forEach((f, j) => {
    if (f && f.includes(',')) sheet.getRange(i + 1, j + 1).setFormula(toLocaleFormula(f));
  }));
}
