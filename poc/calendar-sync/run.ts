/**
 * Shared: one run of one connection, the same for every provider.
 *
 *   wait over? -> lock -> list calendars -> send -> read and store each calendar -> record the outcome
 */
import { cursorOf, outcomeOf, recordOutcome, saveCursor } from './state.ts';
import { sendChanges, type Step } from './send.ts';
import { storeChanges } from './store.ts';
import type { Connection, Db } from './types.ts';

export interface Result { id: string; status: 'ok' | 'problem' | 'failed' | 'waiting'; sent: number; changed: number; errors: string[] }
export interface Options {
  /** Milliseconds one request may take. */
  limit?: number;
  now?: number;
  /** "Sync now" or a new password: try even though the wait is not over. */
  force?: boolean;
}

const running = new Map<string, Promise<Result>>();

/** All connections side by side: a slow or broken one holds up nobody. */
export function runAll(db: Db, connections: Connection[], options: Options = {}): Promise<Result[]> {
  return Promise.all(connections.map((connection) => run(db, connection, options)));
}

/** A second call during a run gets the same run. */
export function run(db: Db, connection: Connection, options: Options = {}): Promise<Result> {
  const current = running.get(connection.id);
  if (current) return current;
  const started = runOnce(db, connection, options).finally(() => running.delete(connection.id));
  running.set(connection.id, started);
  return started;
}

async function runOnce(db: Db, connection: Connection, { limit = 30_000, now = Date.now(), force = false }: Options): Promise<Result> {
  const { id, adapter } = connection;
  if (!force && outcomeOf(db, id).next_attempt > now) return { id, status: 'waiting', sent: 0, changed: 0, errors: [] };

  const check = (): void => {
    if (!connection.active()) throw Object.assign(new Error('Disconnected during the run'), { name: 'Disconnected' });
  };
  // Every request goes through here: checked before, limited in time, checked after.
  const step: Step = async (request) => {
    check();
    const answer = await withLimit(limit, request);
    check();
    return answer;
  };

  const errors: string[] = [];
  // Did the server do anything for us? If not, the next attempt has to wait.
  let reached = false;
  let sent = 0;
  let changed = 0;
  try {
    const calendars = await step((signal) => adapter.calendars(signal));
    const toRead = adapter.read ? connection.selected(calendars) : [];
    for (const calendar of calendars) connection.calendarRef(calendar);

    try {
      await sendChanges(db, connection, step, () => { sent++; }, (message) => errors.push(message));
      reached = toRead.length === 0;
    } catch (err) {
      if ((err as Error).name === 'Disconnected') throw err;
      errors.push(`Sending stopped: ${(err as Error).message}`);
    }

    for (const calendar of toRead) {
      try {
        const changes = await step((signal) => adapter.read!(calendar, cursorOf(db, connection, calendar.id), signal));
        reached = true;
        if (!changes) continue;
        const stored = await storeChanges(db, connection, calendar, changes, check);
        changed += stored.changed;
        // The cursor moves only when everything is stored, so a failed event is fetched again.
        if (stored.failed) errors.push(`${calendar.name}: ${stored.failed} event(s) could not be stored`);
        else saveCursor(db, connection, calendar.id, changes.cursor);
      } catch (err) {
        if ((err as Error).name === 'Disconnected') throw err;
        errors.push(`${calendar.name}: ${(err as Error).message}`);
      }
    }
  } catch (err) {
    errors.push((err as Error).message);
    if ((err as Error).name === 'Disconnected') return { id, status: 'failed', sent, changed, errors };
  }
  recordOutcome(db, id, now, errors, reached);
  return { id, status: !reached ? 'failed' : errors.length ? 'problem' : 'ok', sent, changed, errors };
}

/** Ends after `ms` even if the client ignores the signal. */
async function withLimit<T>(ms: number, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = Object.assign(new Error(`No answer within ${ms / 1000} s`), { name: 'TimeoutError' });
    controller.abort(error);
    late.reject(error);
  }, ms);
  try {
    return await Promise.race([request(controller.signal), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}
