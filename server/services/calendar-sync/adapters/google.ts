/**
 * Module: calendar sync, Google
 * Purpose: reads the changes since the last sync token and sends local ones.
 *          Sign-in, selection and tokens live in google-calendar/client.js, the
 *          field mapping in google-calendar/fields.js.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../../../logger.js';
import { withTx } from '../../../db/tx.ts';
import { runSerializedDb } from '../../../utils/sync-lock.js';
import { shiftDateKey } from '../../../utils/timezone.js';
import * as outbound from '../../calendar-outbound/index.js';
import {
  authorizedCalendar, bindToConnection, cfgSet, countFailedEvents, enabledCalendarIds, ensureAccessToken, fetchEventColorMap,
  getSyncToken, GOOGLE_COLOR, GoogleReauthRequiredError, isConnected, isReadonly, isWritableRole, loadCalendarMeta, logSuperseded,
  MAX_EVENT_ATTEMPTS, metaFailure, needsReauth, readEventAgain, recordFailedEvents, recordSyncToken, selectionWatch, unseenFailedEvents, withReauthGuard,
} from '../../google-calendar/client.js';
import { buildGoogleRequest, exdatesOf, inboundFields, originalStartDate, outboundTimeZone, recurrenceRuleOf } from '../../google-calendar/fields.js';
import { calendarDefaultAssignees } from '../../sync-assignment.js';
import { recordSyncOutcome } from '../../sync-outcome.js';
import { createRun, endsRun, syncConnection } from '../run.ts';
import { sendDeletions, sendNewEvents, sendUpdates, type Moved, type Opened } from '../send.ts';
import { recordRefusal } from '../state.ts';
import { storeNow, STORED_COLUMNS } from '../store.ts';
import type { Conn, Connection, Incoming, Place, Reading, RefusalStop, Row, Run, SyncOptions } from '../types.ts';

const log = createLogger('Google');
const ID = 'google';
const READ_ONLY = 'The calendar does not accept changes.';
const YEAR = 365 * 24 * 60 * 60 * 1000;

/** The part of `google.calendar('v3')` that is used. */
export type GoogleClient = Row;
type MetaCache = Map<string, Row | null>;
type Flushed = { deleted: number; updated: number };
type Open = { createCalendar?: (conn: Conn) => GoogleClient };

const refusalStop = (): RefusalStop => outbound.createRefusalStop() as RefusalStop;

/**
 * Google lets the client choose the ID (0-9 and a-v). Derived from the event, a second
 * attempt after a lost answer meets the first one instead of creating a copy. The
 * time goes in because a restored backup gives out row numbers a second time.
 */
const googleEventId = (conn: Conn, { id, created_at: createdAt }: Row): string =>
  createHash('sha256').update(`${outbound.eventUidFor(conn, id)} ${createdAt}`).digest('hex');
const CHOSEN_ID = /^[0-9a-f]{64}$/;

// ---- Reading ------------------------------------------------------------

interface Target { calRefId?: number | null; calColor?: string; colorMap?: Record<string, string>; calTimeZone?: string | null; calendarId?: string | null }

/** Series first: a changed date needs the row of its series. */
function toIncoming(items: Row[], { colorMap = {}, calTimeZone = null }: Target): Incoming[] {
  const events = items.filter(Boolean).map((item): Incoming => {
    const { allDay, startDt, endDt, tzid, rrule } = item.status === 'cancelled'
      ? { allDay: false, startDt: '', endDt: null, tzid: null, rrule: null }
      : inboundFields(item, calTimeZone);
    return {
      id: item.id, title: item.summary || '(kein Titel)', description: item.description || null, location: item.location || null,
      // The calendar's own colour comes from its row; only a colour of the event counts here.
      color: (item.colorId && colorMap[item.colorId]) || null,
      start: startDt, end: endDt, allDay, zone: tzid, rule: rrule, raw: item,
    };
  });
  return [...events.filter((event) => !event.raw.recurringEventId), ...events.filter((event) => event.raw.recurringEventId)];
}

