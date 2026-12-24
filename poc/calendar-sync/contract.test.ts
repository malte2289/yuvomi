/**
 * The contract: the same rules against all five providers.
 * Run: node --test poc/calendar-sync/contract.test.ts
 */
process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET ??= 'poc';
process.env.LOG_LEVEL ??= 'error';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, beforeEach } from 'node:test';

const { get } = await import('../../server/db.js');
const { moveIn } = await import('./household.ts');
const { run, runAll } = await import('./run.ts');
const { outcomeOf, refusedChanges } = await import('./state.ts');
type Home = Awaited<ReturnType<typeof moveIn>>;
type Provider = Home['providers'][number];

const db = get() as any;
let home: Home;
beforeEach(async () => {
  await home?.close();
  for (const table of ['calendar_events', 'calendar_pending_deletions', 'external_calendars', 'caldav_calendar_selection', 'caldav_accounts',
    'outlook_event_links', 'outlook_accounts', 'ics_subscriptions', 'google_calendar_selection', 'sync_config', 'users']) db.prepare(`DELETE FROM ${table}`).run();
  db.exec('DROP TABLE IF EXISTS poc_sync_outcomes; DROP TABLE IF EXISTS poc_sync_cursors; DROP TABLE IF EXISTS poc_sync_attempts');
  home = await moveIn(db);
});
after(() => home.close());

const LIMIT = 150;
const sync = (p: Provider, options = {}) => runAll(db, home.connections(p.source), { limit: 5000, ...options });
const titles = (): string[] => db.prepare('SELECT title FROM calendar_events ORDER BY title').all().map((row: any) => row.title);
const there = (p: Provider, calendar = p.calendars[0]): string[] => p.events(calendar).map((event) => event.title).sort();
const outcome = (p: Provider) => outcomeOf(db, home.connections(p.source)[0]!.id);

/** One test per provider the rule applies to. */
function rule(name: string, applies: (p: Provider) => boolean, check: (p: Provider) => Promise<void>): void {
  for (const provider of ['Google', 'CalDAV', 'iCloud', 'Outlook', 'ICS feed']) {
    test(`${name} - ${provider}`, async (t) => {
      const p = home.providers.find((candidate) => candidate.name === provider)!;
      if (!applies(p)) return t.skip('does not apply');
      await check(p);
    });
  }
}
const all = () => true;
const reads = (p: Provider) => p.reads;
const writes = (p: Provider) => p.writes;

rule('events arrive, change and disappear', reads, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist'); p.put(p.calendars[0], 'b', 'Choir');
  await sync(p); assert.deepEqual(titles(), ['Choir', 'Dentist']);
  p.removeAll(p.calendars[0]); p.put(p.calendars[0], 'b', 'Choir, late');
  await sync(p); assert.deepEqual(titles(), ['Choir, late']);
});

rule('local events are created, changed and deleted there', writes, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic');
  await sync(p); assert.deepEqual(there(p), ['Picnic']);
  home.edit(id, { title: 'Picnic in the park' });
  await sync(p); assert.deepEqual(there(p), ['Picnic in the park']);
  assert.deepEqual(titles(), ['Picnic in the park']);
  home.remove(id);
  await sync(p); assert.deepEqual(there(p), []); assert.deepEqual(titles(), []);
});

// ---- Nothing gets lost ----

rule('one bad calendar stops no other', all, async (p) => {
  const [bad, good] = p.calendars;
  if (p.reads) {
    p.put(bad, 'a', 'Lost'); p.put(good, 'b', 'Found');
    p.server.faults = [{ on: 'read', calendar: bad, status: 500 }];
    await sync(p); assert.deepEqual(titles(), ['Found']);
  } else {
    home.create(p, bad, 'Lost'); home.create(p, good, 'Found');
    p.server.faults = [{ on: 'create', calendar: bad, status: 403 }];
    await sync(p); assert.deepEqual(there(p, good), ['Found']);
  }
});

rule('an empty answer deletes nothing', (p) => p.reads && p.name !== 'Google', async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist'); await sync(p);
  p.removeAll(p.calendars[0]); await sync(p);
  assert.deepEqual(titles(), ['Dentist']);
});

rule('an event that could not be stored is fetched again', reads, async (p) => {
  db.exec("CREATE TRIGGER poc_broken BEFORE INSERT ON calendar_events WHEN NEW.title = 'Dentist' BEGIN SELECT RAISE(ABORT, 'broken'); END");
  try {
    p.put(p.calendars[0], 'a', 'Dentist'); p.put(p.calendars[0], 'b', 'Choir');
    await sync(p); assert.deepEqual(titles(), ['Choir']);
  } finally { db.exec('DROP TRIGGER poc_broken'); }
  await sync(p); assert.deepEqual(titles(), ['Choir', 'Dentist']);
});

rule('disconnecting stops the run', all, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist');
  if (p.writes) home.create(p, p.calendars[0], 'Private');
  p.server.before = () => p.disconnect();
  await sync(p);
  assert.ok(!there(p).includes('Private')); assert.ok(!titles().includes('Dentist'));
});

