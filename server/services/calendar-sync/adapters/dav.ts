/**
 * Module: calendar sync, CalDAV and iCloud
 * Purpose: one protocol, one adapter. What differs between the two (accounts and
 *          selection here, a single connection there) is a DavProfile, see
 *          caldav-sync/run.js and apple-calendar.js.
 */
import { readFileSync } from 'node:fs';
import { createLogger } from '../../../logger.js';
import { createUploadGate, acceptsNewEntries } from '../../../utils/caldav-client.js';
import { householdTimeZone } from '../../../utils/timezone.js';
import * as outbound from '../../calendar-outbound/index.js';
import { uploadAttemptsOf, assertUploadNotesReadable } from '../../caldav-upload-attempts.js';
import { pruneDeletedEvents } from '../../calendar-prune.js';
import { storeImportedExceptions } from '../../imported-occurrence-key.js';
import { normalizeRecurrenceOverrides, parseICS, providerStatusOf } from '../../ics-parser.js';
import { icsSnapshot } from '../../outbound-echo.js';
import { calendarDefaultAssignees } from '../../sync-assignment.js';
import { createRun, endsRun, limitedClient } from '../run.ts';
import { sendNewEvents } from '../send.ts';
import { connectionId, rememberQuiet, unchangedSince } from '../state.ts';
import { STORED_COLUMNS } from '../store.ts';
import type { Conn, Connection, Incoming, Reading, RefusalStop, Row, Run, Session, SyncOptions } from '../types.ts';
import { flushAccount, ObjectIndex, processPendingDeletions, processPendingUpdates, type DavObject } from './dav-send.ts';

/** Reading a whole calendar may take longer than one ordinary request. */
const FULL_READ_LIMIT = 5 * 60_000;
const LIMITS = {
  fetchCalendars: undefined, fetchCalendarObjects: FULL_READ_LIMIT,
  createCalendarObject: undefined, updateCalendarObject: undefined, deleteCalendarObject: undefined,
};
/** A new version may read more out of the same objects. */
const { version: APP_VERSION } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };

const refusalStop = (): RefusalStop => outbound.createRefusalStop() as RefusalStop;

/** A calendar of the server that is synced. */
interface DavCalendar { url: string; name: string; server: Row; refId(): number }

type Awaits = (uid: string, calendarUrl: string, objectUrl: string | null, etag: string | null) => boolean;

export interface DavProfile {
  conn: Conn;
  source: 'caldav' | 'apple';
  accountId: number | null;
  name: string;
  log: ReturnType<typeof createLogger>;
  active(): boolean;
  connect(): Promise<Row>;
  /** False: nothing is selected and nothing waits, so the server need not be asked. */
  worthListing(): boolean;
  /** The calendars to sync, null for none in this run. */
  select(listed: Row[], run: Run): DavCalendar[] | null;
  /** Whether the calendar is still selected; for its deletions and while it is stored. */
  isSelected: ((calendarUrl: string) => boolean) | null;
  /** The user who owns new events. */
  createdBy: number;
  awaitsDeletion(): Awaits;
  /** Local events that go to this connection, or one of them. */
  waiting(eventId?: number): Row[];
  /** Whether a waiting event goes to this calendar. */
  goesTo(event: Row, calendarUrl: string, listed: Row[]): boolean;
  /** Where a waiting event goes: a calendar with the row it is booked on, or null. */
  uploadTarget(event: Row, listed: Row[]): { server: Row; url: string; refId(): number } | null;
  buildIcs(event: Row, zone: string): string;
  /** For the immediate attempt: the calendar a mirrored event lies in. */
  calendarOf(event: Row): string | null;
  /** Hook for the colours that an earlier version burnt into events. */
  colors?(listed: Row[]): { note(event: Incoming, row: Row): void; keep(): void; heal(): number[] } | null;
  finished(result: { seen: number; changed: number; removed: number }): void;
}

