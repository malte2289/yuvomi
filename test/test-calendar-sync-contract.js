/**
 * Test: every calendar provider keeps the same rules
 * Purpose: Google, CalDAV, iCloud, Outlook and subscribed feeds share one flow
 *          (server/services/calendar-sync/). Each rule here runs against all providers it
 *          applies to, through the `sync()` the schedule and the button call. What a single
 *          provider does on top is in its own suite.
 * Run: node --test test/test-calendar-sync-contract.js
 */
process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET ??= 'test-secret';
process.env.LOG_LEVEL ??= 'error';
process.env.ICS_SUBSCRIPTION_ALLOW_PRIVATE_NETWORK = 'true';
for (const key of ['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_REDIRECT_URI']) process.env[key] = 'http://localhost/x';

import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';
import { moveIn } from './calendar-sync-household.js';

const { get } = await import('../server/db.js');
const { connectionError, waitAfter } = await import('../server/services/calendar-sync/state.ts');

/** @typedef {import('./calendar-sync-household.js').Provider} Provider */
const db = get();
/** @type {Awaited<ReturnType<typeof moveIn>>} */
let home;

beforeEach(async () => {
  await home?.close();
  for (const table of ['calendar_events', 'calendar_pending_deletions', 'external_calendars', 'caldav_calendar_selection', 'caldav_accounts',
    'outlook_event_links', 'outlook_accounts', 'ics_subscriptions', 'google_calendar_selection', 'sync_config', 'users',
    'calendar_sync_connections', 'calendar_sync_refusals']) db.prepare(`DELETE FROM ${table}`).run();
  home = await moveIn(db);
});
after(() => home.close());

/** Some services also throw what went wrong, for the button; the status is what counts here. */
const sync = (/** @type {Provider} */ p, options = {}) => p.sync({ limit: 5000, ...options }).catch(() => {});
const titles = () => db.prepare('SELECT title FROM calendar_events ORDER BY title').all().map((/** @type {any} */ row) => row.title);
const there = (/** @type {Provider} */ p, calendar = p.calendars[0]) => p.events(calendar).map((event) => event.title).sort();
const idThere = (/** @type {number} */ id) => /** @type {any} */ (db.prepare('SELECT external_calendar_id AS uid FROM calendar_events WHERE id = ?').get(id)).uid;
const lastError = (/** @type {Provider} */ p) => connectionError(db, p.connection).lastError;

/**
 * One test per provider the rule applies to.
 * @param {string} name
 * @param {string[]} providers
 * @param {(p: Provider) => Promise<void>} check
 */
function rule(name, providers, check) {
  for (const provider of providers) {
    test(`${name} - ${provider}`, () => check(/** @type {Provider} */ (home.providers.find((candidate) => candidate.name === provider))));
  }
}
const ALL = ['Google', 'CalDAV', 'iCloud', 'Outlook', 'ICS feed'];
const READING = ALL.filter((name) => name !== 'Outlook');
const WRITING = ALL.filter((name) => name !== 'ICS feed');
const BOTH_WAYS = READING.filter((name) => WRITING.includes(name));

rule('events arrive, change and disappear', READING, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist'); p.put(p.calendars[0], 'b', 'Choir');
  await sync(p);
  assert.deepEqual(titles(), ['Choir', 'Dentist']);
  p.removeAll(p.calendars[0]); p.put(p.calendars[0], 'b', 'Choir, late');
  await sync(p);
  assert.deepEqual(titles(), ['Choir, late']);
  assert.equal(lastError(p), null);
});

rule('local events are created, changed and deleted there', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic');
  await sync(p);
  assert.deepEqual(there(p), ['Picnic']);
  home.edit(id, { title: 'Picnic in the park' });
  await sync(p);
  assert.deepEqual(there(p), ['Picnic in the park']);
  assert.deepEqual(titles(), ['Picnic in the park']);
  home.remove(id);
  await sync(p);
  assert.deepEqual(there(p), []);
  assert.deepEqual(titles(), []);
});

// ---- Nothing gets lost ----

