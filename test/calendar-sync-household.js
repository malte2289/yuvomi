/**
 * Test helper: one household with two calendars at each of the five providers
 * Purpose: test-calendar-sync-contract.js asks every provider the same questions. The
 *          real services run against test servers behind the clients they really use:
 *          CalDAV and iCloud over HTTP with tsdav, feeds over HTTP, Google and Graph in
 *          memory. Every request passes `server.handle`, so a fault works the same at all.
 */
import { createServer } from 'node:http';
import { shiftDateKey, utcDateKey } from '../server/utils/timezone.js';
import { startFakeDavServer } from './caldav-fake-server.js';

/** @typedef {'list' | 'read' | 'create' | 'update' | 'remove'} Operation */
/** @typedef {{ on?: Operation, calendar?: string, status?: number, hang?: boolean, cutOff?: boolean, loseAnswer?: boolean, once?: boolean }} Fault */

export class FaultyServer {
  /** @type {Fault[]} */
  faults = [];
  /** @type {Operation[]} */
  requests = [];
  /** Events sent to the app: shows whether a run fetched only changes. */
  delivered = 0;
  /** Called before a request is answered, e.g. to disconnect in the middle of a run. @type {((on: Operation) => void) | null} */
  before = null;

  /** @param {Operation} on @param {string | null} calendar @param {() => any} answer */
  async handle(on, calendar, answer) {
    this.requests.push(on);
    this.before?.(on);
    const fault = this.faults.find((f) => (!f.on || f.on === on) && (!f.calendar || f.calendar === calendar));
    if (fault?.once) this.faults = this.faults.filter((f) => f !== fault);
    if (fault?.hang) return new Promise(() => {});
    if (fault?.cutOff) throw connectionLost();
    if (fault?.status) throw httpError(fault.status);
    const result = await answer();
    if (fault?.loseAnswer) throw connectionLost();
    return result;
  }
}

const httpError = (/** @type {number} */ code) => Object.assign(new Error(`HTTP ${code}`), { code, status: code });
const connectionLost = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
const refuse = (/** @type {number} */ code) => { throw httpError(code); };

class FakeGoogle extends FaultyServer {
  /** @type {Map<string, Map<string, any>>} */
  calendars = new Map();
  version = 0;

  #events = (/** @type {string} */ id) => /** @type {Map<string, any>} */ (this.calendars.get(id));
  #entry = (/** @type {string} */ id) => ({ id, summary: id, backgroundColor: '#4285F4', timeZone: 'Europe/Berlin', accessRole: 'owner' });

  /** @param {string} calendar @param {any} item */
  put(calendar, item) {
    this.#events(calendar).set(item.id, { ...item, version: ++this.version });
  }

