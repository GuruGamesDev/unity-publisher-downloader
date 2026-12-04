/**
 * Date helpers. All "day" values are plain `YYYY-MM-DD` strings.
 * Unity analytics days are UTC; only the daily sync gate uses the local calendar day.
 */

const MS_PER_DAY = 86400000;

/** UTC calendar day of a Date. @param {Date} date @returns {string} */
export function toDay(date) {
  return date.toISOString().slice(0, 10);
}

/** @param {string} day @param {number} n days to add (may be negative) @returns {string} */
export function addDays(day, n) {
  return toDay(new Date(Date.parse(day + 'T00:00:00Z') + n * MS_PER_DAY));
}

/** First day of the month containing `day`. @param {string} day @returns {string} */
export function monthStart(day) {
  return day.slice(0, 8) + '01';
}

/** Shift a month-start day by `n` months. @param {string} day @param {number} n @returns {string} */
export function addMonths(day, n) {
  const d = new Date(Date.parse(monthStart(day) + 'T00:00:00Z'));
  d.setUTCMonth(d.getUTCMonth() + n);
  return toDay(d);
}

/** Yesterday in UTC, the last day with complete data. @param {Date} now @returns {string} */
export function yesterdayUtc(now) {
  return addDays(toDay(now), -1);
}

/** Today in the browser's local time zone (used only for the once-a-day gate). @param {Date} now @returns {string} */
export function todayLocal(now) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Inclusive list of days. Empty when start > end. @param {string} start @param {string} end @returns {string[]} */
export function eachDay(start, end) {
  const days = [];
  for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
  return days;
}

/** Unity API timestamp for the start of a day. @param {string} day @returns {string} */
export function toApiTimestamp(day) {
  return day + 'T00:00:00Z';
}