rule('one bad calendar stops no other', ALL, async (p) => {
  // Refused, silent and cut off: whatever is wrong with one says nothing about the next.
  const troubles = [{ status: p.reads ? 500 : 403 }, ...(p.reads ? [{ hang: true }, { cutOff: true }] : [])];
  const [bad, good] = p.calendars;
  for (const [i, trouble] of troubles.entries()) {
    p.server.faults = [{ on: p.reads ? 'read' : 'create', calendar: bad, ...trouble }];
    if (p.reads) p.put(good, `b${i}`, `Found ${i}`); else home.create(p, good, `Found ${i}`);
    if (p.reads) p.put(bad, `a${i}`, 'Lost'); else home.create(p, bad, 'Lost');
    await sync(p, { limit: 200 });
    if (p.reads) assert.ok(titles().includes(`Found ${i}`) && !titles().includes('Lost'), JSON.stringify([trouble, titles()]));
    else assert.deepEqual(there(p, good), [`Found ${i}`]);
    assert.ok(lastError(p));
  }
});

rule('an event that moved into an unread calendar is kept', ['CalDAV', 'iCloud'], async (p) => {
  const [from, to] = p.calendars;
  p.put(from, 'a', 'Choir'); p.put(from, 'b', 'Dentist');
  await sync(p);
  const idOf = () => /** @type {any} */ (db.prepare("SELECT id FROM calendar_events WHERE external_calendar_id = 'b'").get())?.id;
  const id = idOf();
  assert.ok(id);
  p.removeAll(from); p.put(from, 'a', 'Choir'); p.put(to, 'b', 'Dentist');
  p.server.faults = [{ on: 'read', calendar: to, status: 500 }];
  await sync(p);
  assert.equal(idOf(), id, 'reminders and assignments hang on this row');
  // Once everything could be read, what is gone there goes here too.
  p.server.faults = [];
  p.removeAll(to);
  await sync(p);
  assert.deepEqual(titles(), ['Choir']);
});

rule('changes that cannot be sent do not stop the reading', BOTH_WAYS, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic');
  await sync(p);
  home.edit(id, { title: 'Picnic in the park' });
  p.put(p.calendars[1], 'a', 'Dentist');
  p.server.faults = [{ on: 'update', cutOff: true }];
  await sync(p);
  assert.ok(titles().includes('Dentist'));
});

rule('an event that could not be stored is fetched again', READING, async (p) => {
  db.exec("CREATE TRIGGER test_broken BEFORE INSERT ON calendar_events WHEN NEW.title = 'Dentist' BEGIN SELECT RAISE(ABORT, 'broken'); END");
  try {
    p.put(p.calendars[0], 'a', 'Dentist'); p.put(p.calendars[0], 'b', 'Choir');
    await sync(p, { scheduled: true });
    assert.deepEqual(titles(), ['Choir']);
    assert.match(String(lastError(p)), /1 event\(s\) from .* could not be saved/);
  } finally { db.exec('DROP TRIGGER test_broken'); }
  await sync(p, { scheduled: true });
  assert.deepEqual(titles(), ['Choir', 'Dentist']);
  assert.equal(lastError(p), null);
});

rule('disconnecting stops the run', ALL, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist');
  if (p.writes) home.create(p, p.calendars[0], 'Private');
  let gone = false;
  p.server.before = () => { if (!gone) { gone = true; p.disconnect(); } };
  await sync(p);
  assert.ok(gone);
  assert.ok(!there(p).includes('Private'));
  assert.ok(!titles().includes('Dentist'));
  assert.equal(lastError(p), null, 'no late error for a connection that is gone');
});

rule('a lost answer makes no duplicate', WRITING, async (p) => {
  home.create(p, p.calendars[0], 'Picnic');
  p.server.faults = [{ on: 'create', loseAnswer: true, once: true }];
  for (let i = 0; i < 3; i++) await sync(p);
  assert.deepEqual(there(p), ['Picnic']);
  assert.deepEqual(titles(), ['Picnic']);
});

