/**
 * What the flow remembers per connection. The proof of concept creates these
 * tables itself; in the app they would be one migration.
 */
import { createHash } from 'node:crypto';
import type { Connection, Db, Job } from './types.ts';

export interface Outcome {
  id: string;
  last_success: string | null;
  last_error: string | null;
  failures: number;
  next_attempt: number;
}

export function createStateTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS poc_sync_outcomes (
      id TEXT PRIMARY KEY, last_success TEXT, last_error TEXT,
      failures INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS poc_sync_cursors (
      connection_id TEXT, calendar_id TEXT, cursor TEXT, PRIMARY KEY (connection_id, calendar_id));
    CREATE TABLE IF NOT EXISTS poc_sync_attempts (
      connection_id TEXT, job_key TEXT, event_id INTEGER, attempts INTEGER NOT NULL,
      error TEXT, refused INTEGER NOT NULL, PRIMARY KEY (connection_id, job_key));
  `);
}

export function outcomeOf(db: Db, id: string): Outcome {
  return db.prepare('SELECT * FROM poc_sync_outcomes WHERE id = ?').get(id)
    ?? { id, last_success: null, last_error: null, failures: 0, next_attempt: 0 };
}

const MINUTE = 60_000;

/** 30 minutes after the first failure, then twice as long each time, at most a day. */
export const waitAfter = (failures: number): number => Math.min(24 * 60, 15 * 2 ** Math.min(failures, 10)) * MINUTE;

/** `reached`: at least a part worked, so the next run stays on time even if there are errors. */
export function recordOutcome(db: Db, id: string, now: number, errors: string[], reached: boolean): void {
  const before = outcomeOf(db, id);
  const failures = reached ? 0 : before.failures + 1;
  db.prepare(`
    INSERT INTO poc_sync_outcomes (id, last_success, last_error, failures, next_attempt) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_success = excluded.last_success, last_error = excluded.last_error,
      failures = excluded.failures, next_attempt = excluded.next_attempt
  `).run(id, errors.length ? before.last_success : new Date(now).toISOString(), errors.join('; ') || null,
    failures, reached ? 0 : now + waitAfter(failures));
}

export function cursorOf(db: Db, connection: Connection, calendarId: string): string | null {
  return db.prepare('SELECT cursor FROM poc_sync_cursors WHERE connection_id = ? AND calendar_id = ?')
    .get(connection.id, calendarId)?.cursor ?? null;
}

export function saveCursor(db: Db, connection: Connection, calendarId: string, cursor: string | null): void {
  db.prepare('INSERT OR REPLACE INTO poc_sync_cursors (connection_id, calendar_id, cursor) VALUES (?, ?, ?)')
    .run(connection.id, calendarId, cursor);
}

export function attemptsOf(db: Db, connection: Connection, job: Job): { attempts: number; refused: number } {
  return db.prepare('SELECT attempts, refused FROM poc_sync_attempts WHERE connection_id = ? AND job_key = ?')
    .get(connection.id, job.key) ?? { attempts: 0, refused: 0 };
}

export function recordAttempt(db: Db, connection: Connection, job: Job, attempts: number, error: string, refused: boolean): void {
  db.prepare(`
    INSERT OR REPLACE INTO poc_sync_attempts (connection_id, job_key, event_id, attempts, error, refused)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(connection.id, job.key, job.eventId, attempts, error, refused ? 1 : 0);
}

export function clearAttempts(db: Db, connection: Connection, job: Job): void {
  db.prepare('DELETE FROM poc_sync_attempts WHERE connection_id = ? AND (job_key = ? OR event_id = ?)')
    .run(connection.id, job.key, job.eventId);
}

/** Changes a provider has refused for good: what the bell or the settings would show. */
export function refusedChanges(db: Db): { connection_id: string; event_id: number | null; error: string }[] {
  return db.prepare('SELECT connection_id, event_id, error FROM poc_sync_attempts WHERE refused = 1').all();
}

export const contentKey = (...parts: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
