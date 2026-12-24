/** ICS feeds: read only, so there is no `write` and no outbox. */
import type { Connection, Db, Row } from '../types.ts';
import { eventsFromIcs } from './ics-events.ts';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function feedConnections(db: Db, load: Fetch): Connection[] {
  return db.prepare('SELECT * FROM ics_subscriptions ORDER BY id').all().map((feed: Row): Connection => ({
    id: `ics:${feed.id}`, source: 'ics', accountId: null, subscriptionId: feed.id, outbox: null,
    adapter: {
      // A feed is one calendar and has no list to ask for.
      calendars: async () => [{ id: feed.url, name: feed.name, color: feed.color }],
      async read(calendar, cursor, signal) {
        const answer = await load(calendar.id, { signal, headers: cursor ? { 'If-None-Match': cursor } : {} });
        if (answer.status === 304) return null;
        if (!answer.ok) throw Object.assign(new Error(`HTTP ${answer.status}`), { status: answer.status });
        const text = await answer.text();
        if (!/^\s*BEGIN:VCALENDAR/i.test(text)) throw new Error('The answer is not a calendar');
        return { events: eventsFromIcs(text), gone: [], full: true, cursor: answer.headers.get('etag') };
      },
    },
    selected: (calendars) => calendars, calendarRef: () => null,
    active: () => !!db.prepare('SELECT 1 FROM ics_subscriptions WHERE id = ?').get(feed.id),
  }));
}