function googlePlace(conn: Conn, { calRefId = null, calendarId = null }: Target): Place {
  const find = conn.prepare(`SELECT ${STORED_COLUMNS} FROM calendar_events WHERE external_calendar_id = ? AND external_source = 'google'`);
  // An event that moved to another selected calendar is reported as cancelled by the old one.
  const remove = conn.prepare(`
    DELETE FROM calendar_events WHERE external_calendar_id = ? AND external_source = 'google'
      AND (? IS NULL OR calendar_ref_id IS NULL OR calendar_ref_id = ?)
  `);
  const deletedHere = conn.prepare("SELECT 1 FROM calendar_pending_deletions WHERE source = 'google' AND event_external_id = ?");
  const except = conn.prepare('INSERT OR IGNORE INTO calendar_event_exceptions (event_id, exception_date) VALUES (?, ?)');
  const owner = conn.prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1');
  const uploads = conn.prepare("SELECT * FROM calendar_events WHERE external_source = 'local' AND target_google_calendar_id = ?");
  const rowOf = (id: string): Row | null => (find.get(id) as Row | undefined) ?? null;
  if (owner.get() === undefined) log.warn('No user in database - new events are not imported.');

  return {
    conn, source: 'google', accountId: null, calRefId,
    createdBy: () => (owner.get() as Row | undefined)?.id ?? null,
    people: () => calendarDefaultAssignees(conn, calRefId),
    handled({ id, raw }) {
      const cancelled = raw.status === 'cancelled';
      if (!cancelled && deletedHere.get(id)) {
        remove.run(id, null, null);
        return true;
      }
      // A date that was changed or cancelled leaves its slot in the series.
      if (raw.recurringEventId) {
        const series = rowOf(raw.recurringEventId);
        const date = originalStartDate(raw);
        if (series && date) except.run(series.id, date);
      }
      if (cancelled) remove.run(id, calRefId, calRefId);
      return cancelled;
    },
    find({ id }) {
      const row = rowOf(id);
      if (row || !calendarId || calRefId === null || !CHOSEN_ID.test(id)) return row;
      // Our own upload whose answer got lost. Booked as edited, so the next pass sends the current state.
      const upload = (uploads.all(calendarId) as Row[]).find((event) => googleEventId(conn, event) === id);
      if (!upload) return null;
      bookUpload(conn, upload, { calendarId, calRefId, googleId: id, snapshot: null, edited: true, cleared: outbound.ALL_CLEARED });
      log.info(`Adopted the earlier upload of event ${upload.id}.`);
      return rowOf(id);
    },
    seriesRowId: ({ raw }) => (raw.recurringEventId ? rowOf(raw.recurringEventId)?.id ?? null : null),
    stored({ rule, raw }, id) {
      if (!rule) return false;
      return exdatesOf(raw).filter((date: string) => except.run(id, date).changes > 0).length > 0;
    },
  };
}

/** Synchronous, for the tests and the retry of single events. */
export function upsertGoogleEvents(
  conn: Conn, items: Row[], calRefId: number | null = null, calColor = GOOGLE_COLOR, colorMap: Record<string, string> = {},
  { fullResync = false, timeMax = null, calTimeZone = null, calendarId = null }:
    { fullResync?: boolean; timeMax?: string | null; calTimeZone?: string | null; calendarId?: string | null } = {},
): { failedIds: string[] } {
  const target = { calRefId, calColor, colorMap, calTimeZone, calendarId };
  const { failed } = storeNow(googlePlace(conn, target), toIncoming(items, target));
  if (fullResync) for (const retire of legacyRetirements(conn, items, new Set(failed), timeMax)) retire();
  return { failedIds: failed };
}

/** A complete read names every series; its dates that were once stored one by one give way to it. */
function legacyRetirements(conn: Conn, items: Row[], failed: Set<string>, timeMax: string | null): (() => void)[] {
  const seen = new Set(items.filter(Boolean).map((item) => item.id));
  return items.filter((item) => item && !item.recurringEventId && recurrenceRuleOf(item) && !failed.has(item.id)).map((item) => () => {
    try {
      withTx(conn, () => retireLegacyInstances(conn, item.id, seen, timeMax));
    } catch (err) {
      log.error(`Could not retire legacy instances of ${item.id}:`, (err as Error).message);
    }
  });
}

