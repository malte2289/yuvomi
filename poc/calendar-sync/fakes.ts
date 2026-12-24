/**
 * Five test servers behind the real clients' interfaces, for the demo and the
 * contract test. CalDAV and iCloud run the real tsdav client over HTTP against the
 * fake server of the existing tests; the others answer in memory.
 *
 * Every request passes `server.handle`, so each fault works the same at all five.
 */
import { startFakeDavServer } from '../../test/caldav-fake-server.js';
import { createCalDAVClient } from '../../server/utils/caldav-client.js';
import type { Clients } from './registry.ts';
import type { Row } from './types.ts';

type Operation = 'list' | 'read' | 'create' | 'update' | 'remove';
export interface Fault { on?: Operation; calendar?: string; status?: number; hang?: boolean; loseAnswer?: boolean; once?: boolean }

export class FaultyServer {
  faults: Fault[] = [];
  requests: Operation[] = [];
  /** Events sent to the app: shows whether a run fetched only changes. */
  delivered = 0;
  /** Called before a request is answered, e.g. to disconnect in the middle of a run. */
  before: ((on: Operation) => void) | null = null;

  async handle<T>(on: Operation, calendar: string | null, answer: () => T | Promise<T>): Promise<T> {
    this.requests.push(on);
    this.before?.(on);
    const fault = this.faults.find((f) => (!f.on || f.on === on) && (!f.calendar || f.calendar === calendar));
    if (fault?.once) this.faults = this.faults.filter((f) => f !== fault);
    if (fault?.hang) return new Promise<T>(() => {});
    if (fault?.status) throw Object.assign(new Error(`HTTP ${fault.status}`), { status: fault.status, code: fault.status });
    const result = await answer();
    if (fault?.loseAnswer) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return result;
  }
}

const refuse = (code: number): never => { throw Object.assign(new Error(`HTTP ${code}`), { code, status: code }); };

export class FakeGoogle extends FaultyServer {
  calendars = new Map<string, Map<string, Row>>();
  version = 0;

  put(calendar: string, item: Row): void {
    const events = this.calendars.get(calendar) ?? new Map();
    events.set(item.id, { ...item, version: ++this.version });
    this.calendars.set(calendar, events);
  }

  client = {
    calendarList: {
      list: () => this.handle('list', null, () => ({
        data: { items: [...this.calendars.keys()].map((id) => ({ id, summary: id, backgroundColor: '#4285F4', timeZone: 'Europe/Berlin' })) },
      })),
    },
    events: {
      list: ({ calendarId, syncToken }: Row) => this.handle('read', calendarId, () => {
        const items = [...this.calendars.get(calendarId)!.values()]
          .filter((item) => (syncToken ? item.version > Number(syncToken) : item.status !== 'cancelled'));
        this.delivered += items.length;
        return { data: { items, nextSyncToken: String(this.version) } };
      }),
      insert: ({ calendarId, requestBody }: Row) => this.handle('create', calendarId, () => {
        if (this.calendars.get(calendarId)!.has(requestBody.id)) refuse(409);
        this.put(calendarId, requestBody);
        return { data: requestBody };
      }),
      patch: ({ calendarId, eventId, requestBody }: Row) => this.handle('update', calendarId, () => {
        const old = this.calendars.get(calendarId)?.get(eventId) ?? refuse(404);
        const merged = JSON.parse(JSON.stringify({ ...old, ...requestBody }), (_, value) => value ?? undefined);
        this.put(calendarId, merged);
        return { data: merged };
      }),
      delete: ({ calendarId, eventId }: Row) => this.handle('remove', calendarId, () => {
        this.put(calendarId, { id: eventId, status: 'cancelled' });
        return { data: null };
      }),
    },
  };
}

