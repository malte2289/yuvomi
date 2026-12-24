/**
 * Test: household members as attendees of synced events
 *
 * Purpose: with `calendar_sync_attendees` on, the attendee list of a synced event and
 *          its assignment follow each other, for household members only. Checked
 *          against stateful stand-ins for Google, a CalDAV server and iCloud, through
 *          the real sync runs and the real PUT route:
 *            - off (the default): nothing is read, nothing is sent;
 *            - in: only what changed on the list is applied, a choice made in Yuvomi
 *              stays, default people give way to a named one;
 *            - out: only the change goes out, never the default people; others on the
 *              list keep their line to the letter;
 *            - an address outside the household is not stored, not logged, not touched,
 *              and an event it stands on keeps its list as it is.
 *
 * Run: npm run test:attendee-sync
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const dbmod = await import('../server/db.js');
const db = dbmod.get();
const { sync: caldavSync } = /** @type {any} */ (await import('../server/services/caldav-sync.js'));
const { sync: googleSync, __test: google } = /** @type {any} */ (await import('../server/services/google-calendar.js'));
const { sync: appleSync } = /** @type {any} */ (await import('../server/services/apple-calendar.js'));
const { sync: feedSync } = /** @type {any} */ (await import('../server/services/ics-subscription.js'));
const { writeDefaultAssignees } = await import('../server/services/default-assignees.js');
const { patchICSAttendees, readICSAttendees, unfoldICS } = await import('../server/utils/ics-patch.js');
const { attendeeLine } = await import('../server/utils/ics-attendees.js');
const { shiftDateKey, todayKey } = await import('../server/utils/timezone.js');
const { createCalendarApp } = await import('./calendar-app.js');

const HOME = 'https://dav.example/home/';
const STRANGER = 'stranger@outside.example';

/** @type {number} */ let OWNER;
/** @type {number} */ let ANNA;
/** @type {number} */ let BEN;
/** @type {number} */ let CHRIS;

/** @param {string} username @param {string|null} [email] */
function addUser(username, email = `${username}@home.example`) {
  const id = Number(db.prepare(`
    INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, 'x', 'member') RETURNING id
  `).get(username, username[0].toUpperCase() + username.slice(1)).id);
  db.prepare('INSERT INTO contacts (name, email, family_user_id) VALUES (?, ?, ?)').run(username, email, id);
  return id;
}

const setCfg = (/** @type {string} */ key, /** @type {string} */ value) => db.prepare('INSERT OR REPLACE INTO sync_config (key, value) VALUES (?, ?)').run(key, value);
const enable = (on = true) => setCfg('calendar_sync_attendees', on ? '1' : '0');

function reset() {
  for (const table of ['event_attendee_sync', 'event_attendee_locks', 'reminders', 'event_assignments', 'calendar_event_exceptions',
    'calendar_events', 'calendar_pending_deletions', 'external_calendar_assignees', 'ics_subscription_assignees', 'external_calendars',
    'caldav_calendar_selection', 'caldav_accounts', 'google_calendar_selection', 'ics_subscriptions', 'contact_emails', 'contacts',
    'sync_config', 'users']) db.prepare(`DELETE FROM ${table}`).run();
  OWNER = addUser('owner', null);
  ANNA = addUser('anna');
  BEN = addUser('ben');
  CHRIS = addUser('chris', null);
  enable();
}

const eventBy = (/** @type {string} */ uid) => db.prepare('SELECT * FROM calendar_events WHERE external_calendar_id = ?').get(uid);
const assigned = (/** @type {number} */ id) => db.prepare('SELECT user_id FROM event_assignments WHERE event_id = ? ORDER BY user_id')
  .all(id).map((/** @type {any} */ r) => Number(r.user_id));
const people = (/** @type {string} */ uid) => assigned(eventBy(uid).id);
const primary = (/** @type {string} */ uid) => eventBy(uid).assigned_to;
const mirror = (/** @type {number} */ id) => db.prepare('SELECT user_id, address, on_server, wanted FROM event_attendee_sync WHERE event_id = ? ORDER BY user_id').all(id);
const locked = (/** @type {number} */ id) => !!db.prepare('SELECT 1 FROM event_attendee_locks WHERE event_id = ?').get(id);