rule('a lost answer makes no duplicate', writes, async (p) => {
  home.create(p, p.calendars[0], 'Picnic');
  p.server.faults = [{ on: 'create', loseAnswer: true, once: true }];
  await sync(p); await sync(p, { force: true }); await sync(p, { force: true });
  assert.deepEqual(there(p), ['Picnic']); assert.deepEqual(titles(), ['Picnic']);
});

rule('a cleared field is cleared there too', writes, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic', 'Park');
  await sync(p); assert.equal(p.events(p.calendars[0])[0]!.location, 'Park');
  home.edit(id, { location: null });
  await sync(p); assert.equal(p.events(p.calendars[0])[0]!.location, null);
});

// ---- Problems show up, nothing hangs ----

rule('a failed run is shown', all, async (p) => {
  p.server.faults = [{ status: 401 }];
  await sync(p); assert.match(outcome(p).last_error!, /401/);
  p.server.faults = [];
  await sync(p, { force: true }); assert.equal(outcome(p).last_error, null);
});

rule('a refused change is reported, and an edit tries again', writes, async (p) => {
  const id = home.create(p, p.calendars[0], 'Picnic'); await sync(p);
  home.edit(id, { title: 'Not allowed' });
  p.server.faults = [{ on: 'update', status: 400 }];
  await sync(p);
  assert.deepEqual(refusedChanges(db).map((change) => change.event_id), [id]);
  assert.deepEqual(titles(), ['Not allowed'], 'the edit is still there');
  p.server.faults = []; home.edit(id, { title: 'Allowed' });
  await sync(p); assert.deepEqual(there(p), ['Allowed']); assert.deepEqual(refusedChanges(db), []);
});

rule('a silent server blocks nothing', all, async (p) => {
  p.server.faults = [{ hang: true }];
  const others = home.providers.filter((other) => other !== p && other.reads);
  for (const other of others) other.put(other.calendars[0], other.source, other.name);
  await runAll(db, home.connections(), { limit: LIMIT * 4 });
  assert.match(outcome(p).last_error!, /No answer within/);
  assert.deepEqual(titles(), others.map((other) => other.name).sort());
});

rule('waits grow after failures', all, async (p) => {
  p.server.faults = [{ status: 503 }];
  let now = Date.now();
  const connection = home.connections(p.source)[0]!;
  const waits: number[] = [];
  for (let i = 0; i < 8; i++) {
    await run(db, connection, { now });
    const { next_attempt } = outcomeOf(db, connection.id);
    waits.push((next_attempt - now) / 60_000);
    const before = p.server.requests.length;
    assert.equal((await run(db, connection, { now: next_attempt - 1 })).status, 'waiting');
    assert.equal(p.server.requests.length, before, 'no request while waiting');
    now = next_attempt;
  }
  assert.deepEqual(waits, [30, 60, 120, 240, 480, 960, 1440, 1440]);
});

// ---- One flow for all ----

rule('only changes are written', all, async (p) => {
  p.put(p.calendars[0], 'a', 'Dentist');
  if (p.writes) home.create(p, p.calendars[0], 'Picnic');
  await sync(p); await sync(p);
  db.exec('CREATE TEMP TABLE poc_writes (n); CREATE TEMP TRIGGER poc_count AFTER UPDATE ON calendar_events BEGIN INSERT INTO poc_writes VALUES (1); END');
  try {
    // Force a full read, so that every event is compared.
    db.prepare('DELETE FROM poc_sync_cursors').run();
    await sync(p); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM poc_writes').get().n, 0);
  } finally { db.exec('DROP TRIGGER poc_count; DROP TABLE poc_writes'); }
});

rule('only changes are fetched', reads, async (p) => {
  for (let i = 0; i < 20; i++) p.put(p.calendars[0], `e${i}`, `Event ${i}`);
  await sync(p); assert.equal(p.server.delivered, 20);
  await sync(p); assert.equal(p.server.delivered, 20);
});

rule('the app can answer during a run', all, async (p) => {
  for (let i = 0; i < 500; i++) {
    if (p.reads) p.put(p.calendars[0], `e${i}`, `Event ${i}`); else home.create(p, p.calendars[0], `Event ${i}`);
  }
  // Count how often something else gets a turn while events are stored or sent.
  let turns = 0; let busy = false;
  const tick = (): void => { turns++; if (busy) setImmediate(tick); };
  p.server.before = (on) => { if (!busy && on === (p.reads ? 'read' : 'create')) { busy = true; setImmediate(tick); } };
  await sync(p); busy = false;
  assert.ok(turns >= 10, `${turns} turns`);
});

test('a second call during a run gets the same run', async () => {
  const connection = home.connections('google')[0]!;
  assert.equal(run(db, connection), run(db, connection));
  await run(db, connection);
});

test('shared code names no provider', () => {
  for (const file of ['types.ts', 'state.ts', 'store.ts', 'send.ts', 'run.ts', 'outbox.ts']) {
    const code = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    // caldav_account_id is a column, not a question about the provider.
    const names = code.replaceAll('caldav_account_id', '').replace(/from '[^']*'/g, '').match(/google|caldav|icloud|apple|outlook|'ics'/gi);
    assert.equal(names, null, `${file}: ${names}`);
  }
});