rule('a new event does not take the place of an older one after a restore', ['Google'], async (p) => {
  const [calendar] = p.calendars;
  const id = home.create(p, calendar, 'Made after the backup');
  await sync(p);
  // The backup knows neither the event nor that its row number was used.
  db.prepare('DELETE FROM calendar_events WHERE id = ?').run(id);
  db.prepare('UPDATE google_calendar_selection SET sync_token = NULL').run();
  const next = home.create(p, calendar, 'New');
  db.prepare("UPDATE calendar_events SET id = ?, created_at = '2027-01-02T03:04:05Z' WHERE id = ?").run(id, next);
  await sync(p); await sync(p);
  assert.deepEqual(there(p), ['Made after the backup', 'New']);
  assert.deepEqual(titles(), ['Made after the backup', 'New']);
});

rule('a cleared field is cleared there too', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic', 'Park');
  await sync(p);
  assert.equal(p.events(p.calendars[0])[0].location, 'Park');
  home.edit(id, { location: null });
  await sync(p);
  assert.equal(p.events(p.calendars[0])[0].location, null);
});

rule('a field filled in there survives an edit of another field here', BOTH_WAYS, async (p) => {
  const id = home.create(p, p.calendars[0], 'Dentist');
  await sync(p);
  p.put(p.calendars[0], idThere(id), 'Dentist', 'Main Street 5');
  home.edit(id, { title: 'Dentist, later' });
  await sync(p);
  assert.deepEqual(p.events(p.calendars[0]), [{ title: 'Dentist, later', location: 'Main Street 5' }]);
});

for (const status of [400, 409]) {
  rule(`after an edit refused with ${status} the event is as it is there`, BOTH_WAYS, async (p) => {
    p.put(p.calendars[0], 'a', 'Dentist');
    await sync(p);
    p.put(p.calendars[0], 'a', 'Dentist', 'Main Street 5');
    const row = () => /** @type {any} */ (db.prepare("SELECT id, title, location FROM calendar_events WHERE external_calendar_id = 'a'").get());
    home.edit(row().id, { title: 'Dentist, later' });
    p.server.faults = [{ on: 'update', status }];
    for (let i = 0; i < 7; i++) await sync(p);
    assert.deepEqual([row().title, row().location], ['Dentist', 'Main Street 5']);
    assert.match(String(lastError(p)), /1 change\(s\) could not be sent/);
    assert.doesNotMatch(String(lastError(p)), /could not be saved/);
  });
}

rule('an event changed on both sides ends up the same on both', BOTH_WAYS, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist');
  await sync(p);
  p.put(p.calendars[0], 'a', 'Dentist', 'Main Street 5');
  home.edit(/** @type {any} */ (db.prepare("SELECT id FROM calendar_events WHERE external_calendar_id = 'a'").get()).id, { title: 'Dentist, later' });
  await sync(p); await sync(p);
  const both = [{ title: 'Dentist, later', location: 'Main Street 5' }];
  assert.deepEqual(p.events(p.calendars[0]), both);
  assert.deepEqual(db.prepare('SELECT title, location FROM calendar_events').all().map((/** @type {any} */ row) => ({ ...row })), both);
});

rule('a field filled in there survives a move to another calendar', ['Google', 'CalDAV'], async (p) => {
  const [from, to] = p.calendars;
  const id = home.create(p, from, 'Dentist');
  await sync(p);
  p.put(from, idThere(id), 'Dentist', 'Main Street 5');
  home.edit(id, p.target(to));
  await sync(p); await sync(p);
  assert.deepEqual([p.events(from), p.events(to)], [[], [{ title: 'Dentist', location: 'Main Street 5' }]]);
});

rule('a field cleared while its event is being sent is cleared there too', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic', 'Park');
  await sync(p);
  home.edit(id, { title: 'Picnic in the park' });
  p.server.before = (on) => { if (on === 'update') { p.server.before = null; home.edit(id, { location: null }); } };
  await sync(p); await sync(p);
  assert.deepEqual(there(p), ['Picnic in the park']);
  assert.equal(p.events(p.calendars[0])[0].location, null);
});

rule('a field cleared while its event is being created is cleared there too', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic', 'Park');
  p.server.before = (on) => { if (on === 'create') { p.server.before = null; home.edit(id, { location: null }); } };
  await sync(p); await sync(p);
  assert.deepEqual(p.events(p.calendars[0]), [{ title: 'Picnic', location: null }]);
});