  client = {
    colors: { get: async () => ({ data: { event: {} } }) },
    calendarList: {
      list: () => this.handle('list', null, () => ({ data: { items: [...this.calendars.keys()].map(this.#entry) } })),
      get: (/** @type {any} */ { calendarId }) => this.handle('list', calendarId, () => ({ data: this.#entry(calendarId) })),
    },
    events: {
      list: (/** @type {any} */ { calendarId, syncToken }) => this.handle('read', calendarId, () => {
        const items = [...this.#events(calendarId).values()]
          .filter((item) => (syncToken ? item.version > Number(syncToken) : item.status !== 'cancelled'));
        this.delivered += items.length;
        return { data: { items, nextSyncToken: String(this.version) } };
      }),
      get: async (/** @type {any} */ { calendarId, eventId }) => ({ data: this.#events(calendarId).get(eventId) ?? refuse(404) }),
      insert: (/** @type {any} */ { calendarId, requestBody }) => this.handle('create', calendarId, () => {
        if (this.#events(calendarId).has(requestBody.id)) refuse(409);
        this.put(calendarId, requestBody);
        return { data: requestBody };
      }),
      patch: (/** @type {any} */ { calendarId, eventId, requestBody }) => this.handle('update', calendarId, () => {
        const old = this.#events(calendarId).get(eventId) ?? refuse(404);
        // Over the wire, undefined is not sent and null clears.
        const merged = JSON.parse(JSON.stringify({ ...old, ...JSON.parse(JSON.stringify(requestBody)) }), (_, value) => value ?? undefined);
        this.put(calendarId, merged);
        return { data: merged };
      }),
      move: (/** @type {any} */ { calendarId, eventId, destination }) => this.handle('update', destination, () => {
        const item = this.#events(calendarId).get(eventId) ?? refuse(404);
        this.put(destination, item);
        this.put(calendarId, { id: eventId, status: 'cancelled' });
        return { data: item };
      }),
      delete: (/** @type {any} */ { calendarId, eventId }) => this.handle('remove', calendarId, () => {
        this.put(calendarId, { id: eventId, status: 'cancelled' });
        return { data: null };
      }),
    },
  };
}

class FakeOutlook extends FaultyServer {
  /** @type {Map<string, Map<string, any>>} */
  calendars = new Map();
  next = 0;

  fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    const answer = (/** @type {any} */ value, status = 200) => new Response(value === null ? null : JSON.stringify(value), {
      status, headers: { 'retry-after': '0.01' }, // A 429 is tried once more after this many seconds.
    });
    const handle = (/** @type {Operation} */ on, /** @type {string | null} */ calendar, /** @type {() => any} */ work) => this.handle(on, calendar, work).catch((err) => {
      if (err.status) return answer({ error: { message: err.message }, error_description: err.message }, err.status);
      throw err;
    });
    // The token is always due, so that every run starts with a request like at the others.
    if (url.endsWith('/token')) return handle('list', null, () => answer({ access_token: 'x', expires_in: 0 }));
    const parts = decodeURIComponent(new URL(url).pathname.replace('/v1.0', '')).split('/');
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (parts[2] === 'calendars') {
      const calendar = parts[3];
      const events = /** @type {Map<string, any>} */ (this.calendars.get(calendar));
      if (init.method === 'GET') return handle('read', calendar, () => answer({ value: [...events.values()] }));
      return handle('create', calendar, () => {
        const event = { ...body, id: `outlook-${++this.next}`, changeKey: '1' };
        events.set(event.id, event);
        return answer(event, 201);
      });
    }
    const id = parts[3];
    const [calendar, events] = [...this.calendars].find(([, all]) => all.has(id)) ?? [null, null];
    if (init.method === 'DELETE') {
      return handle('remove', calendar, () => (events?.delete(id) ? answer(null, 204) : answer({}, 404)));
    }
    return handle('update', calendar, () => {
      if (!events) return answer({}, 404);
      const old = events.get(id);
      events.set(id, { ...old, ...body, changeKey: String(Number(old.changeKey) + 1) });
      return answer(events.get(id));
    });
  };
}

class FakeFeeds extends FaultyServer {
  /** @type {Map<string, { text: string, version: number }>} */
  feeds = new Map();
  url = '';
  #http = createServer((req, res) => {
    const url = `${this.url}${req.url}`;
    this.handle('read', url, () => {
      const { text, version } = /** @type {{ text: string, version: number }} */ (this.feeds.get(url));
      const etag = `"${version}"`;
      if (req.headers['if-none-match'] === etag) return res.writeHead(304).end();
      this.delivered += text.split('BEGIN:VEVENT').length - 1;
      return res.writeHead(200, { etag, 'content-type': 'text/calendar' }).end(text);
    }).catch((err) => { res.writeHead(err.status ?? 500).end(); });
  });

  async start() {
    await new Promise((resolve) => { this.#http.listen(0, '127.0.0.1', () => resolve(null)); });
    this.url = `http://127.0.0.1:${/** @type {any} */ (this.#http.address()).port}`;
    return this;
  }

  close() {
    this.#http.closeAllConnections();
    return new Promise((resolve) => { this.#http.close(resolve); });
  }
}

/** The real tsdav client, with every call passing through `handle`. */
class FakeDav extends FaultyServer {
  /** @param {any} dav @param {(account: any) => Promise<any>} createClient */
  constructor(dav, createClient) { super(); this.dav = dav; this.createClient = createClient; }

  connect = async (/** @type {any} */ account) => {
    const client = await this.createClient({ caldav_url: this.dav.url, username: 'u', password: 'p', ...account });
    const collection = (/** @type {string} */ url) => url.slice(0, url.lastIndexOf('/') + 1);
    return {
      fetchCalendars: () => this.handle('list', null, () => client.fetchCalendars()),
      fetchCalendarObjects: (/** @type {any} */ query) => this.handle('read', query.calendar.url, async () => {
        const objects = await client.fetchCalendarObjects(query);
        this.delivered += objects.length;
        return objects;
      }),
      createCalendarObject: (/** @type {any} */ query) => this.handle('create', query.calendar.url, () => client.createCalendarObject(query)),
      updateCalendarObject: (/** @type {any} */ query) => this.handle('update', collection(query.calendarObject.url), () => client.updateCalendarObject(query)),
      deleteCalendarObject: (/** @type {any} */ query) => this.handle('remove', collection(query.calendarObject.url), () => client.deleteCalendarObject(query)),
    };
  };
}

// Four months ahead: inside every window a provider reads, whenever the test runs.
const inFourMonths = shiftDateKey(utcDateKey(), 120);
const icsDay = inFourMonths.replaceAll('-', '');
const vevent = (/** @type {string} */ uid, /** @type {string} */ title, /** @type {string | null} */ location) => [
  'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20270101T000000Z', `DTSTART:${icsDay}T080000Z`, `DTEND:${icsDay}T090000Z`,
  `SUMMARY:${title}`, ...(location ? [`LOCATION:${location}`] : []), 'END:VEVENT'];
const vcalendar = (/** @type {string[]} */ events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...events, 'END:VCALENDAR', ''].join('\r\n');

/**
 * One provider as the contract test sees it.
 * @typedef {object} Provider
 * @property {string} name
 * @property {boolean} reads
 * @property {boolean} writes
 * @property {FaultyServer} server
 * @property {string[]} calendars
 * @property {string} connection the id its status is kept under
 * @property {(options: object) => Promise<unknown>} sync the call of the schedule and of the button
 * @property {(calendar: string, id: string, title: string, location?: string | null) => void} put somebody changes the calendar there
 * @property {(calendar: string) => void} removeAll
 * @property {(calendar: string) => { title: string, location: string | null }[]} events what is in the calendar there
 * @property {(calendar: string) => Record<string, unknown>} target columns that make a new event go to this calendar
 * @property {() => void} disconnect
 */

/** @param {any} db */
export async function moveIn(db) {
  const [google, outlook, apple, caldav, ics, outbound, { createCalDAVClient }] = await Promise.all([
    import('../server/services/google-calendar.js'), import('../server/services/outlook-calendar.js'),
    import('../server/services/apple-calendar.js'), import('../server/services/caldav-sync.js'),
    import('../server/services/ics-subscription.js'), import('../server/services/calendar-outbound.js'),
    import('../server/utils/caldav-client.js'),
  ]);
  const servers = {
    google: new FakeGoogle(), outlook: new FakeOutlook(), feeds: await new FakeFeeds().start(),
    caldav: new FakeDav(await startFakeDavServer(), createCalDAVClient), icloud: new FakeDav(await startFakeDavServer(), createCalDAVClient),
  };
  const one = (/** @type {string} */ sql, /** @type {any[]} */ ...values) => db.prepare(sql).get(...values).id;
  const user = one("INSERT INTO users (username, display_name, password_hash, role) VALUES ('alex', 'Alex', 'x', 'admin') RETURNING id");
  const setting = db.prepare('INSERT OR REPLACE INTO sync_config (key, value) VALUES (?, ?)');

  setting.run('google_refresh_token', 'x');
  const outlookId = one("INSERT INTO outlook_accounts (name, access_token, refresh_token) VALUES ('Office', 'x', 'x') RETURNING id");
  for (const id of ['Family', 'Work']) {
    servers.google.calendars.set(id, new Map());
    db.prepare('INSERT INTO google_calendar_selection (calendar_id, name, enabled) VALUES (?, ?, 1)').run(id, id);
    servers.outlook.calendars.set(id, new Map());
    db.prepare('INSERT INTO outlook_calendar_selection (account_id, calendar_id, calendar_name, enabled, can_edit) VALUES (?, ?, ?, 1, 1)').run(outlookId, id, id);
  }
  const davCalendars = ['family', 'club'].map((slug) => servers.caldav.dav.addCollection(slug));
  const accountId = one("INSERT INTO caldav_accounts (name, caldav_url, username, password) VALUES ('Nextcloud', ?, 'u', 'p') RETURNING id", servers.caldav.dav.url);
  for (const url of davCalendars) {
    db.prepare('INSERT INTO caldav_calendar_selection (account_id, calendar_url, calendar_name, enabled) VALUES (?, ?, ?, 1)').run(accountId, url, url);
  }
  const icloudCalendars = ['home', 'school'].map((slug) => servers.icloud.dav.addCollection(slug));
  for (const [key, value] of [['apple_caldav_url', servers.icloud.dav.url], ['apple_username', 'u'], ['apple_app_password', 'p']]) setting.run(key, value);
  const feeds = ['school', 'waste'].map((slug) => `${servers.feeds.url}/${slug}.ics`);
  const feedIds = feeds.map((url) => one("INSERT INTO ics_subscriptions (name, url, color, created_by) VALUES (?, ?, '#336699', ?) RETURNING id", url, url, user));

  const contents = (/** @type {FakeGoogle | FakeOutlook} */ server, /** @type {string} */ calendar) => /** @type {Map<string, any>} */ (server.calendars.get(calendar));
  const text = (/** @type {any} */ { title, location }) => ({ title, location: location || null });
  const davProvider = (/** @type {FakeDav} */ server, /** @type {string[]} */ calendars) => /** @type {Pick<Provider, 'reads' | 'writes' | 'server' | 'calendars' | 'put' | 'removeAll' | 'events'>} */ ({
    reads: true, writes: true, server, calendars,
    put: (calendar, id, title, location = null) => { server.dav.putObject(calendar, `${id}.ics`, vcalendar(vevent(id, title, location))); },
    removeAll: (calendar) => { for (const file of server.dav.objectNames(calendar)) server.dav.removeObject(calendar, file); },
    events: (calendar) => server.dav.objectNames(calendar).map((/** @type {string} */ file) => {
      const { data } = server.dav.getObject(calendar, file);
      const property = (/** @type {string} */ name) => new RegExp(`^${name}:(.*)$`, 'm').exec(data)?.[1]?.trim().replace(/\\([,;\\])/g, '$1');
      return text({ title: property('SUMMARY'), location: property('LOCATION') });
    }),
  });
  /** @type {Record<string, Map<string, string[]>>} */
  const feedParts = Object.fromEntries(feeds.map((url) => [url, new Map()]));
  const rebuild = (/** @type {string} */ url) => {
    servers.feeds.feeds.set(url, { text: vcalendar([...feedParts[url].values()].flat()), version: (servers.feeds.feeds.get(url)?.version ?? 0) + 1 });
  };
  feeds.forEach(rebuild);

  /** @type {Provider[]} */
  const providers = [
    {
      name: 'Google', connection: 'google', reads: true, writes: true, server: servers.google, calendars: ['Family', 'Work'],
      sync: (options) => google.sync({ createCalendar: () => /** @type {any} */ (servers.google.client), ...options }),
      put: (calendar, id, title, location = null) => servers.google.put(calendar, {
        id, summary: title, ...(location && { location }), start: { dateTime: `${inFourMonths}T08:00:00Z` }, end: { dateTime: `${inFourMonths}T09:00:00Z` },
      }),
      removeAll: (calendar) => { for (const id of contents(servers.google, calendar).keys()) servers.google.put(calendar, { id, status: 'cancelled' }); },
      events: (calendar) => [...contents(servers.google, calendar).values()].filter((item) => item.status !== 'cancelled')
        .map((item) => text({ title: item.summary, location: item.location })),
      target: (calendar) => ({ target_google_calendar_id: calendar }),
      disconnect: () => google.disconnect(db),
    },
    {
      name: 'CalDAV', connection: `caldav:${accountId}`, ...davProvider(servers.caldav, davCalendars),
      sync: (options) => caldav.sync({ createClient: servers.caldav.connect, ...options }),
      target: (calendar) => ({ target_caldav_account_id: accountId, target_caldav_calendar_url: calendar }),
      disconnect: () => { caldav.deleteAccount(db, accountId); },
    },
    {
      name: 'iCloud', connection: 'apple', ...davProvider(servers.icloud, icloudCalendars),
      sync: (options) => apple.sync({ makeClient: servers.icloud.connect, ...options }),
      target: () => ({}),
      disconnect: () => { apple.clearCredentials(db); },
    },
    {
      name: 'Outlook', connection: `outlook:${outlookId}`, reads: false, writes: true, server: servers.outlook, calendars: ['Family', 'Work'],
      sync: (options) => outlook.sync({ fetchImpl: /** @type {any} */ (servers.outlook.fetch), ...options }),
      put: () => {}, removeAll: () => {},
      events: (calendar) => [...contents(servers.outlook, calendar).values()].map((item) => text({ title: item.subject, location: item.location?.displayName })),
      target: (calendar) => ({ target_outlook_account_id: outlookId, target_outlook_calendar_id: calendar }),
      disconnect: () => { outlook.deleteAccount(db, outlookId); },
    },
    {
      name: 'ICS feed', connection: `ics:${feedIds[0]}`, reads: true, writes: false, server: servers.feeds, calendars: feeds,
      sync: (options) => ics.sync(null, options),
      put: (url, id, title, location = null) => { feedParts[url].set(id, vevent(id, title, location)); rebuild(url); },
      removeAll: (url) => { feedParts[url].clear(); rebuild(url); },
      events: () => [], target: () => ({}),
      disconnect: () => { for (const id of feedIds) ics.remove(db, user, id, true); },
    },
  ];

  return {
    providers,
    async close() { await Promise.all([servers.caldav.dav.close(), servers.icloud.dav.close(), servers.feeds.close()]); },
    /** Somebody uses Yuvomi. @returns {number} */
    create(/** @type {Provider} */ provider, /** @type {string} */ calendar, /** @type {string} */ title, /** @type {string | null} */ location = null) {
      const row = { title, location, start_datetime: `${inFourMonths}T17:00`, end_datetime: `${inFourMonths}T18:00`, created_by: user, ...provider.target(calendar) };
      const columns = Object.keys(row);
      return one(`INSERT INTO calendar_events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`, ...Object.values(row));
    },
    edit(/** @type {number} */ id, /** @type {Record<string, any>} */ fields) {
      const before = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id);
      db.prepare(`UPDATE calendar_events SET ${Object.keys(fields).map((column) => `${column} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(fields), id);
      outbound.markEventOutbound(db, before, db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id));
    },
    remove(/** @type {number} */ id) {
      outbound.queueEventDeletion(db, db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id));
      db.prepare('DELETE FROM calendar_events WHERE id = ?').run(id);
    },
  };
}