/** What has to be the same for a calendar not to be read again; null if the server gives no mark. */
function versionsOf(calendars: DavCalendar[]): string | null {
  if (!calendars.length || calendars.some(({ server }) => !server.ctag)) return null;
  return JSON.stringify([APP_VERSION, ...calendars.map(({ url, name, server }) => [url, name, server.ctag, server.calendarColor ?? null])]);
}

function localState({ conn, source, accountId }: DavProfile): string {
  const row = conn.prepare(`
    SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM calendar_events WHERE external_source = ? AND caldav_account_id IS ?
  `).get(source, accountId) as Row;
  return `${row.n} ${row.at}`;
}

/** Nothing is waiting that needs the objects of the server. */
function nothingOpen({ conn, source, accountId }: DavProfile): boolean {
  const scope = { accountId: accountId as never };
  return !outbound.pendingDeletions(conn, source, scope).length && !outbound.pendingUpdates(conn, source, scope).length
    && !uploadAttemptsOf(conn, { source, accountId: accountId as never, kinds: ['event'] }).length;
}

/** The row of a UID; of several, the one at the object's address. false: the UID belongs to another account. */
function rowFinder({ conn, source, accountId, log }: DavProfile) {
  const select = conn.prepare(`
    SELECT ${STORED_COLUMNS} FROM calendar_events WHERE external_calendar_id = ? AND external_source = ? ORDER BY id
  `);
  // A row from before accounts were stored: the first account that has the UID takes it, unless it is meant for another.
  const claim = conn.prepare(`
    UPDATE calendar_events SET caldav_account_id = ?
    WHERE id = ? AND external_source = 'caldav' AND caldav_account_id IS NULL
      AND outbound_dirty = 0 AND outbound_move_to IS NULL
      AND (target_caldav_account_id IS NULL OR target_caldav_account_id = ?
           OR NOT EXISTS (SELECT 1 FROM caldav_accounts a WHERE a.id = calendar_events.target_caldav_account_id))
  `);
  return (uid: string, objectUrl: string | null): Row | null | false => {
    const rows = (select.all(uid, source) as Row[])
      .sort((a, b) => Number(b.external_object_url === objectUrl) - Number(a.external_object_url === objectUrl));
    if (!rows.length) return null;
    const own = rows.find((row) => row.caldav_account_id === accountId);
    if (own) return own;
    if (rows.some((row) => row.caldav_account_id !== null)) return false;
    const claimed = rows.find((row) => claim.run(accountId, row.id, accountId).changes > 0);
    if (!claimed) return false;
    log.info(`Event ${claimed.id} (${uid}) had no account and now belongs to account ${accountId}.`);
    return { ...claimed, caldav_account_id: accountId };
  };
}

function eventsOf(object: Row, log: DavProfile['log']): Incoming[] {
  const where = object.url ?? '(unknown URL)';
  const parsed: Row[] = normalizeRecurrenceOverrides(parseICS(object.data || '', {
    onSkip: (skipped: Row) => log.warn(`Skipped VEVENT (${skipped.reason}) uid=${skipped.uid ?? '(none)'} at ${where}`),
  } as never) as never);
  if (!parsed.length && !String(object.data || '').includes('BEGIN:VEVENT')) log.warn(`Calendar object without any VEVENT at ${where}`);
  return parsed.map((event) => ({
    id: event.uid, title: event.summary, description: event.description, location: event.location, color: event.color ?? null,
    start: event.dtstart, end: event.dtend, allDay: event.allDay, zone: event.tzid ?? null, rule: event.rrule,
    status: providerStatusOf(event as never) as string | null, url: object.url ?? null, raw: { object, event },
  }));
}

/** What the read of all calendars leaves behind for pruning and sending. */
interface Account {
  uids: Set<string>;
  objects: Map<string, DavObject>;
  read: { url: string; refId: number; name: string; uids: Set<string> }[];
  complete: boolean;
  /** Events that could not be stored: the calendar must be read again, changed or not. */
  unsaved: number;
  seen: number;
  changed: Set<number>;
}