function retireLegacyInstances(conn: Conn, seriesId: string, seen: Set<string>, timeMax: string | null): void {
  const series = conn.prepare("SELECT id FROM calendar_events WHERE external_calendar_id = ? AND external_source = 'google'")
    .get(seriesId) as Row | undefined;
  if (!series) return;
  const legacy = conn.prepare(`
    SELECT e.id, e.external_calendar_id, e.start_datetime, e.user_modified,
           (SELECT COUNT(*) FROM event_assignments ea WHERE ea.event_id = e.id) AS assignments
    FROM calendar_events e
    WHERE e.external_source = 'google' AND e.external_calendar_id LIKE ? ESCAPE '\\' AND e.id <> ?
  `).all(`${seriesId.replace(/([%_\\])/g, '\\$1')}\\_%`, series.id) as Row[];
  const drop = conn.prepare('DELETE FROM calendar_events WHERE id = ?');
  const detach = conn.prepare(`
    UPDATE calendar_events SET external_source = 'local', external_calendar_id = NULL, recurrence_rule = NULL WHERE id = ?
  `);
  const except = conn.prepare('INSERT OR IGNORE INTO calendar_event_exceptions (event_id, exception_date) VALUES (?, ?)');
  let removed = 0;
  let kept = 0;
  for (const row of legacy) {
    if (seen.has(row.external_calendar_id)) continue;
    const day = String(row.start_datetime).slice(0, 10);
    // Beyond the window of the read, a missing date says nothing.
    if (timeMax && shiftDateKey(timeMax.slice(0, 10), -1) <= day) continue;
    if (row.user_modified === 0 && row.assignments === 0) {
      drop.run(row.id);
      removed++;
    } else {
      except.run(series.id, day);
      detach.run(row.id);
      kept++;
    }
  }
  if (removed || kept) {
    log.info(`Series ${seriesId}: ${removed} legacy occurrence(s) folded into the series`
      + `${kept ? `, ${kept} kept as separate event(s) because they carry local edits` : ''}.`);
  }
}

const isLiveSeries = (item: Row): boolean => item.status !== 'cancelled' && Boolean(recurrenceRuleOf(item));

/** Everything since the token, or the whole calendar if there is none. null: Google no longer takes the token, the next run reads everything. */
async function listItems(conn: Conn, client: GoogleClient, calendarId: string): Promise<{ items: Row[]; next: string | null; timeMax: string; full: boolean } | null> {
  const syncToken = getSyncToken(conn, calendarId);
  const timeMax = new Date(Date.now() + YEAR).toISOString();
  const items: Row[] = [];
  let pageToken: string | undefined;
  let next: string | null = null;
  do {
    let data: Row;
    try {
      ({ data } = await client.events.list({
        calendarId, singleEvents: false, showDeleted: true, pageToken, ...(syncToken ? { syncToken } : { timeMax }),
      }));
    } catch (err) {
      if ((err as Row).code !== 410 || !syncToken) throw err;
      log.warn(`syncToken invalid (${calendarId}) - full resync.`);
      recordSyncToken(conn, calendarId, null);
      return null;
    }
    items.push(...(data.items || []).filter(Boolean));
    pageToken = data.nextPageToken;
    next = data.nextSyncToken || next;
  } while (pageToken);
  return { items, next, timeMax, full: !syncToken };
}

async function readCalendar(conn: Conn, client: GoogleClient, run: Run, calendarId: string, colorMap: Record<string, string>, metaCache: MetaCache): Promise<Reading | null> {
  const wanted = selectionWatch(conn, calendarId);
  const meta = await loadCalendarMeta(conn, client, calendarId, metaCache);
  const target: Target = { calRefId: meta?.refId ?? null, calColor: meta?.color ?? GOOGLE_COLOR, colorMap, calTimeZone: meta?.timeZone ?? null, calendarId };
  const list = await listItems(conn, client, calendarId);
  if (!list) return null;
  const { items, next, timeMax, full } = list;
  return {
    place: googlePlace(conn, target), events: toIncoming(items, target), wanted,
    async afterStoring({ failed: failedIds }) {
      const failed = new Set(failedIds);
      if (full) {
        for (const retire of legacyRetirements(conn, items, failed, timeMax)) {
          await run.letOthersRun();
          if (!wanted()) return;
          retire();
        }
      }
      const seen = new Set(items.map((item) => item.id));
      const { retry, recovered } = recordFailedEvents(conn, calendarId, { seen, failed });
      if (!full && items.some((item) => recovered.has(item.id) && isLiveSeries(item))) {
        // The dates of a recovered series were skipped while it was missing: read everything once.
        recordSyncToken(conn, calendarId, null);
      } else if (retry) {
        log.warn(`${calendarId}: ${failed.size} event(s) failed to save - syncToken not advanced, retrying next run (up to ${MAX_EVENT_ATTEMPTS} attempts per event).`);
      } else if (next) {
        recordSyncToken(conn, calendarId, next);
      }
      if (target.calRefId != null) await retryFailed(conn, client, calendarId, seen, wanted, target);
    },
  };
}