rule('a field cleared after the answer got lost is cleared there too', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic', 'Park');
  p.server.faults = [{ on: 'create', loseAnswer: true, once: true }];
  await sync(p);
  home.edit(id, { location: null });
  await sync(p); await sync(p);
  assert.deepEqual(p.events(p.calendars[0]), [{ title: 'Picnic', location: null }]);
});

rule('what was cleared once is not cleared again with a later edit', BOTH_WAYS, async (p) => {
  const id = home.create(p, p.calendars[0], 'Dentist', 'Main Street 5');
  await sync(p);
  home.edit(id, { location: null });
  await sync(p);
  p.put(p.calendars[0], idThere(id), 'Dentist', 'Church Street 1');
  home.edit(id, { title: 'Dentist, later' });
  await sync(p);
  assert.deepEqual(p.events(p.calendars[0]), [{ title: 'Dentist, later', location: 'Church Street 1' }]);
});

// ---- Problems show up, nothing hangs ----

rule('a failed run is shown until one works', ALL, async (p) => {
  p.server.faults = [{ status: 403 }];
  await sync(p);
  assert.match(String(lastError(p)), /403/);
  p.server.faults = [];
  await sync(p);
  assert.equal(lastError(p), null);
});

rule('a refused change is shown, and an edit tries again', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic');
  await sync(p);
  home.edit(id, { title: 'Not allowed' });
  p.server.faults = [{ on: 'update', status: 400 }];
  // Some answers end the attempts at once, some after a few runs. What the provider has then counts again.
  for (let i = 0; i < 6; i++) await sync(p);
  assert.match(String(lastError(p)), /1 change\(s\) could not be sent: .*400/);
  assert.ok(!String(lastError(p)).includes('Not allowed'), 'the status names no event');
  p.server.faults = [];
  home.edit(id, { title: 'Allowed' });
  await sync(p);
  assert.deepEqual(there(p), ['Allowed']);
  assert.equal(lastError(p), null);
});

rule('what was refused for good takes the state of the server again', ['CalDAV', 'iCloud'], async (p) => {
  const [calendar] = p.calendars;
  p.put(calendar, 'a', 'Dentist'); p.put(calendar, 'b', 'Choir');
  const scheduled = () => sync(p, { scheduled: true });
  await scheduled();
  const [changed, removed] = ['a', 'b'].map((uid) => /** @type {any} */ (db.prepare('SELECT id FROM calendar_events WHERE external_calendar_id = ?').get(uid)).id);
  home.edit(changed, { title: 'Not allowed' });
  home.remove(removed);
  p.server.faults = [{ on: 'update', status: 422 }, { on: 'remove', status: 422 }];
  for (let i = 0; i < 6; i++) await scheduled();
  p.server.faults = [];
  await scheduled();
  assert.deepEqual(titles(), ['Choir', 'Dentist']);
});

rule('an event whose account was removed goes to the other account that has it', ['CalDAV'], async (p) => {
  const [calendar] = p.calendars;
  const { id } = /** @type {any} */ (db.prepare("INSERT INTO caldav_accounts (name, caldav_url, username, password) SELECT 'Other parent', caldav_url, 'u2', 'p' FROM caldav_accounts RETURNING id").get());
  db.prepare('INSERT INTO caldav_calendar_selection (account_id, calendar_url, calendar_name, enabled) VALUES (?, ?, ?, 1)').run(id, calendar, calendar);
  p.put(calendar, 'a', 'Dentist');
  const scheduled = () => sync(p, { scheduled: true });
  await scheduled(); await scheduled();
  p.disconnect();
  await scheduled();
  const row = /** @type {any} */ (db.prepare("SELECT * FROM calendar_events WHERE external_calendar_id = 'a'").get());
  assert.equal(row.caldav_account_id, id);
  home.edit(row.id, { title: 'Dentist at ten' });
  await scheduled();
  assert.deepEqual(there(p), ['Dentist at ten']);
});