/** No table holds the text anywhere. @param {string} needle */
function storedNowhere(needle) {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    let rows = [];
    try { rows = db.prepare(`SELECT * FROM "${name}"`).all(); } catch { continue; }
    assert.ok(!JSON.stringify(rows).includes(needle), `${name} holds ${needle}`);
  }
}

// ---------------------------------------------------------------- the PUT route

const app = await createCalendarApp({
  mount: ['calendar'],
  auth: (/** @type {any} */ req, _res, next) => {
    req.authUserId = OWNER; req.authRole = 'admin'; req.session = { userId: OWNER, role: 'admin' };
    next();
  },
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => { server.on('listening', () => resolve(undefined)); });
after(() => server.close());

/** @param {number} id @param {object} body */
async function edit(id, body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/calendar/${id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, await res.text());
}

// ------------------------------------------------------------------------ CalDAV

/** @param {{ uid?: string, lines?: string[], more?: string[] }} [opts] */
const ics = ({ uid = 'dentist@example.org', lines = [], more = [] } = {}) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT',
  `UID:${uid}`, 'SUMMARY:Dentist', 'DTSTART:20350401T090000Z', 'DTEND:20350401T100000Z',
  ...lines, 'END:VEVENT', ...more, 'END:VCALENDAR',
].join('\r\n');
const UID = 'dentist@example.org';
const at = (/** @type {string} */ address, params = '') => `ATTENDEE${params}:mailto:${address}`;

/** A server that keeps what it is given. */
function davServer() {
  /** @type {Map<string, { data: string, etag: string }>} */
  const objects = new Map();
  let version = 0;
  const put = (/** @type {string} */ url, /** @type {string} */ data) => { objects.set(url, { data, etag: `"v${++version}"` }); };
  const state = {
    updates: 0,
    /** @type {null | (() => void)} */ duringPut: null,
    put: (/** @type {string} */ data, name = 'x') => put(`${HOME}${name}.ics`, data),
    data: (name = 'x') => unfoldICS(/** @type {any} */ (objects.get(`${HOME}${name}.ics`)).data).split('\n'),
    all: () => [...objects.values()].map((o) => unfoldICS(o.data)),
    makeClient: async () => ({
      fetchCalendars: async () => [{ url: HOME, displayName: 'Home', components: ['VEVENT'] }],
      fetchCalendarObjects: async () => [...objects].map(([url, o]) => ({ url, ...o })),
      createCalendarObject: async (/** @type {any} */ { filename, iCalString }) => {
        put(`${HOME}${filename}`, iCalString);
        state.duringPut?.();
        return { ok: true, status: 201 };
      },
      updateCalendarObject: async (/** @type {any} */ { calendarObject }) => {
        put(calendarObject.url, calendarObject.data);
        state.updates += 1;
        state.duringPut?.();
        return { ok: true, status: 204 };
      },
    }),
    run: () => caldavSync({ createClient: state.makeClient }),
  };
  return state;
}

/** @param {number[]} [defaults] */
function connectDav(defaults = []) {
  const id = Number(db.prepare(`INSERT INTO caldav_accounts (name, caldav_url, username, password)
    VALUES ('Dav', 'https://dav.example/', 'account@dav.example', 'p') RETURNING id`).get().id);
  db.prepare(`INSERT INTO caldav_calendar_selection (account_id, calendar_url, calendar_name, enabled) VALUES (?, ?, 'Home', 1)`).run(id, HOME);
  if (defaults.length) {
    const ref = db.prepare("INSERT INTO external_calendars (source, external_id, name, color) VALUES ('caldav', ?, 'Home', '#4A90E2') RETURNING id").get(HOME).id;
    writeDefaultAssignees(db, 'calendar', Number(ref), defaults);
  }
  return id;
}