/** Events that Google will not report by itself: not saved in earlier runs, or their change was given up. */
async function retryFailed(conn: Conn, client: GoogleClient, calendarId: string, seen: Set<string>, wanted: () => boolean, target: Target): Promise<void> {
  for (const eventId of unseenFailedEvents(conn, calendarId, seen)) {
    let item: Row;
    try {
      item = (await client.events.get({ calendarId, eventId })).data;
    } catch (err) {
      if (endsRun(err)) throw err;
      const status = Number((err as Row).code ?? (err as Row).response?.status);
      if (status !== 404 && status !== 410) {
        log.warn(`${calendarId}: could not read event ${eventId} again:`, (err as Error).message);
        if (wanted()) recordFailedEvents(conn, calendarId, { seen: new Set(), failed: new Set([eventId]) });
        continue;
      }
      item = { id: eventId, status: 'cancelled' };
    }
    if (!wanted()) return;
    const failed = storeNow(googlePlace(conn, target), toIncoming([item], target)).failed;
    const { recovered } = recordFailedEvents(conn, calendarId, { seen: new Set([eventId]), failed: new Set(failed) });
    if (recovered.has(eventId) && isLiveSeries(item)) recordSyncToken(conn, calendarId, null);
  }
}

// ---- Sending ------------------------------------------------------------

export function currentGoogleCalendarId(conn: Conn, event: Row): string | null {
  if (!event.calendar_ref_id) return null;
  const row = conn.prepare("SELECT external_id FROM external_calendars WHERE id = ? AND source = 'google'").get(event.calendar_ref_id) as Row | undefined;
  return row?.external_id || null;
}

export const googleCalendarIdForEvent = (conn: Conn, event: Row): string | null =>
  currentGoogleCalendarId(conn, event) || event.target_google_calendar_id || null;

export const pendingDeletionCount = (conn: Conn): number => outbound.pendingDeletionCount(conn, 'google');
export const pendingUpdateCount = (conn: Conn): number => outbound.pendingUpdateCount(conn, 'google');

export async function processPendingDeletions(conn: Conn, client: GoogleClient, { stop = refusalStop() }: { stop?: RefusalStop } = {}): Promise<number> {
  const { done } = await sendDeletions<Row>({
    conn, source: ID, label: 'Google', failureAction: outbound.googleFailureAction,
    rows: () => outbound.pendingDeletions(conn, 'google'),
    locate: (row) => ({ send: { calendarId: row.calendar_external_id, eventId: row.event_external_id } }),
    removeThere: (_row, target) => client.events.delete(target),
  }, stop);
  return done;
}

/** The columns that can be emptied, as Google names them. */
const GOOGLE_NAMES: Record<string, string> = { description: 'description', location: 'location', recurrence_rule: 'recurrence' };

/** An instance of a series has no rule of its own to clear. */
const isInstanceId = (id: string): boolean => /_\d{8}(T\d{6}Z)?$/.test(id);

/**
 * A patch keeps what it does not name, so what was emptied here has to be cleared by
 * name, and a switch between all-day and timed has to clear the other form of the time.
 */
function patchBody(body: Row, googleId: string, fields: Row): Row {
  const time = (value: Row): Row => (value.date ? { dateTime: null, timeZone: null, ...value } : { date: null, ...value });
  const emptied = Object.keys(fields).filter((column) => fields[column] === null && !(column === 'recurrence_rule' && isInstanceId(googleId)));
  return { ...body, ...Object.fromEntries(emptied.map((column) => [GOOGLE_NAMES[column], null])), start: time(body.start), end: time(body.end) };
}

interface GoogleOpened extends Opened { eventId: string; meta: Row }

