/** Google Calendar: reads changes by sync token, chooses the event ID itself. */
import { createHash } from 'node:crypto';
import { enabledCalendarIds, upsertExternalCalendar } from '../../../server/services/google-calendar/client.js';
import { inboundFields, localEventToGoogle } from '../../../server/services/google-calendar/fields.js';
import { rowOutbox } from '../outbox.ts';
import type { Adapter, Connection, Db, RemoteEvent, Row, Writer } from '../types.ts';

/** The part of `google.calendar('v3')` that is used. */
export type GoogleClient = { calendarList: any; events: any };

function fromGoogle(item: Row, zone: string | null): RemoteEvent {
  const { allDay, startDt, endDt, tzid, rrule } = inboundFields(item, zone);
  return {
    id: item.id, title: item.summary ?? '(untitled)', description: item.description ?? null, location: item.location ?? null,
    color: null, start: startDt, end: endDt, allDay, zone: tzid, rule: rrule,
  };
}

/** A patch leaves out nothing: a field that is empty here is cleared there. */
function toGooglePatch(db: Db, row: Row): Row {
  const body: Row = localEventToGoogle(db, row);
  const time = (value: Row): Row => ({ date: null, dateTime: null, timeZone: null, ...value });
  return {
    ...body, description: body.description ?? null, location: body.location ?? null, recurrence: body.recurrence ?? null,
    start: time(body.start), end: time(body.end),
  };
}

function googleAdapter(db: Db, client: GoogleClient): Adapter {
  const write: Writer = {
    // Google allows a-v and 0-9.
    idFor: (key) => createHash('sha256').update(key).digest('hex'),
    async create(calendarId, row, key, signal) {
      const ref = { id: write.idFor(key)!, calendarId };
      try {
        await client.events.insert({ calendarId, requestBody: { id: ref.id, ...localEventToGoogle(db, row) } }, { signal });
      } catch (err: any) {
        // 409: the ID exists, so an earlier answer got lost.
        if (err?.code !== 409) throw err;
        return write.update(ref, row, signal);
      }
      return ref;
    },
    async update(ref, row, signal) {
      await client.events.patch({ calendarId: ref.calendarId, eventId: ref.id, requestBody: toGooglePatch(db, row) }, { signal });
      return ref;
    },
    async remove(ref, signal) {
      await client.events.delete({ calendarId: ref.calendarId, eventId: ref.id }, { signal });
    },
  };

  return {
    async calendars(signal) {
      const { data } = await client.calendarList.list({}, { signal });
      return data.items.map((item: Row) => ({
        id: item.id, name: item.summary, color: item.backgroundColor ?? null, zone: item.timeZone ?? null,
      }));
    },
    async read(calendar, cursor, signal) {
      const items: Row[] = [];
      let pageToken: string | undefined;
      let next: string | null = null;
      do {
        let data: Row;
        try {
          ({ data } = await client.events.list({ calendarId: calendar.id, syncToken: cursor ?? undefined, pageToken }, { signal }));
        } catch (err: any) {
          if (err?.code === 410 && cursor) return this.read!(calendar, null, signal);
          throw err;
        }
        items.push(...data.items);
        pageToken = data.nextPageToken;
        next = data.nextSyncToken ?? next;
      } while (pageToken);
      return {
        // Changed dates of a series come as items of their own; that part is left out here.
        events: items.filter((item) => item.status !== 'cancelled' && !item.recurringEventId)
          .map((item) => fromGoogle(item, calendar.zone ?? null)),
        gone: items.filter((item) => item.status === 'cancelled').map((item) => item.id),
        full: !cursor, cursor: next,
      };
    },
    write,
  };
}

export function googleConnections(db: Db, client: GoogleClient): Connection[] {
  const connected = (): boolean => !!db.prepare("SELECT 1 FROM sync_config WHERE key = 'google_refresh_token'").get();
  if (!connected()) return [];
  return [{
    id: 'google', source: 'google', accountId: null, subscriptionId: null, adapter: googleAdapter(db, client),
    outbox: rowOutbox({
      source: 'google',
      waiting: () => db.prepare("SELECT * FROM calendar_events WHERE external_source = 'local' AND target_google_calendar_id IS NOT NULL")
        .all().map((row: Row) => ({ row, calendarId: row.target_google_calendar_id })),
    }),
    selected: (calendars) => calendars.filter((calendar) => enabledCalendarIds(db).includes(calendar.id)),
    calendarRef: (calendar) => upsertExternalCalendar(db, 'google', calendar.id, calendar.name, calendar.color),
    active: connected,
  }];
}
