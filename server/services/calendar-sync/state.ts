/**
 * Module: calendar sync, what is remembered per connection
 * Purpose: the last error, how long to wait, what the provider refused and what its
 *          calendars looked like. Tables: migration v301.
 */
import type { Conn, Row } from './types.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_ERROR_LENGTH = 500;
const REFUSAL_SHOWN_FOR = 7 * DAY;

export const connectionId = (source: string, accountId: number | null | undefined = null): string =>
  (accountId == null ? source : `${source}:${accountId}`);

const shorten = (err: unknown): string => String((err as Error)?.message || err).slice(0, MAX_ERROR_LENGTH);

const rowOf = (conn: Conn, id: string): Row | undefined =>
  conn.prepare('SELECT * FROM calendar_sync_connections WHERE id = ?').get(id) as Row | undefined;

/** 30 minutes after the first failure, then twice as long each time, at most a day. */
export const waitAfter = (failures: number): number => Math.min(DAY, 15 * MINUTE * 2 ** Math.min(failures, 10));

export const isWaiting = (conn: Conn, id: string, now: number): boolean => (rowOf(conn, id)?.next_attempt_at ?? 0) > now;

/** `reached`: a part worked, so the connection stays on schedule even if there was a problem. */
export function recordRun(conn: Conn, id: string, { error, reached, now }: { error: string | null; reached: boolean; now: number }): void {
  if (reached && !error) {
    // Usually there is nothing to clear, and a quiet run writes nothing.
    conn.prepare(`
      UPDATE calendar_sync_connections SET last_error = NULL, last_error_at = NULL, failures = 0, next_attempt_at = 0
      WHERE id = ? AND (last_error IS NOT NULL OR failures > 0 OR next_attempt_at > 0)
    `).run(id);
    return;
  }
  const failures = reached ? 0 : (rowOf(conn, id)?.failures ?? 0) + 1;
  conn.prepare(`
    INSERT INTO calendar_sync_connections (id, last_error, last_error_at, failures, next_attempt_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      last_error = excluded.last_error, last_error_at = excluded.last_error_at,
      failures = excluded.failures, next_attempt_at = excluded.next_attempt_at
  `).run(id, error && shorten(error), error && new Date(now).toISOString(), failures, reached ? 0 : now + waitAfter(failures));
}

export function connectionError(conn: Conn, id: string): { lastError: string | null; lastErrorAt: string | null } {
  const row = rowOf(conn, id);
  return { lastError: row?.last_error ?? null, lastErrorAt: row?.last_error_at ?? null };
}

/** After a disconnect or new sign-in data: no wait and no old error. */
export function forgetConnection(conn: Conn, id: string): void {
  conn.prepare('DELETE FROM calendar_sync_connections WHERE id = ?').run(id);
  conn.prepare('DELETE FROM calendar_sync_refusals WHERE connection_id = ?').run(id);
}

/** An event the provider does not take. The title stays out of it: a status is not checked per event. */
export function recordRefusal(conn: Conn, id: string, { eventId = null, subject = `event:${eventId}`, err }: { eventId?: number | null; subject?: string; err: unknown }): void {
  conn.prepare(`
    INSERT OR REPLACE INTO calendar_sync_refusals (connection_id, subject, event_id, error, refused_at) VALUES (?, ?, ?, ?, ?)
  `).run(id, subject, eventId, shorten(err), new Date().toISOString());
}

export function clearRefusals(conn: Conn, id: string, eventId: number): void {
  conn.prepare('DELETE FROM calendar_sync_refusals WHERE connection_id = ? AND event_id = ?').run(id, eventId);
}

/** One sentence for the status, in the wording of the other sync errors. */
export function refusalSummary(conn: Conn, id: string, now: number): string | null {
  conn.prepare('DELETE FROM calendar_sync_refusals WHERE refused_at < ?').run(new Date(now - REFUSAL_SHOWN_FOR).toISOString());
  const rows = conn.prepare('SELECT error FROM calendar_sync_refusals WHERE connection_id = ? ORDER BY refused_at DESC').all(id) as Row[];
  return rows.length ? `${rows.length} change(s) could not be sent: ${rows[0]!.error}` : null;
}

/** What server and app looked like after a run that left nothing open. */
export interface QuietState { calendars: string; rows: string; readAt: number }

/** A full read once a day covers a server whose version marks cannot be trusted. */
export function unchangedSince(conn: Conn, id: string, current: { calendars: string | null; rows: string }, now: number): boolean {
  let quiet: QuietState | null;
  try { quiet = JSON.parse(rowOf(conn, id)?.versions ?? 'null'); } catch { return false; }
  return !!quiet && current.calendars === quiet.calendars && current.rows === quiet.rows
    && now >= quiet.readAt && now - quiet.readAt < DAY;
}

export function rememberQuiet(conn: Conn, id: string, state: QuietState | null): void {
  conn.prepare(`
    INSERT INTO calendar_sync_connections (id, versions) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET versions = excluded.versions
  `).run(id, state && JSON.stringify(state));
}