export async function processPendingUpdates(
  conn: Conn, client: GoogleClient, colorMap: Record<string, string> = {}, metaCache: MetaCache = new Map(),
  { stop = refusalStop() }: { stop?: RefusalStop } = {},
): Promise<number> {
  /**
   * The calendar's data if it takes changes. Otherwise the reason decides: a refusal of the
   * whole account waits, a passing one counts as an attempt, a missing right ends it.
   */
  const writable = async (calendarId: string, row: Row, end: (now: Row, role: string | null) => void): Promise<Row | null> => {
    const meta = await loadCalendarMeta(conn, client, calendarId, metaCache);
    if (meta && isWritableRole(meta.role ?? null)) return meta;
    const refusal = meta ? null : metaFailure(metaCache, calendarId);
    if (refusal && outbound.isGoogleAccountWideRefusal(refusal)) {
      stop.trip(refusal);
      log.warn(`Calendar metadata for ${calendarId} was refused for the whole account, outbound work for event ${row.id} waits without using up an attempt:`, refusal.message);
      return null;
    }
    const now = outbound.reloadEvent(conn, row.id) as Row | null;
    if (!now) return null;
    if (refusal && outbound.googleFailureAction(refusal, now.outbound_attempts) === 'retry') {
      outbound.failOutbound(conn, now.id);
      log.warn(`Calendar metadata for ${calendarId} is unavailable, outbound work for event ${now.id} stays queued (attempt ${now.outbound_attempts + 1}):`, refusal.message);
      return null;
    }
    end(now, meta?.role ?? null);
    return null;
  };
  const refuse = (eventId: number, err: string): void => recordRefusal(conn, ID, { eventId, err });

  return sendUpdates<GoogleOpened>({
    conn, source: ID, label: 'Google', failureAction: outbound.googleFailureAction,
    rows: () => outbound.pendingUpdates(conn, 'google'),
    async openEvent(event) {
      const calendarId = googleCalendarIdForEvent(conn, event);
      if (!calendarId) {
        log.warn(`No Google calendar known for event ${event.id}, outbound work skipped.`);
        outbound.clearOutbound(conn, event.id);
        return null;
      }
      const meta = await writable(calendarId, event, (now, role) => {
        log.warn(`Calendar ${calendarId} has no writable role (role=${role}), skipping outbound work for event ${now.id}.`);
        outbound.clearOutbound(conn, now.id);
        readEventAgain(conn, calendarId, now.external_calendar_id);
        refuse(now.id, READ_ONLY);
      });
      return meta && { calendarId, eventId: event.external_calendar_id, meta };
    },
    async moveThere(event, opened, to): Promise<Moved<GoogleOpened>> {
      let stays = false;
      const meta = await writable(to, event, (now, role) => {
        stays = true;
        if (now.outbound_move_to !== to) return;
        log.warn(`Destination calendar ${to} has no writable role (role=${role}), keeping event ${event.id} in ${opened.calendarId}.`);
        outbound.clearOutboundMove(conn, event.id, to);
        refuse(event.id, READ_ONLY);
      });
      if (!meta) return stays ? 'stay' : 'wait';
      if (outbound.reloadEvent(conn, event.id)?.outbound_move_to !== to) return 'wait';
      const answer = await client.events.move({ calendarId: opened.calendarId, eventId: opened.eventId, destination: to });
      const eventId = answer?.data?.id || opened.eventId;
      conn.prepare(`
        UPDATE calendar_events
        SET calendar_ref_id = ?, external_calendar_id = ?,
            outbound_move_to = CASE WHEN outbound_move_to = ? THEN NULL ELSE outbound_move_to END
        WHERE id = ?
      `).run(meta.refId, eventId, to, event.id);
      return { opened: { calendarId: to, eventId, meta } };
    },
    gaveUp: ({ calendarId, eventId }) => readEventAgain(conn, calendarId, eventId),
    async writeThere(event, { calendarId, eventId, meta }) {
      const { body, snapshot } = buildGoogleRequest(conn, event, colorMap, outboundTimeZone(conn, meta.timeZone));
      await client.events.patch({ calendarId, eventId, requestBody: patchBody(body, eventId, outbound.outgoingFields(event)) });
      return snapshot;
    },
  }, stop);
}

const waitingUploads = (conn: Conn, eventId: number | null = null): Row[] => conn.prepare(`
  SELECT * FROM calendar_events
  WHERE external_source = 'local' AND target_google_calendar_id IS NOT NULL AND (? IS NULL OR id = ?)
`).all(eventId, eventId) as Row[];