describe('attendees: CalDAV, from the server', () => {
  beforeEach(reset);

  it('off: the list is not read, and the default people stand', async () => {
    enable(false);
    connectDav([CHRIS]);
    const dav = davServer();
    dav.put(ics({ lines: [at('anna@home.example')] }));
    await dav.run();
    assert.deepEqual(people(UID), [CHRIS]);
    assert.deepEqual(mirror(eventBy(UID).id), []);
  });

  it('a new event goes to the members on its list, without the default people', async () => {
    connectDav([CHRIS]);
    const dav = davServer();
    dav.put(ics({ lines: [at('ANNA@home.example', ';CN="Doe: A;B"'), 'ATTENDEE;EMAIL=ben@home.example:/aMTY/principal/'] }));
    dav.put(ics({ uid: 'plain@example.org' }), 'plain');
    await dav.run();
    assert.deepEqual(people(UID), [ANNA, BEN]);
    assert.equal(primary(UID), ANNA);
    assert.deepEqual(people('plain@example.org'), [CHRIS], 'nobody named: the default as before');
  });

  it('an address outside the household is nowhere in the database and blocks no member', async () => {
    connectDav();
    const dav = davServer();
    dav.put(ics({ lines: [at(STRANGER, ';CN=Stranger'), at('anna@home.example')] }));
    await dav.run();
    assert.deepEqual(people(UID), [ANNA]);
    assert.ok(locked(eventBy(UID).id));
    storedNowhere(STRANGER);
    dav.put(ics({ lines: [at('anna@home.example')] }));
    await dav.run();
    assert.ok(!locked(eventBy(UID).id), 'without the stranger the list may be written again');
  });

  it('declined, a shared address and the recipient of an alarm are nobody', async () => {
    db.prepare("UPDATE contacts SET email = 'both@home.example' WHERE family_user_id IN (?, ?)").run(BEN, CHRIS);
    connectDav();
    const dav = davServer();
    dav.put(ics({ lines: [
      at('anna@home.example', ';PARTSTAT=DECLINED'), at('both@home.example'),
      'BEGIN:VALARM', 'ACTION:EMAIL', at('owner@home.example'), 'END:VALARM',
    ] }));
    await dav.run();
    assert.deepEqual(people(UID), []);
  });

  it('a second address of a member counts', async () => {
    const contact = db.prepare('SELECT id FROM contacts WHERE family_user_id = ?').get(ANNA).id;
    db.prepare("INSERT INTO contact_emails (contact_id, label, value) VALUES (?, 'work', 'anna@work.example')").run(contact);
    connectDav();
    const dav = davServer();
    dav.put(ics({ lines: [at('anna@work.example')] }));
    await dav.run();
    assert.deepEqual(people(UID), [ANNA]);
  });

  it('later runs apply only what changed on the list', async () => {
    connectDav();
    const dav = davServer();
    dav.put(ics({ lines: [at('anna@home.example')] }));
    await dav.run();
    const { id } = eventBy(UID);
    db.prepare('INSERT INTO event_assignments (event_id, user_id) VALUES (?, ?)').run(id, CHRIS);
    dav.put(ics({ lines: [at('anna@home.example'), at('ben@home.example')] }));
    await dav.run();
    assert.deepEqual(people(UID), [ANNA, BEN, CHRIS], 'somebody assigned by hand stays');
    dav.put(ics({ lines: [at('ben@home.example')] }));
    await dav.run();
    assert.deepEqual(people(UID), [BEN, CHRIS]);
    assert.notEqual(primary(UID), ANNA);
    db.prepare('DELETE FROM event_assignments WHERE event_id = ? AND user_id = ?').run(id, BEN);
    await dav.run();
    assert.deepEqual(people(UID), [CHRIS], 'somebody removed by hand does not come back');
  });

  it('a new address in Contacts takes nobody off the event', async () => {
    connectDav();
    const dav = davServer();
    dav.put(ics({ lines: [at('anna@home.example')] }));
    await dav.run();
    db.prepare("UPDATE contacts SET email = 'anna@new.example' WHERE family_user_id = ?").run(ANNA);
    await dav.run();
    assert.deepEqual(people(UID), [ANNA]);
  });

  it('a changed occurrence inherits the people of its series, then follows its own list', async () => {
    connectDav();
    const dav = davServer();
    const series = [at('anna@home.example'), 'RRULE:FREQ=WEEKLY;COUNT=5'];
    const override = (/** @type {string[]} */ lines) => ['BEGIN:VEVENT', `UID:${UID}`, 'RECURRENCE-ID:20350408T090000Z',
      'SUMMARY:Moved', 'DTSTART:20350408T120000Z', 'DTEND:20350408T130000Z', ...lines, 'END:VEVENT'];
    dav.put(ics({ lines: series, more: override([at('ben@home.example')]) }));
    await dav.run();
    assert.deepEqual(people(UID), [ANNA]);
    const moved = db.prepare("SELECT id FROM calendar_events WHERE title = 'Moved'").get().id;
    assert.deepEqual(assigned(moved), [BEN]);
  });
});