rule('a failed clean-up is shown and made up for', ['CalDAV', 'iCloud'], async (p) => {
  const [calendar] = p.calendars;
  p.put(calendar, 'a', 'Choir'); p.put(calendar, 'b', 'Dentist');
  await sync(p, { scheduled: true });
  p.removeAll(calendar); p.put(calendar, 'a', 'Choir');
  db.exec("CREATE TRIGGER test_kept BEFORE DELETE ON calendar_events BEGIN SELECT RAISE(ABORT, 'broken'); END");
  try {
    await sync(p, { scheduled: true });
    assert.match(String(lastError(p)), /could not be removed/);
    assert.ok(!String(lastError(p)).includes('broken'), 'the status names no database error');
  } finally { db.exec('DROP TRIGGER test_kept'); }
  await sync(p, { scheduled: true });
  assert.deepEqual(titles(), ['Choir']);
  assert.equal(lastError(p), null);
});

rule('changes that wait are shown until they are sent', WRITING, async (p) => {
  const dav = ['CalDAV', 'iCloud'].includes(p.name);
  const statuses = p.name === 'Outlook' ? [429] : [429, 507, ...(dav ? [403] : [])];
  for (const [i, status] of statuses.entries()) {
    const [title, later] = [`Picnic ${i}`, `Picnic ${i} in the park`];
    p.server.faults = [{ on: 'create', status }];
    const id = home.create(p, p.calendars[0], title);
    await p.sync({});
    assert.match(String(lastError(p)), new RegExp(`waiting to be sent: .*${status}`));
    p.server.faults = [];
    await sync(p);
    assert.ok(there(p).includes(title));
    assert.equal(lastError(p), null);

    p.server.faults = [{ on: 'update', status }];
    home.edit(id, { title: later });
    // Reading worked, so "Sync now" reports no failure; the status says what waits.
    await p.sync({});
    assert.match(String(lastError(p)), new RegExp(`waiting to be sent: .*${status}`));
    assert.ok(titles().includes(later), 'what waits is not overwritten');
    p.server.faults = [];
    await sync(p);
    assert.ok(there(p).includes(later));
    assert.equal(lastError(p), null);
  }
});

rule('deleting an event while it is refused stops no other', WRITING, async (p) => {
  const id = home.create(p, p.calendars[0], 'Refused');
  home.create(p, p.calendars[0], 'Picnic');
  p.server.faults = [{ on: 'create', status: 400, once: true }];
  p.server.before = (on) => { if (on === 'create') { p.server.before = null; home.remove(id); } };
  await sync(p);
  assert.deepEqual(there(p), ['Picnic']);
  assert.equal(lastError(p), null, 'nobody can do anything about an event that is gone');
});

rule('a silent server does not hang the run or the others', ALL, async (p) => {
  p.server.faults = [{ hang: true }];
  const others = home.providers.filter((other) => other !== p && other.reads);
  for (const other of others) other.put(other.calendars[0], other.connection, other.name);
  await Promise.all(home.providers.map((each) => sync(each, { limit: each === p ? 200 : 5000 })));
  assert.match(String(lastError(p)), /did not answer within/);
  assert.deepEqual(titles(), others.map((other) => other.name).sort());
});

rule('the schedule waits longer after each failure, a person does not', ALL, async (p) => {
  p.server.faults = [{ status: 503 }];
  let now = Date.now();
  for (let failures = 1; failures <= 8; failures++) {
    await sync(p, { scheduled: true, now });
    const asked = p.server.requests.length;
    await sync(p, { scheduled: true, now: now + waitAfter(failures) - 1 });
    assert.equal(p.server.requests.length, asked, `no request while waiting after ${failures} failure(s)`);
    now += waitAfter(failures);
  }
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => waitAfter(n) / 60_000), [30, 60, 120, 240, 480, 960, 1440, 1440]);
  p.server.faults = [];
  const asked = p.server.requests.length;
  await sync(p, { now });
  assert.ok(p.server.requests.length > asked);
  assert.equal(lastError(p), null);
});