async function readCalendar(profile: DavProfile, client: Row, account: Account, calendar: DavCalendar, listed: Row[], colors: ReturnType<NonNullable<DavProfile['colors']>> | undefined): Promise<Reading> {
  const { conn, source, accountId, log } = profile;
  let objects: Row[];
  try {
    objects = await client.fetchCalendarObjects({ calendar: calendar.server });
  } catch (err) {
    account.complete = false;
    log.error(`Failed to fetch calendar objects from ${calendar.name}:`, (err as Error).message);
    throw err;
  }
  const refId = calendar.refId();
  const people = calendarDefaultAssignees(conn, refId) as number[];
  const find = rowFinder(profile);
  const seriesRow = conn.prepare(`
    SELECT id FROM calendar_events WHERE external_calendar_id = ? AND external_source = ? AND caldav_account_id IS ? ORDER BY id LIMIT 1
  `);
  const found: (() => void)[] = [];
  const events = objects.flatMap((object) => eventsOf(object, log));
  let awaitsDeletion = profile.awaitsDeletion();

  const entryOf = ({ object }: Row): DavObject => ({ url: object.url, etag: object.etag, data: object.data, calendarUrl: calendar.url });
  /** Asked before storing and after each pause, in which a deletion can have been queued too. */
  const wanted = (): boolean => {
    awaitsDeletion = profile.awaitsDeletion();
    return profile.isSelected?.(calendar.url) ?? true;
  };
  const abandoned = (): void => {
    log.info(`Calendar ${calendar.name} was deselected during the sync, skipping it.`);
    account.complete = false;
  };
  /** Our own upload whose answer got lost: the local row takes the object over. */
  const adoptOwn = ({ id, url }: Incoming): boolean => !!url && outbound.adoptOwnEventUpload(conn, {
    source, uid: id, objectUrl: url, calRefId: refId, calendarUrl: calendar.url, accountId: accountId as never,
    isWaitingHere: (eventId: number) => profile.waiting(eventId).some((event) => profile.goesTo(event, calendar.url, listed)),
  });

  return {
    events, abandoned, wanted,
    place: {
      conn, source, accountId, calRefId: refId,
      createdBy: () => profile.createdBy, people: () => people,
      handled(event) {
        const { id: uid, url, raw } = event;
        const unbooked = outbound.isUnbookedOwnUpload(conn, { source, uid, calendarUrl: calendar.url });
        const gone = awaitsDeletion(uid, calendar.url, url ?? null, raw.object.etag ?? null);
        // An upload that nobody waits for any more is no event of this account; it is cleaned up later.
        const leftover = unbooked && !gone && !adoptOwn(event);
        // The index by UID alone (iCloud) must not know it: the event can lie elsewhere under the same UID.
        if (url && (!leftover || accountId !== null)) found.push(() => account.objects.set(uid, entryOf(raw)));
        if (leftover) return true;
        account.uids.add(uid);
        return gone;
      },
      find(event) {
        const row = find(event.id, event.url ?? null);
        return row === null && adoptOwn(event) ? find(event.id, event.url ?? null) : row;
      },
      seriesRowId: ({ raw }) => (raw.event.seriesUid ? (seriesRow.get(raw.event.seriesUid, source, accountId) as Row | undefined)?.id ?? null : null),
      stored(event, id, before) {
        if (before) colors?.note(event, before);
        const { rrule, exdates } = event.raw.event;
        return !!rrule && Array.isArray(exdates) && storeImportedExceptions(conn, id, event.raw.event) > 0;
      },
    },
    afterStoring({ seen, changed, failed }) {
      const uids = new Set(events.map((event) => event.id));
      for (const add of found) add();
      if (account.objects instanceof ObjectIndex) {
        for (const object of objects) if (object.url) account.objects.noteObject(entryOf({ object }));
      }
      account.read.push({ url: calendar.url, refId, name: calendar.name, uids });
      account.seen += seen;
      account.unsaved += failed.length;
      for (const id of changed) account.changed.add(id);
      colors?.keep();
    },
  };
}