describe('attendees: CalDAV, to the server', () => {
  beforeEach(reset);

  it('a change that was taken back while the setting was off is not sent', async () => {
    connectDav();
    const dav = davServer();
    dav.put(ics());
    await dav.run();
    const { id } = eventBy(UID);
    await edit(id, { assigned_to: [ANNA] });
    enable(false);
    await edit(id, { assigned_to: [] });
    enable();
    await dav.run();
    assert.deepEqual(dav.data().filter((line) => line.startsWith('ATTENDEE')), []);
    assert.deepEqual(assigned(id), []);
  });

  it('unassigning removes a member known by a second address only', async () => {
    const contact = db.prepare('SELECT id FROM contacts WHERE family_user_id = ?').get(CHRIS).id;
    db.prepare("INSERT INTO contact_emails (contact_id, label, value) VALUES (?, 'work', 'chris@work.example')").run(contact);
    connectDav();
    const dav = davServer();
    dav.put(ics({ lines: [at('chris@work.example')] }));
    await dav.run();
    await edit(eventBy(UID).id, { assigned_to: [] });
    await dav.run();
    assert.deepEqual(dav.data().filter((line) => line.startsWith('ATTENDEE')), []);
  });

  /** @param {string[]} lines @param {number[]} [defaults] */
  async function imported(lines, defaults) {
    connectDav(defaults);
    const dav = davServer();
    dav.put(ics({ lines }));
    await dav.run();
    return { dav, id: eventBy(UID).id };
  }

  it('adds and removes a line of a member and leaves every other line as it is', async () => {
    const ben = at('ben@home.example', ';CN=Ben;PARTSTAT=ACCEPTED;X-KEEP="a:b"');
    const { dav, id } = await imported([ben, 'X-OTHER:kept', 'BEGIN:VALARM', 'ACTION:EMAIL', at('anna@home.example'), 'END:VALARM']);
    const before = dav.data();
    await edit(id, { assigned_to: [ANNA, BEN] });
    assert.equal(eventBy(UID).outbound_dirty, 1);
    await dav.run();
    const line = attendeeLine({ address: 'anna@home.example', name: 'Anna' });
    assert.ok(line.includes('SCHEDULE-AGENT=NONE'));
    assert.deepEqual(dav.data().filter((l) => !before.includes(l) && !/^(?:SEQUENCE|LAST-MODIFIED|DTSTAMP|DTSTART|DTEND|DESCRIPTION|LOCATION)/.test(l)), [line]);
    assert.ok(dav.data().includes(ben));
    assert.equal(eventBy(UID).outbound_dirty, 0);
    await dav.run();
    assert.deepEqual(people(UID), [ANNA, BEN]);

    await edit(id, { assigned_to: [BEN] });
    await dav.run();
    assert.ok(!dav.data().includes(line));
    assert.ok(dav.data().includes(ben));
    assert.ok(dav.data().includes(at('anna@home.example')), 'the recipient of the alarm stays');
    await dav.run();
    assert.deepEqual(people(UID), [BEN]);
  });

  it('default people do not become attendees because a title was edited', async () => {
    const { dav, id } = await imported([], [ANNA]);
    assert.deepEqual(people(UID), [ANNA]);
    await edit(id, { title: 'Orthodontist' });
    await dav.run();
    assert.equal(dav.updates, 1);
    assert.ok(!dav.data().some((l) => l.startsWith('ATTENDEE')));
  });

  for (const [what, lines] of /** @type {[string, string[]][]} */ ([
    ['a stranger on the list', [at(STRANGER), at('ben@home.example')]],
    ['a stranger as the organizer', [`ORGANIZER:mailto:${STRANGER}`, at('ben@home.example')]],
  ])) {
    it(`${what}: the assignment changes here, the list there does not`, async () => {
      const { dav, id } = await imported(lines);
      await edit(id, { assigned_to: [ANNA] });
      assert.equal(eventBy(UID).outbound_dirty, 0, 'nothing to push');
      await edit(id, { assigned_to: [ANNA], title: 'Renamed' });
      await dav.run();
      assert.ok(dav.data().includes('SUMMARY:Renamed'));
      assert.deepEqual(dav.data().filter((l) => /^(?:ATTENDEE|ORGANIZER)/.test(l)), lines);
      await dav.run();
      assert.deepEqual(people(UID), [ANNA]);
    });
  }

  it('a stranger who arrives while the change waits stops it as well', async () => {
    const { dav, id } = await imported([]);
    await edit(id, { assigned_to: [ANNA] });
    dav.put(ics({ lines: [at(STRANGER)] }));
    await dav.run();
    assert.deepEqual(dav.data().filter((l) => l.startsWith('ATTENDEE')), [at(STRANGER)]);
    assert.deepEqual(people(UID), [ANNA]);
    assert.equal(eventBy(UID).outbound_dirty, 0);
  });

  it('the account itself may organize the event', async () => {
    const { dav, id } = await imported(['ORGANIZER:mailto:account@dav.example']);
    await edit(id, { assigned_to: [ANNA] });
    await dav.run();
    assert.ok(dav.data().some((l) => l.endsWith(':mailto:anna@home.example')));
  });

  it('a member without an address is assigned here and not sent', async () => {
    const { id } = await imported([]);
    await edit(id, { assigned_to: [CHRIS] });
    assert.equal(eventBy(UID).outbound_dirty, 0);
  });

  it('a server that drops the line takes no assignment away', async () => {
    const { dav, id } = await imported([]);
    await edit(id, { assigned_to: [ANNA] });
    await dav.run();
    dav.put(ics());
    await dav.run();
    assert.deepEqual(people(UID), [ANNA]);
  });

  it('a change made during the push goes out with the next one', async () => {
    const { dav, id } = await imported([]);
    await edit(id, { assigned_to: [ANNA] });
    dav.duringPut = () => {
      dav.duringPut = null;
      db.prepare('DELETE FROM event_assignments WHERE event_id = ?').run(id);
      db.prepare('UPDATE event_attendee_sync SET wanted = 0 WHERE event_id = ?').run(id);
    };
    await dav.run();
    assert.equal(eventBy(UID).outbound_dirty, 1);
    await dav.run();
    assert.ok(!dav.data().some((l) => l.startsWith('ATTENDEE')));
    await dav.run();
    assert.deepEqual(people(UID), []);
  });

  it('off: a changed assignment sends nothing; switched off in between, neither', async () => {
    enable(false);
    const { dav, id } = await imported([]);
    await edit(id, { assigned_to: [ANNA] });
    assert.equal(eventBy(UID).outbound_dirty, 0);
    enable();
    await edit(id, { assigned_to: [ANNA, BEN] });
    enable(false);
    await dav.run();
    assert.ok(!dav.data().some((l) => l.startsWith('ATTENDEE')));
    assert.equal(eventBy(UID).outbound_dirty, 0);
  });

  it('a new event brings its people along, and who is added meanwhile follows', async () => {
    const accountId = connectDav();
    const dav = davServer();
    const id = Number(db.prepare(`INSERT INTO calendar_events
      (title, start_datetime, end_datetime, external_source, target_caldav_account_id, target_caldav_calendar_url, assigned_to, created_by)
      VALUES ('Local', '2035-05-01T09:00', '2035-05-01T10:00', 'local', ?, ?, ?, ?) RETURNING id`).get(accountId, HOME, ANNA, OWNER).id);
    db.prepare('INSERT INTO event_assignments (event_id, user_id) VALUES (?, ?), (?, ?)').run(id, ANNA, id, CHRIS);
    dav.duringPut = () => {
      dav.duringPut = null;
      db.prepare('INSERT INTO event_assignments (event_id, user_id) VALUES (?, ?)').run(id, BEN);
    };
    await dav.run();
    assert.equal(dav.all()[0].split('\n').filter((l) => l.startsWith('ATTENDEE')).length, 1);
    await dav.run();
    assert.match(dav.all()[0], /mailto:anna@home\.example[\s\S]*mailto:ben@home\.example/);
    await dav.run();
    assert.deepEqual(assigned(id), [ANNA, BEN, CHRIS]);
  });
});

