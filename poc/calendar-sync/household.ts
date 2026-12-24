/**
 * A household on the app's real schema, in memory, with two calendars at each of
 * the five providers. The same few actions work at every provider.
 */
import { startWorld, type FaultyServer, type World } from './fakes.ts';
import { connectionsOf } from './registry.ts';
import { createStateTables } from './state.ts';
import { queueEventDeletion } from '../../server/services/calendar-outbound/index.js';
import type { Connection, Db, Row } from './types.ts';

const vevent = (uid: string, title: string, location: string | null): string[] => [
  'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20270101T000000Z', 'DTSTART:20270510T080000Z', 'DTEND:20270510T090000Z',
  `SUMMARY:${title}`, ...(location ? [`LOCATION:${location}`] : []), 'END:VEVENT'];
const vcalendar = (events: string[]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//demo//EN', ...events, 'END:VCALENDAR', ''].join('\r\n');

/** One provider as the demo and the contract test see it. */
export interface Provider {
  name: string;
  source: string;
  reads: boolean;
  writes: boolean;
  server: FaultyServer;
  calendars: [string, string];
  /** Somebody changes the calendar at the provider. */
  put(calendar: string, id: string, title: string, location?: string | null): void;
  removeAll(calendar: string): void;
  /** What is in the calendar at the provider. */
  events(calendar: string): { title: string; location: string | null }[];
  /** Columns that make a new event go to this calendar. */
  target(calendar: string): Row;
  disconnect(): void;
}

export interface Household {
  db: Db;
  world: World;
  providers: Provider[];
  connections(source?: string): Connection[];
  /** Somebody uses Yuvomi. */
  create(provider: Provider, calendar: string, title: string, location?: string | null): number;
  edit(id: number, fields: Row): void;
  remove(id: number): void;
  close(): Promise<void>;
}

export async function moveIn(db: Db): Promise<Household> {
  const world = await startWorld();
  createStateTables(db);
  const user = db.prepare("INSERT INTO users (username, display_name, password_hash, role) VALUES ('alex', 'Alex', 'x', 'admin') RETURNING id").get().id;
  const setting = db.prepare('INSERT OR REPLACE INTO sync_config (key, value) VALUES (?, ?)');
  const forget = (...keys: string[]): void => { for (const key of keys) db.prepare('DELETE FROM sync_config WHERE key = ?').run(key); };
  const { google, outlook, feeds } = world;

  setting.run('google_refresh_token', 'x');
  for (const id of ['Family', 'Work']) {
    google.calendars.set(id, new Map());
    db.prepare('INSERT INTO google_calendar_selection (calendar_id, name) VALUES (?, ?)').run(id, id);
    outlook.calendars.set(id, new Map());
  }
  const [davA, davB] = ['family', 'club'].map((slug) => world.caldav.dav.addCollection(slug)) as [string, string];
  const account = db.prepare("INSERT INTO caldav_accounts (name, caldav_url, username, password) VALUES ('Nextcloud', ?, 'u', 'p') RETURNING id")
    .get(world.caldav.dav.url).id;
  for (const url of [davA, davB]) db.prepare('INSERT INTO caldav_calendar_selection (account_id, calendar_url, calendar_name) VALUES (?, ?, ?)').run(account, url, url);
  const icloud = ['home', 'school'].map((slug) => world.icloud.dav.addCollection(slug)) as [string, string];
  for (const [key, value] of [['apple_caldav_url', world.icloud.dav.url], ['apple_username', 'u'], ['apple_app_password', 'p']]) setting.run(key, value);
  const outlookId = db.prepare("INSERT INTO outlook_accounts (name, access_token, refresh_token) VALUES ('Office', 'x', 'x') RETURNING id").get().id;
  const feedUrls: [string, string] = ['https://feeds.example/school.ics', 'https://feeds.example/waste.ics'];
  for (const url of feedUrls) {
    feeds.feeds.set(url, { text: vcalendar([]), version: 1 });
    db.prepare('INSERT INTO ics_subscriptions (name, url, created_by) VALUES (?, ?, ?)').run(url, url, user);
  }

  const text = (event: Row): { title: string; location: string | null } => ({ title: event.title, location: event.location || null });
  const davProvider = (name: string, source: string, fake: World['caldav'], calendars: [string, string], target: Provider['target'], disconnect: () => void): Provider => ({
    name, source, reads: true, writes: true, server: fake, calendars, target, disconnect,
    put: (calendar, id, title, location = null) => { fake.dav.putObject(calendar, `${id}.ics`, vcalendar(vevent(id, title, location))); },
    removeAll: (calendar) => { for (const file of fake.dav.objectNames(calendar)) fake.dav.removeObject(calendar, file); },
    events: (calendar) => fake.dav.objectNames(calendar).map((file: string) => {
      const data: string = fake.dav.getObject(calendar, file).data;
      return text({ title: /^SUMMARY:(.*)$/m.exec(data)?.[1]?.trim(), location: /^LOCATION:(.*)$/m.exec(data)?.[1]?.trim() });
    }),
  });
  const feedParts = new Map<string, Map<string, string[]>>(feedUrls.map((url) => [url, new Map()]));
  const rebuild = (url: string): void => {
    feeds.feeds.set(url, { text: vcalendar([...feedParts.get(url)!.values()].flat()), version: feeds.feeds.get(url)!.version + 1 });
  };

  const providers: Provider[] = [
    {
      name: 'Google', source: 'google', reads: true, writes: true, server: google, calendars: ['Family', 'Work'],
      put: (calendar, id, title, location = null) => google.put(calendar, {
        id, summary: title, ...(location && { location }), start: { dateTime: '2027-05-10T08:00:00Z' }, end: { dateTime: '2027-05-10T09:00:00Z' },
      }),
      removeAll: (calendar) => { for (const id of google.calendars.get(calendar)!.keys()) google.put(calendar, { id, status: 'cancelled' }); },
      events: (calendar) => [...google.calendars.get(calendar)!.values()].filter((item) => item.status !== 'cancelled')
        .map((item) => text({ title: item.summary, location: item.location })),
      target: (calendar) => ({ target_google_calendar_id: calendar }),
      disconnect: () => forget('google_refresh_token'),
    },
    davProvider('CalDAV', 'caldav', world.caldav, [davA, davB],
      (calendar) => ({ target_caldav_account_id: account, target_caldav_calendar_url: calendar }),
      () => { db.prepare('DELETE FROM caldav_accounts').run(); }),
    davProvider('iCloud', 'apple', world.icloud, icloud, () => ({}), () => forget('apple_caldav_url')),
    {
      name: 'Outlook', source: 'outlook', reads: false, writes: true, server: outlook, calendars: ['Family', 'Work'],
      put: () => {}, removeAll: () => {},
      events: (calendar) => [...outlook.calendars.get(calendar)!.values()].map((item) => text({ title: item.subject, location: item.location?.displayName })),
      target: (calendar) => ({ target_outlook_account_id: outlookId, target_outlook_calendar_id: calendar }),
      disconnect: () => { db.prepare('DELETE FROM outlook_accounts').run(); },
    },
    {
      name: 'ICS feed', source: 'ics', reads: true, writes: false, server: feeds, calendars: feedUrls,
      put: (url, id, title, location = null) => { feedParts.get(url)!.set(id, vevent(id, title, location)); rebuild(url); },
      removeAll: (url) => { feedParts.get(url)!.clear(); rebuild(url); },
      events: () => [], target: () => ({}),
      disconnect: () => { db.prepare('DELETE FROM ics_subscriptions').run(); },
    },
  ];

  return {
    db, world, providers, close: world.close,
    connections: (source) => connectionsOf(db, world.clients).filter((connection) => !source || connection.source === source),
    create(provider, calendar, title, location = null) {
      const row: Row = { title, location, start_datetime: '2027-05-11T17:00', end_datetime: '2027-05-11T18:00', created_by: user, ...provider.target(calendar) };
      const columns = Object.keys(row);
      return db.prepare(`INSERT INTO calendar_events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`)
        .get(...Object.values(row)).id;
    },
    edit(id, fields) {
      db.prepare(`
        UPDATE calendar_events SET ${Object.keys(fields).map((column) => `${column} = ?`).join(', ')},
          outbound_dirty = external_source <> 'local' WHERE id = ?`).run(...Object.values(fields), id);
    },
    remove(id) {
      queueEventDeletion(db, db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id));
      db.prepare('DELETE FROM calendar_events WHERE id = ?').run(id);
    },
  };
}
