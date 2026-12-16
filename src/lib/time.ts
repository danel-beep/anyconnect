/**
 * Calendar arithmetic for the hub. The hub keeps every moment in UTC and does not know the user's
 * zone; texts for the AI carry full UTC moments so the AI can say them in the user's own time.
 */

/**
 * `date` plus `months` calendar months in UTC, kept on the last day of a shorter month: Jan 31 + 1
 * month is Feb 28 (29 in a leap year), Feb 29 + 12 months is Feb 28. The time of day is kept.
 */
export function addMonths(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const out = new Date(date);
  out.setUTCFullYear(y, m, Math.min(date.getUTCDate(), lastDay));
  return out;
}

/** A moment for AI-facing text and tool results: "2027-01-01T00:00:00Z" (seconds, no millis). */
export const utcMoment = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