// ------------------------------------------------------------------------ Google

/** @param {{ calendars?: string[] }} [opts] */
function googleServer({ calendars = ['primary'] } = {}) {
  /** @type {Map<string, Map<string, any>>} */
  const store = new Map(calendars.map((id) => [id, new Map()]));
  let version = 0;
  const calls = /** @type {{ patch: any[], insert: any[], get: any[], list: any[] }} */ ({ patch: [], insert: [], get: [], list: [] });
  const cal = (/** @type {string} */ id) => /** @type {Map<string, any>} */ (store.get(id));
  const put = (/** @type {any} */ item, id = 'primary') => cal(id).set(item.id, { ...item, etag: `"g${++version}"` });
  const client = {
    calendarList: { get: async (/** @type {any} */ { calendarId }) => ({ data: { accessRole: 'owner', timeZone: 'Europe/Berlin', summary: calendarId, backgroundColor: '#4285F4' } }) },
    colors: { get: async () => ({ data: { event: {} } }) },
    events: {
      list: async (/** @type {any} */ params) => {
        calls.list.push(params);
        return { data: { items: [...cal(params.calendarId).values()], nextSyncToken: 'token' } };
      },
      get: async (/** @type {any} */ params) => { calls.get.push(params); return { data: cal(params.calendarId).get(params.eventId) }; },
      patch: async (/** @type {any} */ params, /** @type {any} */ options) => {
        calls.patch.push({ ...params, options });
        put({ ...cal(params.calendarId).get(params.eventId), ...params.requestBody }, params.calendarId);
        return { data: {} };
      },
      insert: async (/** @type {any} */ params) => {
        calls.insert.push(params);
        put({ id: 'created', status: 'confirmed', ...params.requestBody }, params.calendarId);
        return { data: { id: 'created' } };
      },
    },
  };
  for (const id of calendars) google.setCalendarEnabled(db, id, true, { name: id });
  setCfg('google_refresh_token', 'r');
  setCfg('google_access_token', 'a');
  return { calls, put, item: (/** @type {string} */ id, calendar = 'primary') => cal(calendar).get(id), run: () => googleSync({ createCalendar: () => client }) };
}

