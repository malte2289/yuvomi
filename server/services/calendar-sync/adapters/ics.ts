/**
 * Module: calendar sync, subscribed feeds
 * Purpose: a feed is one calendar that is only read, and always completely. Fetching
 *          and expanding it is the business of ics-subscription.js.
 */
import { createLogger } from '../../../logger.js';
import { readDefaultAssignees } from '../../default-assignees.js';
import { providerStatusOf } from '../../ics-parser.js';
import { connectionId } from '../state.ts';
import { STORED_COLUMNS } from '../store.ts';
import type { Conn, Connection, Incoming, Place, Reading, Row } from '../types.ts';

const log = createLogger('ICS');

export interface Feed {
  /** The occurrences within the window. */
  events: Row[];
  /** How many events the feed holds, also outside the window. */
  total: number;
  etag: string | null;
  lastModified: string | null;
}

/** @param load null: the feed is unchanged since the last read */
export function icsConnection(conn: Conn, subscription: Row, load: () => Promise<Feed | null>): Connection {
  const { id, name, url } = subscription;
  const current = conn.prepare('SELECT 1 FROM ics_subscriptions WHERE id = ? AND url = ?');
  return {
    id: connectionId('ics', id), name,
    active: () => !!current.get(id, url),
    openSession: async (run) => ({
      readsChanges: false,
      calendars: [{
        name,
        async readEvents() {
          const feed = await run.request(load);
          return feed && readingOf(conn, subscription, feed);
        },
      }],
      finish(problems) {
        if (!problems.length) conn.prepare('UPDATE ics_subscriptions SET last_sync = ? WHERE id = ?').run(new Date().toISOString(), id);
      },
    }),
  };
}

function readingOf(conn: Conn, { id, name, created_by: createdBy }: Row, { events, total, etag, lastModified }: Feed): Reading {
  const people = readDefaultAssignees(conn, 'subscription', id) as number[];
  const find = conn.prepare(`SELECT ${STORED_COLUMNS} FROM calendar_events WHERE subscription_id = ? AND external_calendar_id = ?`);
  const owner = conn.prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1');
  const keepOriginal = conn.prepare('UPDATE calendar_events SET feed_original = ? WHERE id = ? AND feed_original IS NOT ?');
  /** What an event edited here goes back to. */
  const original = ({ title, description, start, end, allDay, location, color }: Incoming): string => JSON.stringify({
    title, description, start_datetime: start, end_datetime: end, all_day: allDay ? 1 : 0, location, color,
  });
  const place: Place = {
    conn, source: 'ics', accountId: null, calRefId: null,
    columns: { subscription_id: () => id, feed_original: original },
    createdBy: () => createdBy ?? (owner.get() as Row | undefined)?.id ?? null,
    people: () => people,
    find: (event) => (find.get(id, event.id) as Row | undefined) ?? null,
    keeps: (row) => !!row.user_modified,
    stored(event, rowId, before) {
      if (before) keepOriginal.run(original(event), rowId, original(event));
      return false;
    },
  };
  return {
    place,
    events: events.map((event) => ({
      id: event.uid, title: event.summary ?? null, description: event.description ?? null, location: event.location ?? null,
      color: event.color ?? null, start: event.dtstart ?? null, end: event.dtend ?? null, allDay: event.allDay,
      // Occurrences are stored one by one in their own time, without the zone of the series.
      zone: null, rule: event.rrule ?? null, status: providerStatusOf(event as never) as string | null, raw: event,
    })),
    afterStoring({ seen, changed, failed }) {
      let removed = 0;
      if (total > 0) {
        removed = conn.prepare(`
          DELETE FROM calendar_events
          WHERE subscription_id = ? AND user_modified = 0 AND external_calendar_id NOT IN (SELECT value FROM json_each(?))
        `).run(id, JSON.stringify(events.map((event) => event.uid))).changes;
      } else {
        // Looks the same as a broken export; emptying the calendar for it would lose everything.
        log.warn(`Subscription ${id} (${name}): the feed holds no event, keeping what is here.`);
      }
      // With the marks of this answer the server would say "unchanged" and the rest never come.
      if (!failed.length) {
        conn.prepare(`
          UPDATE ics_subscriptions SET etag = ?, last_modified = ? WHERE id = ? AND (etag IS NOT ? OR last_modified IS NOT ?)
        `).run(etag, lastModified, id, etag, lastModified);
      }
      const count = changed.size + removed;
      log[count ? 'info' : 'debug'](`Subscription ${id} (${name}): ${seen} events seen, ${count} changed.`);
    },
  };
}