async function uploadWaitingEvents(profile: DavProfile, client: Row, listed: Row[], stop: RefusalStop): Promise<number> {
  const { conn, source, accountId, log } = profile;
  const zone = householdTimeZone(conn) as string;
  const gate = createUploadGate(stop as never);
  const uploaded = await sendNewEvents<{ server: Row; url: string; refId(): number }>({
    conn, connection: connectionId(source, accountId),
    waiting: (eventId) => profile.waiting(eventId),
    targetOf(event) {
      const target = profile.uploadTarget(event, listed);
      if (!target || gate.isClosed(target.server.url)) return null;
      if (acceptsNewEntries(target.server as never)) return target;
      log.warn(`Calendar ${target.url} is read-only for this account; event ${event.id} stays local until it accepts new events or the event gets another calendar.`);
      return { refused: 'The calendar does not accept new events.' };
    },
    async createThere(event, { server, url, refId }) {
      const uid = outbound.eventUidFor(conn, event.id);
      const ics = profile.buildIcs(event, zone);
      const { objectUrl, adopted } = await outbound.uploadNewEvent(conn, client, server, uid, ics, { source, eventId: event.id, accountId } as never);
      return outbound.bookEventUpload(conn, event as never, {
        source, uid, objectUrl, calRefId: refId(), adopted, accountId: accountId as never, calendarUrl: url,
        // CalDAV rows name their target; for iCloud only the row itself says whether it still wants to go there.
        wantsUploadHere: (accountId === null ? (row: Row) => profile.waiting(row.id).length > 0 : null) as never,
        snapshot: icsSnapshot(event as never, ics, uid, zone as never),
      } as never) === 'mirrored';
    },
    failed(event, target, err) {
      const closed = !!target && gate.refused(target.server.url, err);
      if (!closed) log.error(`Failed to upload event ${event.id}:`, err.message);
      return closed;
    },
  });
  gate.report((calendarUrl: string, err: Error, count: number) => log.error(
    `Calendar ${calendarUrl} is not accepting uploads (${err.message}); ${count} event(s) stay local and are tried again on the next run.`,
  ));
  return uploaded;
}