/** @param {object} [more] */
const gItem = (more = {}) => ({
  id: 'gev', summary: 'Dentist', status: 'confirmed', organizer: { email: 'primary', self: true },
  start: { dateTime: '2035-04-01T09:00:00Z' }, end: { dateTime: '2035-04-01T10:00:00Z' }, ...more,
});

describe('attendees: Google', () => {
  beforeEach(reset);

  it('reads members, and leaves an event alone whose list Google cut short', async () => {
    const g = googleServer();
    g.put(gItem({ attendees: [{ email: 'anna@home.example' }, { email: 'ben@home.example', responseStatus: 'declined' }, { email: STRANGER }] }));
    await g.run();
    assert.deepEqual(people('gev'), [ANNA]);
    storedNowhere(STRANGER);
    g.put(gItem({ attendees: [], attendeesOmitted: true }));
    await g.run();
    assert.deepEqual(people('gev'), [ANNA]);
    g.put(gItem());
    await g.run();
    assert.deepEqual(people('gev'), []);
  });

  it('writes the list as Google holds it plus the change, without telling anybody', async () => {
    const g = googleServer();
    const ben = { email: 'ben@home.example', responseStatus: 'accepted', comment: 'kept' };
    const self = { email: 'me@account.example', self: true, organizer: true };
    g.put(gItem({ attendees: [self, ben] }));
    await g.run();
    const { id } = eventBy('gev');
    await edit(id, { assigned_to: [ANNA, BEN] });
    const { etag } = g.item('gev');
    await g.run();
    const [patch] = g.calls.patch;
    assert.deepEqual(patch.requestBody.attendees, [self, ben, { email: 'anna@home.example' }]);
    assert.equal(patch.sendUpdates, 'none');
    assert.deepEqual(patch.options, { headers: { 'If-Match': etag } });
    await edit(id, { assigned_to: [ANNA] });
    await g.run();
    assert.deepEqual(g.item('gev').attendees, [self, { email: 'anna@home.example' }]);
    await g.run();
    assert.deepEqual(people('gev'), [ANNA]);
    assert.equal(g.calls.patch.length, 2);
  });

  it('an edit of another field asks for no list and sends none', async () => {
    const g = googleServer();
    g.put(gItem({ attendees: [{ email: 'anna@home.example' }] }));
    await g.run();
    await edit(eventBy('gev').id, { title: 'Orthodontist' });
    await g.run();
    assert.equal(g.calls.get.length, 0);
    assert.ok(!('attendees' in g.calls.patch[0].requestBody) && !('sendUpdates' in g.calls.patch[0]));
  });

  for (const [what, item] of /** @type {[string, object][]} */ ([
    ['a stranger on the list', { attendees: [{ email: STRANGER }] }],
    ['a stranger as the organizer', { organizer: { email: STRANGER } }],
    ["a copy of a member's own event", { organizer: { email: 'ben@home.example' } }],
  ])) {
    it(`${what}: the list is not written, also when they arrive while the change waits`, async () => {
      const g = googleServer();
      g.put(gItem());
      await g.run();
      await edit(eventBy('gev').id, { assigned_to: [ANNA] });
      g.put(gItem(item));
      await g.run();
      assert.ok(g.calls.patch.every((p) => !('attendees' in p.requestBody)));
      assert.deepEqual(people('gev'), [ANNA]);
      assert.ok(locked(eventBy('gev').id));
    });
  }

  it('a new event brings its people along', async () => {
    const g = googleServer();
    const id = Number(db.prepare(`INSERT INTO calendar_events
      (title, start_datetime, end_datetime, external_source, target_google_calendar_id, assigned_to, created_by)
      VALUES ('Local', '2035-05-01T09:00', '2035-05-01T10:00', 'local', 'primary', ?, ?) RETURNING id`).get(ANNA, OWNER).id);
    db.prepare('INSERT INTO event_assignments (event_id, user_id) VALUES (?, ?)').run(id, ANNA);
    await g.run();
    assert.deepEqual(g.calls.insert[0].requestBody.attendees, [{ email: 'anna@home.example' }]);
    assert.equal(g.calls.insert[0].sendUpdates, 'none');
  });

  it('switching it on reads every calendar once in full', async () => {
    enable(false);
    const g = googleServer();
    g.put(gItem({ attendees: [{ email: 'anna@home.example' }] }));
    await g.run();
    await g.run();
    assert.equal(g.calls.list.at(-1).syncToken, 'token');
    assert.deepEqual(people('gev'), []);
    enable();
    await g.run();
    assert.equal(g.calls.list.at(-1).syncToken, undefined);
    assert.deepEqual(people('gev'), [ANNA]);
    await g.run();
    assert.equal(g.calls.list.at(-1).syncToken, 'token', 'once');
  });

  it("the copy in an attendee's own calendar does not take the event over", async () => {
    const g = googleServer({ calendars: ['primary', 'anna@home.example'] });
    g.put(gItem({ attendees: [{ email: 'anna@home.example' }] }));
    g.put(gItem({ organizer: { email: 'primary' }, attendees: [{ email: 'anna@home.example', self: true }] }), 'anna@home.example');
    await g.run();
    await g.run();
    const ref = db.prepare('SELECT external_id FROM external_calendars WHERE id = ?').get(eventBy('gev').calendar_ref_id);
    assert.equal(ref.external_id, 'primary');
  });
});

