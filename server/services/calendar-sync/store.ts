/**
 * Module: calendar sync, from a provider's events to rows
 * Purpose: the one place that writes incoming events, for every provider. It keeps
 *          what the household changed, recognises Yuvomi's own times when they come
 *          back, and writes only what differs: an UPDATE costs the search index and
 *          its triggers even if it changes nothing.
 */
import { createLogger } from '../../logger.js';
import { withTx } from '../../db/tx.ts';
import { followInboundStartChange } from '../calendar-occurrence-overrides.js';
import { authoredAfterInbound } from '../outbound-dtstart.js';
import { isEcho } from '../outbound-echo.js';
import { assignNewOverride, reassignDefaultOnCalendarMove } from '../sync-assignment.js';
import type { Incoming, Place, Row, Stored } from './types.ts';

const log = createLogger('CalendarSync');

/** Events per transaction. In between the app answers other requests. */
const BATCH = 50;

/** What `Place.find` has to select for the row it returns. */
export const STORED_COLUMNS = `id, outbound_dirty, calendar_ref_id, start_datetime, end_datetime, all_day, recurrence_rule, tzid,
  series_authored, outbound_snapshot, user_modified, color, color_modified, external_object_url, caldav_account_id`;

const CONTENT = ['title', 'description', 'start_datetime', 'end_datetime', 'all_day', 'location', 'recurrence_rule', 'tzid',
  'calendar_ref_id', 'series_authored'] as const;
/** Columns with a rule of their own: a colour set here stays, and an address is never lost. */
const COLOR = 'CASE WHEN color_modified = 0 THEN ? ELSE color END';
const ADDRESS = 'COALESCE(?, external_object_url)';

function writer({ conn, source, accountId, calRefId, createdBy, people, columns = {}, keeps, seriesRowId }: Place) {
  const update = conn.prepare(`
    UPDATE calendar_events
    SET ${CONTENT.map((column) => `${column} = ?`).join(', ')}, color = ${COLOR}, external_object_url = ${ADDRESS}
    WHERE id = ? AND (${CONTENT.map((column) => `${column} IS NOT ?`).join(' OR ')}
      OR color IS NOT ${COLOR} OR external_object_url IS NOT ${ADDRESS})
  `);
  const updateStatus = conn.prepare('UPDATE calendar_events SET provider_status = ? WHERE id = ? AND provider_status IS NOT ?');
  const more = Object.keys(columns);
  const insert = conn.prepare(`
    INSERT INTO calendar_events
      (title, description, start_datetime, end_datetime, all_day, location, recurrence_rule, tzid, calendar_ref_id, series_authored,
       color, external_object_url, external_calendar_id, external_source, caldav_account_id, provider_status, created_by${more.map((name) => `, ${name}`).join('')})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${', ?'.repeat(more.length)})
  `);

  return (event: Incoming, row: Row | null): { id: number; changed: boolean } | null => {
    const echo = !!row && isEcho(row, event);
    const when = echo
      ? { start: row.start_datetime, end: row.end_datetime, allDay: !!row.all_day, rule: row.recurrence_rule, zone: row.tzid }
      : event;
    let authored = 0;
    if (row) {
      authored = echo ? row.series_authored
        : authoredAfterInbound(row as Parameters<typeof authoredAfterInbound>[0], { start_datetime: event.start, recurrence_rule: event.rule });
    }
    const values = [event.title, event.description, when.start, when.end, when.allDay ? 1 : 0, event.location, when.rule,
      when.zone, calRefId, authored, event.color, event.url ?? null];

    if (!row) {
      const owner = createdBy();
      if (owner === null) return null;
      const id = Number(insert.run(...values, event.id, source, accountId, event.status ?? null, owner,
        ...more.map((column) => columns[column]!(event))).lastInsertRowid);
      assignNewOverride(conn, id, seriesRowId?.(event) ?? null, people());
      return { id, changed: true };
    }
    const id: number = row.id;
    let changed = false;
    if (!keeps?.(row)) {
      changed = update.run(...values, id, ...values).changes > 0;
      if (changed) followInboundStartChange(conn, id, row.start_datetime, when.start);
      reassignDefaultOnCalendarMove(conn, id, {
        fromCalRefId: row.calendar_ref_id, toCalRefId: calRefId, toDefaultUserIds: people(),
      } as Parameters<typeof reassignDefaultOnCalendarMove>[2]);
    }
    if (event.status !== undefined && updateStatus.run(event.status, id, event.status).changes > 0) changed = true;
    return { id, changed };
  };
}

/**
 * Stores events batch by batch and yields in between. An event that fails is left
 * out as a whole and named in the result; the others go on.
 */
export function* storeSteps(place: Place, events: Incoming[]): Generator<void, Stored> {
  const write = writer(place);
  const result: Stored = { seen: 0, changed: new Set(), failed: [] };
  const failed = new Set<string>();

  const storeOne = (event: Incoming): void => {
    if (place.handled?.(event)) return;
    const row = place.find(event);
    if (row === false) return;
    // A local change that still has to go out wins.
    if (row?.outbound_dirty) { result.seen++; return; }
    const written = write(event, row);
    if (!written) return;
    const more = place.stored?.(event, written.id, row) ?? false;
    result.seen++;
    if (written.changed || more) result.changed.add(written.id);
  };

  for (let at = 0; at < events.length; at += BATCH) {
    if (at) yield;
    withTx(place.conn, () => {
      for (const event of events.slice(at, at + BATCH)) {
        try {
          withTx(place.conn, () => storeOne(event));
          failed.delete(event.id);
        } catch (err) {
          log.error(`[${place.source}] Upsert error for event ${event.id}:`, (err as Error).message);
          failed.add(event.id);
        }
      }
    });
  }
  result.failed = [...failed];
  return result;
}

/** Everything at once, for callers that hold no request open. */
export function storeNow(place: Place, events: Incoming[]): Stored {
  const steps = storeSteps(place, events);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}
