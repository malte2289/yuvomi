/** Shared: turns what any provider returned into rows of calendar_events. */
import { withTx } from '../../server/db/tx.ts';
import { ownUid } from '../../server/utils/own-uid.js';
import { followInboundStartChange } from '../../server/services/calendar-occurrence-overrides.js';
import { pendingDeletionUids } from '../../server/services/calendar-outbound/index.js';
import { storeImportedExceptions } from '../../server/services/imported-occurrence-key.js';
import { authoredAfterInbound } from '../../server/services/outbound-dtstart.js';
import { assignNewOverride, calendarDefaultAssignees, reassignDefaultOnCalendarMove } from '../../server/services/sync-assignment.js';
import type { Changes, Connection, Db, Job, RemoteCalendar, RemoteEvent, Row } from './types.ts';

const BATCH = 50;

/** Lets the app answer other requests. */
export const pause = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

const SCOPE = 'external_source = ? AND caldav_account_id IS ? AND subscription_id IS ?';
const MIRRORED = ['title', 'description', 'start_datetime', 'end_datetime', 'all_day', 'location', 'recurrence_rule',
  'tzid', 'calendar_ref_id', 'external_object_url', 'provider_status', 'series_authored'];
const COLOR = 'CASE WHEN color_modified = 0 THEN ? ELSE color END';

/**
 * Stores one calendar in batches and lets the app answer requests in between.
 * `check` throws when the connection is gone.
 * @returns the number of changed rows and of events that could not be stored
 */
export async function storeChanges(
  db: Db, connection: Connection, calendar: RemoteCalendar, changes: Changes, check: () => void,
): Promise<{ changed: number; failed: number }> {
  const { source, accountId, subscriptionId } = connection;
  const scope = [source, accountId, subscriptionId];
  const calendarRef = connection.calendarRef(calendar);
  const people = calendarRef === null ? [] : calendarDefaultAssignees(db, calendarRef);
  const creator = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get().id;

  const find = db.prepare(`SELECT * FROM calendar_events WHERE external_calendar_id = ? AND ${SCOPE}`);
  const insert = db.prepare(`
    INSERT INTO calendar_events (${MIRRORED.join(', ')}, color, external_calendar_id, external_source,
      caldav_account_id, subscription_id, created_by)
    VALUES (${MIRRORED.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?)`);
  // Writes nothing when nothing differs: an UPDATE costs the search index either way.
  const update = db.prepare(`
    UPDATE calendar_events SET ${MIRRORED.map((column) => `${column} = ?`).join(', ')}, color = ${COLOR}
    WHERE id = ? AND (${MIRRORED.map((column) => `${column} IS NOT ?`).join(' OR ')} OR color IS NOT ${COLOR})`);

  const own = ownUploads(db, connection, calendar.id);

  const storeOne = (event: RemoteEvent, deleted: Set<string>): boolean => {
    if (deleted.has(event.id)) return false;
    const waiting = own.get(event.id);
    if (waiting) {
      // Our own upload whose answer got lost: book it and let the next run send the current state.
      connection.outbox!.settle(db, waiting, { id: event.id, calendarId: calendar.id, url: event.url });
      db.prepare('UPDATE calendar_events SET outbound_dirty = 1 WHERE id = ?').run(waiting.eventId);
      return true;
    }
    const row: Row | undefined = find.get(event.id, ...scope);
    // A local edit that still has to go out, or one that never will (read-only feeds), wins.
    if (row?.outbound_dirty || (row?.user_modified && !connection.adapter.write)) return false;

    const values = [
      event.title, event.description, event.start, event.end, event.allDay ? 1 : 0, event.location, event.rule,
      event.zone, calendarRef, event.url ?? row?.external_object_url ?? null, event.status ?? row?.provider_status ?? null,
      row ? authoredAfterInbound(row as any, { start_datetime: event.start, recurrence_rule: event.rule }) : 0,
    ];
    let id: number;
    let changed = true;
    if (row) {
      id = row.id;
      changed = update.run(...values, event.color, id, ...values, event.color).changes > 0;
      if (changed) followInboundStartChange(db, id, row.start_datetime, event.start);
      reassignDefaultOnCalendarMove(db, id, {
        fromCalRefId: row.calendar_ref_id, toCalRefId: calendarRef, toDefaultUserIds: people,
      } as any);
    } else {
      id = Number(insert.run(...values, event.color, event.id, ...scope, creator).lastInsertRowid);
      assignNewOverride(db, id, event.seriesId ? find.get(event.seriesId, ...scope)?.id : null, people);
    }
    if (event.exceptions && storeImportedExceptions(db, id, event.exceptions) > 0) changed = true;
    return changed;
  };

  let changed = 0;
  let failed = 0;
  for (let at = 0; at < changes.events.length; at += BATCH) {
    check();
    withTx(db, () => {
      const deleted = pendingDeletionUids(db, source, { accountId } as any);
      for (const event of changes.events.slice(at, at + BATCH)) {
        try {
          if (withTx(db, () => storeOne(event, deleted))) changed++;
        } catch {
          failed++;
        }
      }
    });
    await pause();
  }

  check();
  changed += withTx(db, () => {
    const remove = db.prepare(`DELETE FROM calendar_events WHERE external_calendar_id = ? AND outbound_dirty = 0 AND ${SCOPE}`);
    return missing(db, scope, calendarRef, changes).filter((id) => remove.run(id, ...scope).changes > 0).length;
  });
  return { changed, failed };
}

/** Uploads waiting for this calendar, by the ID the provider would give them. */
function ownUploads(db: Db, connection: Connection, calendarId: string): Map<string, Job> {
  const uploads = new Map<string, Job>();
  for (const job of connection.outbox?.jobs(db) ?? []) {
    if (job.kind !== 'create' || job.calendarId !== calendarId) continue;
    const id = connection.adapter.write?.idFor(ownUid('event', job.eventId, db));
    if (id) uploads.set(id, job);
  }
  return uploads;
}

/** What was deleted at the provider. An empty answer deletes nothing. */
function missing(db: Db, scope: unknown[], calendarRef: number | null, { events, gone, full }: Changes): string[] {
  if (!full) return gone;
  if (events.length === 0) return [];
  const seen = new Set(events.map((event) => event.id));
  return db.prepare(`SELECT external_calendar_id AS id FROM calendar_events WHERE ${SCOPE} AND calendar_ref_id IS ?`)
    .all(...scope, calendarRef).map((row: Row) => row.id).filter((id: string) => !seen.has(id));
}