// -------------------------------------------------------------- iCloud and feeds

describe('attendees: iCloud and feeds', () => {
  beforeEach(reset);

  it('iCloud: reads members and writes the change', async () => {
    setCfg('apple_caldav_url', 'https://dav.example/');
    setCfg('apple_username', 'account@dav.example');
    setCfg('apple_app_password', 'p');
    const dav = davServer();
    dav.put(ics({ lines: ['ORGANIZER;EMAIL=account@dav.example:/1/principal/', at('anna@home.example')] }));
    await appleSync({ makeClient: dav.makeClient });
    assert.deepEqual(people(UID), [ANNA]);
    await edit(eventBy(UID).id, { assigned_to: [BEN] });
    await appleSync({ makeClient: dav.makeClient });
    const lines = dav.data().filter((l) => l.startsWith('ATTENDEE'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /ben@home\.example$/);
  });

  it('a feed is read only, and an event edited here no longer follows it', async () => {
    process.env.ICS_SUBSCRIPTION_ALLOW_PRIVATE_NETWORK = '1';
    const day = shiftDateKey(todayKey(db), 30).replace(/-/g, '');
    const feed = (/** @type {string[]} */ lines) => ics({ lines }).replaceAll('20350401', day);
    let body = feed([at('anna@home.example'), at(STRANGER)]);
    const host = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/calendar' }); res.end(body); });
    await new Promise((resolve) => { host.listen(0, '127.0.0.1', () => resolve(undefined)); });
    try {
      const { port } = /** @type {any} */ (host.address());
      const sub = Number(db.prepare("INSERT INTO ics_subscriptions (name, url, color, created_by) VALUES ('Feed', ?, '#123456', ?) RETURNING id")
        .get(`http://127.0.0.1:${port}/cal.ics`, OWNER).id);
      writeDefaultAssignees(db, 'subscription', sub, [CHRIS]);
      await feedSync(sub);
      assert.deepEqual(people(UID), [ANNA]);
      storedNowhere(STRANGER);
      body = feed([at('ben@home.example')]);
      await feedSync(sub);
      assert.deepEqual(people(UID), [BEN]);
      db.prepare('UPDATE calendar_events SET user_modified = 1').run();
      body = feed([at('anna@home.example')]);
      await feedSync(sub);
      assert.deepEqual(people(UID), [BEN]);
    } finally {
      host.close();
    }
  });
  it('a feed that answers 304 still gets its people once the sync is on', async () => {
    enable(false);
    process.env.ICS_SUBSCRIPTION_ALLOW_PRIVATE_NETWORK = '1';
    const day = shiftDateKey(todayKey(db), 30).replace(/-/g, '');
    const body = ics({ lines: [at('anna@home.example')] }).replaceAll('20350401', day);
    const host = http.createServer((req, res) => {
      if (req.headers['if-none-match'] === '"v1"') { res.writeHead(304); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/calendar', ETag: '"v1"' });
      res.end(body);
    });
    await new Promise((resolve) => { host.listen(0, '127.0.0.1', () => resolve(undefined)); });
    try {
      const { port } = /** @type {any} */ (host.address());
      const sub = Number(db.prepare("INSERT INTO ics_subscriptions (name, url, color, created_by) VALUES ('Feed', ?, '#123456', ?) RETURNING id")
        .get(`http://127.0.0.1:${port}/cal.ics`, OWNER).id);
      await feedSync(sub);
      enable();
      await feedSync(sub);
      assert.deepEqual(people(UID), [ANNA]);
    } finally {
      host.close();
    }
  });
});

describe('attendees: the lines', () => {
  it('a name with quotes or line breaks cannot end its parameter', () => {
    const line = attendeeLine({ address: 'a@b.example', name: 'A"\r\nX-EVIL:1' });
    assert.ok(!/[\r\n]/.test(line));
    const text = patchICSAttendees(ics(), UID, { add: [{ address: 'a@b.example', name: 'A";:"B' }] });
    assert.deepEqual(readICSAttendees(text, UID)?.attendees, [{ address: 'a@b.example', declined: false }]);
    assert.equal(patchICSAttendees(text, UID, { removes: (a) => a === 'a@b.example' }), ics());
  });
});
