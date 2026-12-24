/**
 * Shows the target architecture at work: five providers, one flow.
 * Run: node poc/calendar-sync/demo.ts
 */
process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET ??= 'poc';
process.env.LOG_LEVEL ??= 'error';

const { get } = await import('../../server/db.js');
const { moveIn } = await import('./household.ts');
const { runAll } = await import('./run.ts');
const { outcomeOf, refusedChanges } = await import('./state.ts');

const db = get() as any;
const home = await moveIn(db);
const [google, caldav, icloud, outlook, feed] = home.providers as [any, any, any, any, any];
let now = Date.now();

async function show(title: string, options = {}): Promise<void> {
  console.log(`\n${title}`);
  const results = await runAll(db, home.connections(), { now, limit: 1000, ...options });
  const width = Math.max(...results.map((result) => result.id.length));
  for (const { id, status, sent, changed, errors } of results) {
    const wait = Math.round((outcomeOf(db, id).next_attempt - now) / 60_000);
    const text = errors.map((error) => error.replace(/https?:\/\/\S+\/(?=\S)/g, '')).join('; ');
    console.log(`  ${id.padEnd(width)}  ${status.padEnd(7)}  ${sent} sent, ${changed} stored${text && `  ${text}`}${wait > 0 ? `  next attempt in ${wait} min` : ''}`);
  }
}
const list = (label: string, titles: string[]): void => console.log(`  ${label}: ${titles.join(', ') || 'nothing'}`);
const inApp = (): void => list('In Yuvomi', db.prepare('SELECT title FROM calendar_events ORDER BY title').all().map((row: any) => row.title));
const atProviders = (): void => {
  for (const p of [google, caldav, icloud, outlook]) list(`At ${p.name}`, p.calendars.flatMap((id: string) => p.events(id).map((event: any) => event.title)));
};

google.put('Family', 'g1', 'Dentist');
caldav.put(caldav.calendars[0], 'c1', 'Choir');
icloud.put(icloud.calendars[0], 'i1', 'Swimming');
feed.put(feed.calendars[0], 'f1', 'School holiday');
const ids = [google, caldav, icloud, outlook].map((p) => home.create(p, p.calendars[0], `Picnic for ${p.name}`));
await show('1. First run: events come in, four new ones go out');
inApp(); atProviders();

await show('2. Nothing happened: nothing is read again or written');

home.edit(ids[1]!, { title: 'Picnic in the park' });
home.remove(ids[0]!);
await show('3. One event edited, one deleted in Yuvomi');
atProviders();

google.server.faults = [{ on: 'read', calendar: 'Family', status: 404 }];
google.put('Work', 'g2', 'Stand-up');
caldav.server.faults = [{ status: 401 }];
icloud.server.faults = [{ on: 'create', loseAnswer: true, once: true }];
home.create(icloud, icloud.calendars[0], 'Barbecue');
home.edit(ids[3]!, { title: 'Picnic on Sunday' });
outlook.server.faults = [{ on: 'update', status: 400 }];
feed.server.faults = [{ hang: true }];
await show('4. Five different faults at once: each stays where it is');
inApp();
list('Refused changes to show', refusedChanges(db).map((change: any) => `${change.connection_id}: ${change.error}`));

for (const p of home.providers) p.server.faults = [];
now += 10 * 60_000;
await show('5. Ten minutes later, faults gone: failed servers still wait');
now += 25 * 60_000;
await show('6. The wait is over');
inApp(); atProviders();

await home.close();