interface Uploaded { calendarId: string; calRefId: number; googleId: string; snapshot: string | null; edited: boolean; cleared?: string | null }

/** False if the event stopped waiting for this calendar in the meantime. */
function bookUpload(conn: Conn, event: Row, { calendarId, calRefId, googleId, snapshot, edited, cleared = null }: Uploaded): boolean {
  return conn.prepare(`
    UPDATE calendar_events
    SET external_calendar_id = ?, external_source = 'google', local_calendar_id = NULL, calendar_ref_id = ?,
        color_modified = CASE WHEN color IS NOT NULL THEN 1 ELSE color_modified END,
        outbound_dirty = CASE WHEN ? = 1 THEN 1 ELSE outbound_dirty END,
        outbound_cleared = ?,
        outbound_attempts = CASE WHEN ? = 1 THEN 0 ELSE outbound_attempts END,
        outbound_snapshot = ?
    WHERE id = ? AND external_source = 'local' AND target_google_calendar_id = ?
  `).run(googleId, calRefId, edited ? 1 : 0, cleared, edited ? 1 : 0, snapshot, event.id, calendarId).changes > 0;
}

function uploadLocalEvents(
  conn: Conn, client: GoogleClient, calendarIds: string[], colorMap: Record<string, string>, metaCache: MetaCache, stop: RefusalStop = refusalStop(),
): Promise<number> {
  const active = new Set(calendarIds);
  return sendNewEvents<{ calendarId: string; meta: Row }>({
    conn, connection: ID,
    waiting: (eventId) => waitingUploads(conn, eventId),
    async targetOf({ id, target_google_calendar_id: calendarId }) {
      if (stop.blocks()) return null;
      if (!active.has(calendarId)) {
        log.warn(`Target calendar ${calendarId} not active, skipping event ${id}.`);
        return null;
      }
      const meta = await loadCalendarMeta(conn, client, calendarId, metaCache);
      if (meta && isWritableRole(meta.role ?? null)) return { calendarId, meta };
      const refusal = meta ? null : metaFailure(metaCache, calendarId);
      if (refusal && outbound.isGoogleAccountWideRefusal(refusal)) stop.trip(refusal);
      log.warn(`Target calendar ${calendarId} has no writable role (role=${meta?.role ?? null}), skipping event ${id}.`);
      return meta ? { refused: READ_ONLY } : null;
    },
    async createThere(event, { calendarId, meta }) {
      const { body, snapshot } = buildGoogleRequest(conn, event, colorMap, outboundTimeZone(conn, meta.timeZone));
      const chosen = googleEventId(conn, event);
      let googleId = chosen;
      try {
        googleId = (await client.events.insert({ calendarId, requestBody: { id: chosen, ...body } })).data.id ?? chosen;
      } catch (err) {
        if (endsRun(err) || Number(outbound.outboundErrorStatus(err)) !== 409) throw err;
        // It is there from an attempt whose answer got lost, or was deleted and is wanted again.
        // No read has reported it since, so this row is all there is to know about it.
        await client.events.patch({ calendarId, eventId: chosen, requestBody: { status: 'confirmed', ...patchBody(body, chosen, outbound.outgoingFields(event, outbound.ALL_CLEARED)) } });
      }
      const now = outbound.reloadEvent(conn, event.id);
      const booked = bookUpload(conn, event, {
        calendarId, calRefId: meta.refId, googleId, snapshot, edited: !!now && outbound.mirroredFieldsChanged(event, now),
        cleared: now && outbound.clearedFields(event, now),
      });
      if (!booked) {
        outbound.queueDeletion(conn, { source: 'google', calendarExternalId: calendarId, eventExternalId: googleId });
        log.info(`Event ${event.id} stopped waiting for its upload to ${calendarId} while it was in flight, queued the deletion of the created entry.`);
      }
      return booked;
    },
    failed({ id }, _target, err) {
      const accountWide = outbound.isGoogleAccountWideRefusal(err);
      if (accountWide) stop.trip(err);
      log.error(`Outbound error for event ${id}:`, err.message);
      return accountWide;
    },
  });
}

// ---- The connection -----------------------------------------------------

