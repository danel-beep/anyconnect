/**
 * Time helpers shared by builtin connectors: wall-clock times in IANA zones (DST included) and the
 * whole-day bounds of services that filter by date only. Pure, no I/O.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The widest UTC offsets in use are UTC−12 and UTC+14. */
const MAX_OFFSET_MS = 14 * HOUR;

/** UTC offset of `zone` at the moment `utcMs` in milliseconds (east of UTC is positive). */
export function zoneOffsetMs(zone: string, utcMs: number): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(new Date(utcMs))
    .find((p) => p.type === 'timeZoneName')?.value;
  const match = name?.match(/^GMT([+-])(\d{2}):?(\d{2})?(?::?(\d{2}))?$/);
  if (!match) return 0;
  const [, sign, h, m, s] = match;
  return (sign === '-' ? -1 : 1) * ((Number(h) * 60 + Number(m ?? 0)) * 60 + Number(s ?? 0)) * 1000;
}

/** "+05:45" for an offset in milliseconds. */
export function formatOffset(ms: number): string {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `${ms < 0 ? '-' : '+'}${hh}:${mm}`;
}

/**
 * The moment a wall-clock time (`YYYY-MM-DDTHH:MM[:SS]`, no offset) happens in `zone`. Like
 * Temporal's "compatible" rule: a time repeated when clocks go back is the first of the two, a
 * time skipped when clocks go forward moves forward by the gap (02:30 → 03:30). NaN when invalid.
 */
export function zonedInstant(wall: string, zone: string): number {
  const asUtc = Date.parse(`${wall}Z`);
  // Date.parse rolls impossible days over (Feb 29 2026 → Mar 1): those are invalid too.
  if (Number.isNaN(asUtc) || new Date(asUtc).toISOString().slice(0, 16) !== wall.slice(0, 16))
    return Number.NaN;
  // Offsets a day either side: a zone changes its offset at most once in that window.
  const before = zoneOffsetMs(zone, asUtc - DAY);
  const after = zoneOffsetMs(zone, asUtc + DAY);
  const fits = (offset: number) => zoneOffsetMs(zone, asUtc - offset) === offset;
  const earlier = Math.max(before, after);
  const later = Math.min(before, after);
  if (fits(earlier)) return asUtc - earlier;
  if (fits(later)) return asUtc - later;
  // In the gap: read the time with the offset from before the change, which lands after the gap.
  return asUtc - before;
}

/**
 * A wall-clock time in `zone` as RFC 3339 with that zone's offset at that moment, so it is never
 * ambiguous. A time skipped by a clock change comes out as the time after the gap. Undefined when
 * the input is not a valid wall-clock time.
 */
export function zonedRfc3339(wall: string, zone: string): string | undefined {
  const at = zonedInstant(wall, zone);
  if (Number.isNaN(at)) return undefined;
  const offset = zoneOffsetMs(zone, at);
  const local = new Date(at + offset).toISOString().slice(0, 19);
  return `${local}${formatOffset(offset)}`;
}

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * First day (YYYY-MM-DD) for a service that filters by whole days ("received on or after") and
 * may read the date in the mailbox's own zone: early enough for any zone. The caller keeps only
 * the items at or after the exact moment.
 */
export function firstDayFrom(value: string): string {
  const at = Date.parse(value);
  return Number.isNaN(at) ? value.slice(0, 10) : utcDate(at - MAX_OFFSET_MS);
}

/**
 * Exclusive day bound ("received before") that keeps the moment `value` in any zone. The caller
 * keeps only the items at or before the exact moment.
 */
export function dayAfterUntil(value: string): string {
  const at = Date.parse(value);
  if (Number.isNaN(at)) {
    const d = new Date(`${value.slice(0, 10)}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? value.slice(0, 10) : utcDate(d.getTime() + DAY);
  }
  return utcDate(at + MAX_OFFSET_MS + DAY);
}

/** The day before a YYYY-MM-DD day. */
export const dayBefore = (day: string) => utcDate(Date.parse(`${day}T00:00:00Z`) - DAY);