export class FakeOutlook extends FaultyServer {
  calendars = new Map<string, Map<string, Row>>();
  next = 0;

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = decodeURIComponent(new URL(url).pathname.replace('/v1.0', ''));
    const body: Row = init.body ? JSON.parse(String(init.body)) : {};
    const answer = (value: unknown, status = 200) => new Response(value === null ? null : JSON.stringify(value), { status });
    if (path === '/me/calendars') {
      return this.handle('list', null, () => answer({ value: [...this.calendars.keys()].map((id) => ({ id, name: id })) }));
    }
    if (init.method === 'POST') {
      const calendar = path.split('/')[3]!;
      return this.handle('create', calendar, () => {
        const events = this.calendars.get(calendar)!;
        const known = [...events.values()].find((event) => event.transactionId === body.transactionId);
        const event = known ?? { ...body, id: `outlook-${++this.next}`, changeKey: '1' };
        events.set(event.id, event);
        return answer(event, 201);
      });
    }
    const id = path.split('/')[3]!;
    const [calendar, events] = [...this.calendars].find(([, all]) => all.has(id)) ?? [null, null];
    if (init.method === 'DELETE') {
      return this.handle('remove', calendar, () => (events?.delete(id) ? answer(null, 204) : answer({}, 404)));
    }
    return this.handle('update', calendar, () => {
      if (!events) return answer({}, 404);
      events.set(id, { ...events.get(id), ...body });
      return answer(events.get(id));
    });
  };
}

export class FakeFeeds extends FaultyServer {
  feeds = new Map<string, { text: string; version: number }>();

  fetch = (url: string, init: RequestInit): Promise<Response> => this.handle('read', url, () => {
    const { text, version } = this.feeds.get(url)!;
    const etag = `"${version}"`;
    if ((init.headers as Row)['If-None-Match'] === etag) return new Response(null, { status: 304 });
    this.delivered += text.split('BEGIN:VEVENT').length - 1;
    return new Response(text, { headers: { etag } });
  });
}

/** The real tsdav client, with every call passing through `handle`. */
export class FakeDav extends FaultyServer {
  dav: Row;
  constructor(dav: Row) { super(); this.dav = dav; }
  static async start(): Promise<FakeDav> { return new FakeDav(await startFakeDavServer()); }

  connect = async (account: Row): Promise<Row> => {
    const client: any = await createCalDAVClient(account);
    const collection = (url: string): string => url.slice(0, url.lastIndexOf('/') + 1);
    return {
      fetchCalendars: () => this.handle('list', null, async () => (await client.fetchCalendars()).map((cal: Row) => ({
        // The fake server names no ctag, so build one from its files.
        ...cal, ctag: JSON.stringify(this.dav.objectNames(cal.url).map((name: string) => this.dav.getObject(cal.url, name).etag)),
      }))),
      fetchCalendarObjects: (query: Row) => this.handle('read', query.calendar.url, async () => {
        const objects = await client.fetchCalendarObjects(query);
        this.delivered += objects.length;
        return objects;
      }),
      createCalendarObject: (query: Row) => this.handle('create', query.calendar.url, () => client.createCalendarObject(query)),
      updateCalendarObject: (query: Row) => this.handle('update', collection(query.calendarObject.url), () => client.updateCalendarObject(query)),
      deleteCalendarObject: (query: Row) => this.handle('remove', collection(query.calendarObject.url), () => client.deleteCalendarObject(query)),
    };
  };
}

export interface World { google: FakeGoogle; caldav: FakeDav; icloud: FakeDav; outlook: FakeOutlook; feeds: FakeFeeds; clients: Clients; close(): Promise<void> }

export async function startWorld(): Promise<World> {
  const google = new FakeGoogle();
  const outlook = new FakeOutlook();
  const feeds = new FakeFeeds();
  const [caldav, icloud] = await Promise.all([FakeDav.start(), FakeDav.start()]);
  return {
    google, caldav, icloud, outlook, feeds,
    clients: {
      google: google.client, graph: outlook.fetch, feeds: feeds.fetch,
      dav: (account) => (account.caldav_url === icloud.dav.url ? icloud : caldav).connect(account),
    },
    close: async () => { await Promise.all([caldav.dav.close(), icloud.dav.close()]); },
  };
}