rule('a connection that only sends waits longer too', ['Outlook'], async (p) => {
  const lastSync = () => /** @type {any} */ (db.prepare('SELECT last_sync FROM outlook_accounts').get()).last_sync;
  /** A run a day later, so that no earlier wait is left, and one right after it. @returns how many requests each made */
  let now = Date.now();
  const twoRuns = async () => {
    now += 24 * 60 * 60_000 + 1;
    const counts = [p.server.requests.length];
    for (const at of [now, now + 1]) { await sync(p, { scheduled: true, now: at }); counts.push(p.server.requests.length); }
    return [counts[1] - counts[0], counts[2] - counts[1]];
  };
  // With a valid sign-in the first request is the one that sends.
  db.prepare("UPDATE outlook_accounts SET token_expiry = '2999-01-01T00:00:00Z'").run();
  home.create(p, p.calendars[0], 'Picnic');
  for (const trouble of [{ status: 401 }, { status: 429 }, { status: 503 }, { cutOff: true }]) {
    p.server.faults = [{ on: 'create', ...trouble }];
    const [first, second] = await twoRuns();
    assert.ok(first > 0);
    assert.equal(second, 0, `no request while waiting after ${JSON.stringify(trouble)}`);
    assert.ok(lastError(p));
    assert.equal(lastSync(), null, 'nothing was synced');
  }
  // One event that is refused for good says nothing about the account.
  p.server.faults = [{ on: 'create', status: 400 }];
  assert.ok((await twoRuns()).every((count) => count > 0));
  p.server.faults = [];
  await sync(p);
  assert.deepEqual(there(p), ['Picnic']);
  assert.equal(lastError(p), null);
  assert.ok(lastSync());
});

rule('a person does not get the wait of a scheduled run that stands in line', WRITING, async (p) => {
  p.server.faults = [{ status: 503 }];
  await sync(p);
  const each = p.server.requests.length;
  assert.ok(each > 0);
  await Promise.all([sync(p), sync(p, { scheduled: true }), sync(p)]);
  assert.equal(p.server.requests.length, 3 * each, 'the run under way and the one asked for, not the scheduled one');
});

// ---- Quiet and polite ----

rule('a run without changes writes no event', ALL, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist');
  if (p.writes) home.create(p, p.calendars[0], 'Picnic');
  await sync(p); await sync(p);
  db.exec('CREATE TEMP TABLE test_writes (n); CREATE TEMP TRIGGER test_count AFTER UPDATE ON calendar_events BEGIN INSERT INTO test_writes VALUES (1); END');
  try {
    // Without these marks everything is read and compared again.
    db.prepare('UPDATE ics_subscriptions SET etag = NULL, last_modified = NULL').run();
    db.prepare('UPDATE google_calendar_selection SET sync_token = NULL').run();
    await sync(p);
    assert.equal(/** @type {any} */ (db.prepare('SELECT COUNT(*) AS n FROM test_writes').get()).n, 0);
  } finally { db.exec('DROP TRIGGER test_count; DROP TABLE test_writes'); }
});

rule('the schedule fetches only changes', ['Google', 'ICS feed'], async (p) => {
  for (let i = 0; i < 20; i++) p.put(p.calendars[0], `e${i}`, `Event ${i}`);
  await sync(p, { scheduled: true });
  assert.equal(p.server.delivered, 20);
  await sync(p, { scheduled: true });
  assert.equal(p.server.delivered, 20);
});

rule('the app can answer during a run', ALL, async (p) => {
  for (let i = 0; i < 500; i++) {
    if (p.reads) p.put(p.calendars[0], `e${i}`, `Event ${i}`); else home.create(p, p.calendars[0], `Event ${i}`);
  }
  // Count how often something else gets a turn once events are stored or sent.
  let turns = 0;
  let busy = false;
  const tick = () => { turns++; if (busy) setImmediate(tick); };
  p.server.before = (on) => { if (!busy && on === (p.reads ? 'read' : 'create')) { busy = true; setImmediate(tick); } };
  await sync(p);
  busy = false;
  assert.ok(turns >= 8, `${turns} turns`);
});

test('a feed that answers without any event deletes nothing', async () => {
  const p = home.providers.find(({ name }) => name === 'ICS feed');
  assert.ok(p);
  p.put(p.calendars[0], 'a', 'Dentist');
  await sync(p);
  p.removeAll(p.calendars[0]);
  await sync(p);
  assert.deepEqual(titles(), ['Dentist']);
});
