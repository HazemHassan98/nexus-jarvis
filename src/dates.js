// Calendar dates are LOCAL dates. `toISOString().slice(0, 10)` gives the UTC date, which is a different day for part of
// every night anywhere outside UTC (00:00–02:00 in Cairo in winter). Use these helpers for "today", due dates, etc.
const pad = n => String(n).padStart(2, '0');

/** YYYY-MM-DD of a moment in this machine's local timezone. Date-only strings are returned unchanged. */
function localDate(d = new Date()) {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const x = d instanceof Date ? d : new Date(d);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
}

/** Local date `days` after `d` (DST-safe: steps by calendar day, not by 24 h). */
function addDays(d, days) {
  const [y, m, day] = localDate(d).split('-').map(Number);
  return localDate(new Date(y, m - 1, day + days));
}

/** Whole days from today (local) until a YYYY-MM-DD date; negative = in the past. */
function daysUntil(dateStr, now = new Date()) {
  const [y, m, d] = localDate(dateStr).split('-').map(Number);
  const [ty, tm, td] = localDate(now).split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86400000);
}

/** The IANA timezone of this machine (Node maps Windows zones to IANA names). */
const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

module.exports = { localDate, addDays, daysUntil, localTimeZone };