function googleConnection(conn: Conn, createCalendar: (conn: Conn) => GoogleClient): Connection {
  let track = (client: GoogleClient): GoogleClient => client;
  let assertCurrent = (): void => {};
  return {
    id: ID, name: 'Google',
    active() { assertCurrent(); return true; },
    guard: (work) => withReauthGuard(conn, (tracker: typeof track) => { track = tracker; return work(); }),
    async openSession(run) {
      if (needsReauth(conn)) throw new GoogleReauthRequiredError();
      const bound = bindToConnection(conn, track(createCalendar(conn)) as never, run.request);
      const client = bound.calendar as unknown as GoogleClient;
      ({ assertCurrent } = bound);
      await run.request(() => ensureAccessToken(client));
      const colorMap = await fetchEventColorMap(client as never);
      const metaCache: MetaCache = new Map();
      const readonly = isReadonly(conn);
      if (readonly) log.debug('Read-only mode - outbound sync skipped.');
      return {
        readsChanges: true,
        calendars: enabledCalendarIds(conn).map((calendarId: string) => ({
          name: calendarId, readEvents: () => readCalendar(conn, client, run, calendarId, colorMap, metaCache),
        })),
        ...(!readonly && {
          async sendChanges(stop) {
            const removed = await processPendingDeletions(conn, client, { stop });
            if (removed) log.info(`${removed} pending deletion(s) applied at Google.`);
            const pushed = await processPendingUpdates(conn, client, colorMap, metaCache, { stop });
            if (pushed) log.info(`${pushed} local change(s) pushed to Google.`);
            return removed + pushed;
          },
          async sendNew(stop) {
            const created = await uploadLocalEvents(conn, client, enabledCalendarIds(conn), colorMap, metaCache, stop);
            if (created) log.info(`${created} new event(s) sent to Google.`);
            return created;
          },
        }),
        finish(problems) {
          if (!problems.length) cfgSet(conn, 'google_last_sync', new Date().toISOString());
        },
      };
    },
    // Counts also those that are only tried again and not sent with every run.
    notSaved: () => countFailedEvents(conn),
    report: (error) => recordSyncOutcome(conn, ID, error),
  };
}

export async function sync({ createCalendar = authorizedCalendar as never, ...options }: Open & SyncOptions = {}): Promise<void> {
  return runSerializedDb('google', options.scheduled ? 'scheduled' : 'sync', async (conn: Conn) => {
    if (needsReauth(conn)) throw new GoogleReauthRequiredError();
    try {
      const { problems } = await syncConnection(conn, googleConnection(conn, createCalendar), options);
      // Whoever asked for this run learns that a calendar could not be read.
      if (problems[0]) throw problems[0].err;
    } catch (err) {
      if (!(err as Row).superseded) throw err;
      logSuperseded('Sync');
    }
  }) as Promise<void>;
}

export async function flushOutbound({ createCalendar = authorizedCalendar as never }: Open = {}): Promise<Flushed> {
  return runSerializedDb('google', 'flush', async (conn: Conn) => {
    const idle = { deleted: 0, updated: 0 };
    if (!isConnected(conn) || isReadonly(conn) || needsReauth(conn)) return idle;
    const deletions = pendingDeletionCount(conn) > 0;
    const updates = pendingUpdateCount(conn) > 0;
    const uploads = waitingUploads(conn).length > 0;
    if (!deletions && !updates && !uploads) return idle;
    try {
      return await withReauthGuard(conn, async (track: (client: GoogleClient) => GoogleClient) => {
        const run = createRun({ active: () => true });
        const client: GoogleClient = bindToConnection(conn, track(createCalendar(conn)) as never, run.request).calendar;
        await run.request(() => ensureAccessToken(client));
        const stop = refusalStop();
        const metaCache: MetaCache = new Map();
        const deleted = deletions ? await processPendingDeletions(conn, client, { stop }) : 0;
        const colorMap = (updates || uploads) && !stop.blocks() ? await fetchEventColorMap(client as never) : {};
        const updated = updates && !stop.blocks() ? await processPendingUpdates(conn, client, colorMap, metaCache, { stop }) : 0;
        if (uploads && !stop.blocks()) await uploadLocalEvents(conn, client, enabledCalendarIds(conn), colorMap, metaCache, stop);
        return { deleted, updated };
      });
    } catch (err) {
      if (!(err as Row).superseded) throw err;
      logSuperseded('Outbound pass');
      return idle;
    }
  }) as Promise<{ deleted: number; updated: number }>;
}