export function davConnection(profile: DavProfile, { scheduled = false, now = Date.now() }: SyncOptions = {}): Connection {
  const { conn, source, accountId, log } = profile;
  const id = connectionId(source, accountId);

  return {
    id, name: profile.name, active: profile.active,
    async openSession(run): Promise<Session | null> {
      const client = limitedClient(await run.request(() => profile.connect()), run, LIMITS);
      if (!profile.worthListing()) return null;
      const listed: Row[] = await client.fetchCalendars();
      const calendars = profile.select(listed, run);
      if (!calendars) return null;
      assertUploadNotesReadable(conn);

      const colors = profile.colors?.(listed);
      const account: Account = {
        uids: new Set(), objects: accountId === null ? new Map() : new ObjectIndex(), read: [], complete: true, unsaved: 0, seen: 0, changed: new Set(),
      };
      const versions = versionsOf(calendars);
      // Only for the schedule: whoever presses the button wants to be sure.
      const unchanged = scheduled && nothingOpen(profile) && unchangedSince(conn, id, { calendars: versions, rows: localState(profile) }, now);
      if (unchanged) log.debug(`[${id}] Nothing changed on the server, not reading it again.`);
      let removed = 0;

      return {
        readsChanges: false,
        calendars: unchanged ? [] : calendars.map((calendar) => ({
          name: calendar.name, readEvents: () => readCalendar(profile, client, account, calendar, listed, colors),
        })),
        afterReading() {
          for (const id of colors?.heal() ?? []) account.changed.add(id);
          if (!account.complete) {
            // What is missing here may have moved into the calendar that could not be read.
            log.info(`[${id}] Not every calendar could be read, events that are missing are kept until the next run.`);
            return;
          }
          for (const calendar of account.read) {
            try {
              const count = pruneDeletedEvents(conn, {
                calRefId: calendar.refId, calendarUids: calendar.uids, accountUids: account.uids, source, calendarName: calendar.name, accountId,
              } as never);
              if (count) log.info(`Calendar "${calendar.name}": removed ${count} event(s) deleted on the server.`);
              removed += count;
            } catch (err) {
              log.error(`Failed to prune deleted events for calendar "${calendar.name}":`, (err as Error).message);
            }
          }
        },
        async sendChanges(stop) {
          if (unchanged) return;
          const urls = new Set(account.read.map((calendar) => calendar.url));
          await outbound.releaseLeftoverUploads(conn, client, {
            source, accountId, calendarUrls: urls, stop,
            wantsUploadHere: accountId === null ? (row: Row) => profile.waiting(row.id).length > 0 : null,
          } as never);
          run.check();
          const outcome = { sent: 0 };
          await processPendingDeletions(conn, client, source, account.objects, urls, {
            accountId, complete: account.complete, outcome, isSelected: profile.isSelected, stop,
          });
          if (outcome.sent) log.info(`${outcome.sent} pending deletion(s) applied on the server.`);
          const pushed = await processPendingUpdates(conn, client, source, account.objects,
            new Map(calendars.map((calendar) => [calendar.url, calendar.server])), { accountId, fullRun: true, stop });
          if (pushed) log.info(`${pushed} local change(s) pushed to the server.`);
        },
        async sendNew(stop) {
          const uploaded = await uploadWaitingEvents(profile, client, listed, stop);
          account.seen += uploaded;
          removed += uploaded;
        },
        finish(problems) {
          if (!unchanged) {
            const quiet = versions && !problems.length && account.complete && !account.unsaved && nothingOpen(profile);
            rememberQuiet(conn, id, quiet ? { calendars: versions, rows: localState(profile), readAt: now } : null);
          }
          profile.finished({ seen: account.seen, changed: account.changed.size + removed, removed });
        },
      };
    },
  };
}

/** The immediate attempt after an edit. Never throws: what fails stays for the next run. */
export async function flushDav(profile: DavProfile, options: SyncOptions = {}): Promise<{ deleted: number; updated: number }> {
  const { conn, source, accountId, isSelected, log } = profile;
  const scope = { accountId: accountId as never };
  const deletions = outbound.pendingDeletions(conn, source, scope)
    .filter((row: Row) => row.object_url && (!row.calendar_external_id || !isSelected || isSelected(row.calendar_external_id)));
  const updates = outbound.pendingUpdates(conn, source, scope)
    .map((event: Row) => ({ ...event, __calendarUrl: profile.calendarOf(event) } as Row))
    .filter((event: Row) => event.external_object_url && event.__calendarUrl);
  const uploads = profile.waiting().length > 0;
  let result = { deleted: 0, updated: 0 };
  if (!deletions.length && !updates.length && !uploads) return result;
  try {
    const run = createRun(profile, options);
    const client = limitedClient(await run.request(() => profile.connect()), run, LIMITS);
    const stop = refusalStop();
    if (deletions.length || updates.length) {
      result = await flushAccount(conn, client, source, {
        deletions, updates, needsCalendars: updates.some((event: Row) => event.outbound_move_to), accountId, isSelected, stop,
      });
    }
    if (uploads && !stop.blocks()) {
      const listed: Row[] = await client.fetchCalendars();
      if (listed?.length) await uploadWaitingEvents(profile, client, listed, stop);
    }
  } catch (err) {
    if (!endsRun(err)) log.warn(`Immediate outbound attempt failed for ${profile.name}: ${(err as Error).message}`);
  }
  return result;
}
