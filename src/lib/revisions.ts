import { type AnyColumn, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from './errors.js';

/**
 * Edits from several places at once (two windows, a teammate, an AI app): optimistic concurrency on
 * a row's `revision` column (see `revision()` in src/db/schema.ts).
 *
 * - A form sends back the revision it was opened with; a save over a newer change is refused with
 *   {@link editConflict} instead of silently undoing it.
 * - A change that names no revision (a chat tool or API call that sets some fields) is merged into the
 *   newest row: the write only lands on the row it was computed from, and is recomputed when another
 *   writer got there first, so two partial changes both stay.
 */

export const EDIT_CONFLICT = 'edit_conflict';

export const editConflict = (what: string): AppError =>
  new AppError(
    409,
    EDIT_CONFLICT,
    `${what} was changed elsewhere after this form was opened. Look at the current version and make the change again.`,
  );

export const isEditConflict = (error: unknown): boolean =>
  error instanceof AppError && error.code === EDIT_CONFLICT;

/** The revision a posted form was opened with; none (old page, no field) means the save is not checked. */
export function formRevision(value: string | undefined): number | undefined {
  const parsed = z.coerce.number().int().min(0).safeParse(value);
  return value === undefined || value === '' || !parsed.success ? undefined : parsed.data;
}

/** Throws when the caller opened an older version of the row than the one it now has. */
export function checkRevision(what: string, current: number, expected: number | undefined): void {
  if (expected !== undefined && expected !== current) throw editConflict(what);
}

/** `set({ revision: nextRevision(table.revision) })`: every change through a service adds one. */
export const nextRevision = (column: AnyColumn): SQL<number> => sql<number>`${column} + 1`;

/**
 * Runs a read-compute-write `attempt` until its write lands. The attempt reads the row (throwing
 * not-found when it is gone), calls {@link checkRevision} with the caller's revision, and writes only
 * `where revision = <the one it read>`; it returns undefined when that write matched no row, i.e.
 * someone changed the row in between. Then it runs again on the newer row: with a caller revision that
 * now fails the check (a conflict), without one the change is recomputed on top.
 */
export async function untilWritten<T>(what: string, attempt: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const result = await attempt();
    if (result !== undefined) return result;
  }
  // Only under a storm of writes to one row: the caller can try again.
  throw editConflict(what);
}

const MAX_ATTEMPTS = 5;
