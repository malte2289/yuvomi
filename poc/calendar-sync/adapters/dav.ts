/** CalDAV and iCloud: one protocol, one adapter, two ways to configure it. */
import { upsertExternalCalendar } from '../../../server/services/google-calendar/client.js';
import { icsFieldsForEvent } from '../../../server/services/caldav-outbound.js';
import { buildCalDAVICS } from '../../../server/services/caldav-sync/uploads.js';
import { supportsComponent } from '../../../server/utils/caldav-client.js';
import { patchICSEvent } from '../../../server/utils/ics-patch.js';
import { householdTimeZone } from '../../../server/utils/timezone.js';
import { rowOutbox } from '../outbox.ts';
import type { Adapter, Connection, Db, RemoteCalendar, Row, Writer } from '../types.ts';
import { eventsFromIcs } from './ics-events.ts';

export type DavClient = (account: { caldav_url: string; username: string; password: string }) => Promise<any>;

function davAdapter(db: Db, connect: () => Promise<any>): Adapter {
  let client: any;
  const fileUrl = (calendarId: string, key: string): string => new URL(`${encodeURIComponent(key)}.ics`, calendarId).href;

  const write: Writer = {
    idFor: (key) => key,
    async create(calendarId, row, key, signal) {
      const ref = { id: key, calendarId, url: fileUrl(calendarId, key) };
      try {
        await client.createCalendarObject({
          calendar: { url: calendarId }, filename: `${encodeURIComponent(key)}.ics`, iCalString: buildCalDAVICS(db, row, householdTimeZone(db) as any),
        });
      } catch (err: any) {
        // 412: the file exists, so an earlier answer got lost.
        if (err?.status !== 412) throw err;
        return write.update(ref, row, signal);
      }
      return ref;
    },
    async update(ref, row) {
      if (ref.id.includes('::')) throw notCovered();
      const [object] = await client.fetchCalendarObjects({ calendar: { url: ref.calendarId }, objectUrls: [ref.url] });
      if (!object) throw Object.assign(new Error('The event no longer exists'), { status: 404 });
      // Patch instead of rebuild: guests, alarms and foreign fields stay as they are.
      const { fields, tzid } = icsFieldsForEvent(row, householdTimeZone(db));
      const data = patchICSEvent(object.data, ref.id, fields, { tzid });
      await client.updateCalendarObject({ calendarObject: { url: ref.url, etag: object.etag, data } });
      return ref;
    },
    async remove(ref) {
      if (ref.id.includes('::')) throw notCovered();
      await client.deleteCalendarObject({ calendarObject: { url: ref.url, etag: ref.version ?? undefined } });
    },
  };

  return {
    async calendars() {
      client = await connect();
      const calendars = await client.fetchCalendars();
      return calendars.filter((cal: Row) => supportsComponent(cal, 'VEVENT')).map((cal: Row): RemoteCalendar => ({
        id: cal.url, name: String(cal.displayName || cal.url), color: cal.calendarColor ?? null, version: cal.ctag ?? null,
      }));
    },
    async read(calendar, cursor) {
      if (calendar.version && calendar.version === cursor) return null;
      const objects = await client.fetchCalendarObjects({ calendar: { url: calendar.id } });
      return {
        events: objects.flatMap((object: Row) => eventsFromIcs(object.data ?? '', object.url)),
        gone: [], full: true, cursor: calendar.version ?? null,
      };
    },
    write,
  };
}

/** Taking one changed date out of a series file is a fix of its own, not part of this proof of concept. */
const notCovered = (): Error => Object.assign(new Error('Changing one date of a foreign series is not covered here'), { status: 400 });

export function caldavConnections(db: Db, connect: DavClient): Connection[] {
  return db.prepare('SELECT * FROM caldav_accounts ORDER BY id').all().map((account: Row): Connection => ({
    id: `caldav:${account.id}`, source: 'caldav', accountId: account.id, subscriptionId: null,
    adapter: davAdapter(db, () => connect(account as any)),
    outbox: rowOutbox({
      source: 'caldav', accountId: account.id,
      waiting: () => db.prepare("SELECT * FROM calendar_events WHERE external_source = 'local' AND target_caldav_account_id = ?")
        .all(account.id).map((row: Row) => ({ row, calendarId: row.target_caldav_calendar_url })),
    }),
    selected(calendars) {
      const enabled = db.prepare('SELECT calendar_url FROM caldav_calendar_selection WHERE account_id = ? AND enabled = 1')
        .all(account.id).map((row: Row) => row.calendar_url);
      return calendars.filter((calendar) => enabled.includes(calendar.id));
    },
    calendarRef: (calendar) => upsertExternalCalendar(db, 'caldav', calendar.id, calendar.name, calendar.color),
    active: () => !!db.prepare('SELECT 1 FROM caldav_accounts WHERE id = ?').get(account.id),
  }));
}

export function icloudConnections(db: Db, connect: DavClient): Connection[] {
  const setting = (key: string): string | undefined => db.prepare('SELECT value FROM sync_config WHERE key = ?').get(key)?.value;
  const url = setting('apple_caldav_url');
  if (!url) return [];
  const adapter = davAdapter(db, () => connect({
    caldav_url: url, username: setting('apple_username') ?? '', password: setting('apple_app_password') ?? '',
  }));
  // Local events go to the first calendar, as today.
  let first: RemoteCalendar | undefined;
  return [{
    id: 'icloud', source: 'apple', accountId: null, subscriptionId: null, adapter,
    outbox: rowOutbox({
      source: 'apple',
      waiting: () => (first ? db.prepare(`
        SELECT * FROM calendar_events WHERE external_source = 'local' AND recurrence_parent_id IS NULL
          AND target_google_calendar_id IS NULL AND target_caldav_account_id IS NULL AND target_outlook_account_id IS NULL
      `).all().map((row: Row) => ({ row, calendarId: first!.id })) : []),
    }),
    selected: (calendars) => calendars,
    calendarRef(calendar) {
      first ??= calendar;
      return upsertExternalCalendar(db, 'apple', calendar.id, calendar.name, calendar.color);
    },
    active: () => setting('apple_caldav_url') === url,
  }];
}
