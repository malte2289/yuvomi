/**
 * Module: calendar sync, sending to a DAV server (CalDAV and iCloud)
 * Purpose: finds the object behind a waiting deletion or change and says how it is
 *          deleted, moved and written. The loops are in ../send.ts.
 *
 * With an account (CalDAV) the read of that account decides which object is meant,
 * and the stored address only helps to choose. iCloud has one connection and one
 * object per UID.
 */
import { createLogger } from '../../../logger.js';
import { patchICSEvent } from '../../../utils/ics-patch.js';
import { eventDateTimeFields, rruleForDtstart } from '../../../utils/ics-datetime.js';
import { householdTimeZone } from '../../../utils/timezone.js';
import { nearestIcalColorName } from '../../../utils/ical-color.js';
import { calendarDisplayName } from '../../../utils/calendar-meta.js';
import { findObjectWithUid } from '../../../utils/own-uid.js';
import { isOriginRefusal, isAccountWideRefusal, sameObjectAddress, collectionUrlOf as addressCollection } from '../../../utils/caldav-client.js';
import * as outbound from '../../calendar-outbound/index.js';
import { upsertExternalCalendar } from '../../external-calendars.js';
import { outboundEvent, outboundRecurrenceRule } from '../../outbound-dtstart.js';
import { icsSnapshot } from '../../outbound-echo.js';
import { endsRun } from '../run.ts';
import { sendDeletions, sendUpdates, type Located, type Moved, type Opened } from '../send.ts';
import type { Conn, RefusalStop, Row } from '../types.ts';

const log = createLogger('CalDAVOutbound');
const collectionUrlOf = (url: string): string | undefined => addressCollection(url) ?? undefined;
const label = (source: string): string => (source === 'apple' ? 'Apple' : 'CalDAV');

/** A calendar object as it lay on the server when it was read. */
export interface DavObject { url: string; etag?: string; data?: string; calendarUrl?: string }

/**
 * The objects of an account by UID. The same UID can lie in several calendars, and an
 * object at an address may be unreadable (`uid: null`); both matter before a DELETE.
 */
export class ObjectIndex extends Map<string, DavObject> {
  readonly #byUrl = new Map<string, { uid: string | null; entry: DavObject }>();
  readonly #byCalendarUid = new Map<string, DavObject>();

  static #key(calendarUrl: string, uid: string): string { return `${calendarUrl}\n${uid}`; }

  static from(entries: Iterable<[string, DavObject]> | null | undefined): ObjectIndex {
    if (entries instanceof ObjectIndex) return entries;
    const index = new ObjectIndex();
    for (const [uid, entry] of entries ?? []) index.set(uid, entry);
    return index;
  }

  override set(uid: string, entry: DavObject): this {
    super.set(uid, entry);
    if (entry?.url) {
      const known = this.#byUrl.get(entry.url);
      if (!known || known.uid === null) this.#byUrl.set(entry.url, { uid, entry });
    }
    if (entry?.calendarUrl) this.#byCalendarUid.set(ObjectIndex.#key(entry.calendarUrl, uid), entry);
    return this;
  }

  /** Something lies there, even if no event could be read from it. */
  noteObject(entry: DavObject): void {
    if (entry?.url && !this.#byUrl.has(entry.url)) this.#byUrl.set(entry.url, { uid: null, entry });
  }

  /** undefined: nothing seen at this address; null: an object without a readable event. */
  uidAt(url: string | null): string | null | undefined { return this.at(url)?.uid; }

  at(url: string | null): { uid: string | null; entry: DavObject } | undefined {
    return url ? this.#byUrl.get(url) : undefined;
  }

  /** The object of this UID: at its address, else in its calendar, else anywhere in the account. */
  find({ uid, url = null, calendarUrl = null, anywhere = true, unparsed = false }:
    { uid: string; url?: string | null; calendarUrl?: string | null; anywhere?: boolean; unparsed?: boolean }): DavObject | null {
    const there = this.at(url);
    if (there && (there.uid === uid || (unparsed && there.uid === null))) return there.entry;
    const inCalendar = calendarUrl ? this.#byCalendarUid.get(ObjectIndex.#key(calendarUrl, uid)) : null;
    return inCalendar ?? (anywhere ? this.get(uid) ?? null : null);
  }
}

/** The household's fields for the VEVENT. A field that is `null` is removed there, one that is missing stays as it is. */
export function icsFieldsForEvent(event: Row, householdZone: string | null = null): { fields: Row; tzid: string | null } {
  const when = eventDateTimeFields(outboundEvent(event as never, { householdZone } as never) as never, householdZone as never) as Row;
  const { description, location, recurrence_rule: rule } = outbound.outgoingFields(event);
  const fields: Row = {
    SUMMARY: event.title,
    ...(description !== undefined && { DESCRIPTION: description }),
    ...(location !== undefined && { LOCATION: location }),
    ...(rule !== undefined && { RRULE: rule && rruleForDtstart(outboundRecurrenceRule(event as never) as never, when as never) }),
    DTSTART: when.dtstart, DTEND: when.dtend,
  };
  // Only a colour that was removed here is removed there.
  const colorName = nearestIcalColorName(event.color);
  if (colorName) fields.COLOR = colorName;
  else if (!event.color && event.color_modified) fields.COLOR = null;
  return { fields, tzid: when.tzid };
}

export function filenameFromUrl(url: string, uid: string): string {
  const last = String(url).split('/').filter(Boolean).pop();
  return last?.includes('.') ? last : `${uid}.ics`;
}

/** Single objects by address, for the immediate attempt, which reads no calendar as a whole. */
export async function fetchObjectsByUrl(client: Row, wanted: { uid: string; url?: string | null; calendarUrl?: string | null }[]): Promise<Map<string, DavObject>> {
  const found = new Map<string, DavObject>();
  const byCalendar = Map.groupBy(wanted.filter((item) => item.url && item.calendarUrl), (item) => item.calendarUrl!);
  for (const [calendarUrl, items] of byCalendar) {
    try {
      const objects: Row[] = await client.fetchCalendarObjects({ calendar: { url: calendarUrl }, objectUrls: items.map((item) => item.url) });
      for (const object of objects ?? []) {
        const match = items.find((item) => sameObjectAddress(item.url, object.url));
        if (match) found.set(match.uid, { url: match.url!, etag: object.etag, data: object.data, calendarUrl });
      }
    } catch (err) {
      if (endsRun(err)) throw err;
      log.warn(`Could not fetch calendar objects from ${calendarUrl} for the immediate attempt: ${(err as Error).message}`);
    }
  }
  return found;
}

interface Scope {
  /** The CalDAV account the client belongs to; null for iCloud. */
  accountId?: number | null;
  /** Shared by all steps of a run: after a refusal of the whole account nothing more goes out. */
  stop?: RefusalStop;
}

interface DeletionScope extends Scope {
  /** Whether every selected calendar was read. */
  complete?: boolean;
  /**
   * A deletion in a deselected calendar waits: switching off does not mean cleaning up. Asked
   * right before each request, because the selection can change while others are under way.
   */
  isSelected?: ((calendarUrl: string) => boolean) | null;
  /** Counts what the server really deleted. */
  outcome?: { sent: number } | null;
}

interface DeleteTarget { url: string; etag: string | undefined; conditional: boolean }

/**
 * @param ownCalendarUrls the calendars read in this run; without a complete read (immediate
 *   attempt) "the server no longer has it" is not proven, and a deletion stays.
 */
export async function processPendingDeletions(
  conn: Conn, client: Row, source: string, objectIndex: Map<string, DavObject>, ownCalendarUrls: Set<string> | null = null,
  { accountId = null, complete = true, isSelected = null, outcome = null, stop = outbound.createRefusalStop() as RefusalStop }: DeletionScope = {},
): Promise<number> {
  const index = accountId == null ? null : ObjectIndex.from(objectIndex);
  const to = (url: string, etag: string | undefined, conditional = false): Located<DeleteTarget> =>
    ({ send: { url, etag, conditional }, collection: collectionUrlOf(url) });
  const changed = (uid: string): Located<DeleteTarget> =>
    ({ drop: `The entry of event ${uid} in its old calendar has changed since its removal was queued` });

  /**
   * The rest of a move whose source refused the DELETE. It means the object at this address in
   * the state that was copied, so it is not looked up by UID and carries that state's ETag.
   */
  const locateRest = (row: Row, uid: string): Located<DeleteTarget> => {
    const entry = objectIndex.get(uid);
    const seen = index ? index.at(row.object_url) : (entry?.url === row.object_url ? { uid, entry } : undefined);
    const other = seen && ((seen.uid !== null && seen.uid !== uid) || (seen.entry?.etag && seen.entry.etag !== row.etag));
    return other ? changed(uid) : to(row.object_url, row.etag, true);
  };

  const { done, sent } = await sendDeletions<DeleteTarget>({
    conn, source, accountId, label: label(source), failureAction: outbound.davFailureAction,
    rows: () => outbound.pendingDeletions(conn, source, { accountId: accountId as never }),
    locate(row) {
      const { event_external_id: uid, calendar_external_id: calendarUrl, object_url: stored } = row;
      // Not read in this run: nobody knows whether it is still there.
      if (calendarUrl && ownCalendarUrls && !ownCalendarUrls.has(calendarUrl)) return null;
      if (calendarUrl && isSelected && !isSelected(calendarUrl)) return null;
      if (outbound.isConditionalDeletion(row)) return locateRest(row, uid);

      let known: DavObject | null | undefined;
      let url: string | null;
      if (index) {
        known = index.find({ uid, url: stored, calendarUrl: calendarUrl || null, anywhere: !calendarUrl, unparsed: true });
        // An object missing from an answer is not proven gone: the stored address is asked,
        // unless another event lies there now. A 404 then settles it.
        url = known?.url ?? (stored && index.uidAt(stored) === undefined ? stored : null);
        if (!url && stored && ownCalendarUrls) return { drop: `Another entry now lives at the stored address of event ${uid}` };
        if (!url && ownCalendarUrls && !calendarUrl && !complete) return null;
      } else {
        known = objectIndex.get(uid);
        url = stored || known?.url || null;
      }
      if (url) return to(url, known?.etag);
      return ownCalendarUrls ? { drop: `Event ${uid} is no longer on the server` } : null;
    },
    removeThere: (_row, { url, etag }) => client.deleteCalendarObject({ calendarObject: { url, etag } }),
    answer(row, { conditional }, err) {
      // A later attempt would pass only with a fresh ETag, and delete what the condition protects.
      if (conditional && outbound.outboundErrorStatus(err) === 412) return changed(row.event_external_id);
      if (!isOriginRefusal(err)) return undefined;
      const where = `The stored address of event ${row.event_external_id} is not on the server of its account`;
      if (ownCalendarUrls) return { drop: `${where} and the account does not hold the entry`, warn: true };
      log.warn(`[${label(source)}] ${where}, leaving its deletion to the next sync run.`);
      return null;
    },
  }, stop);
  if (outcome) outcome.sent += sent;
  return done;
}

interface DavOpened extends Opened { url: string; known: DavObject }

/** @param calendarsByUrl null: the calendars could not be listed, moves wait */
export async function processPendingUpdates(
  conn: Conn, client: Row, source: string, objectIndex: Map<string, DavObject>, calendarsByUrl: Map<string, Row> | null = null,
  { accountId = null, fullRun = false, stop = outbound.createRefusalStop() as RefusalStop }: Scope & { fullRun?: boolean } = {},
): Promise<number> {
  const index = accountId == null ? null : ObjectIndex.from(objectIndex);
  const calendarOf = conn.prepare('SELECT external_id FROM external_calendars WHERE id = ? AND source = ?');
  const zone = householdTimeZone(conn);

  /** The object with the household's fields. What Yuvomi does not know stays: guests, alarms, categories. */
  const patched = (event: Row, known: DavObject): string | null => {
    const { fields, tzid } = icsFieldsForEvent(event, zone);
    const data = patchICSEvent(known.data as never, event.external_calendar_id, fields, { tzid } as never) as string | null;
    if (data) return data;
    log.warn(`[${label(source)}] Event ${event.external_calendar_id} has no editable VEVENT in its calendar object, dropping its update.`);
    outbound.clearOutbound(conn, event.id);
    return null;
  };
  const snapshotOf = (event: Row, data: string) => icsSnapshot(event as never, data, event.external_calendar_id, zone as never) as string | null;

  return sendUpdates<DavOpened>({
    conn, source, accountId, label: label(source), failureAction: outbound.davFailureAction,
    collectionOf: (calendarUrl) => calendarUrl,
    rows: () => outbound.pendingUpdates(conn, source, { accountId: accountId as never }),
    async openEvent(event) {
      const { external_calendar_id: uid, external_object_url: stored, calendar_ref_id: ref } = event;
      const known = index
        ? index.find({ uid, url: stored, calendarUrl: ref ? (calendarOf.get(ref, source) as Row | undefined)?.external_id ?? null : null })
        : objectIndex.get(uid);
      const url = (index ? known?.url : stored || known?.url) || null;
      if (known?.data && url) return { calendarId: known.calendarUrl!, collection: collectionUrlOf(url), url, known };
      // Building it anew would lose what Yuvomi does not know. The immediate attempt fetches single objects and says nothing.
      if (url || (index && fullRun)) log.warn(`[${label(source)}] No source object for event ${event.id} in this run, deferring its update.`);
      return null;
    },
    moveThere: (event, opened, to) => moveObject({ conn, client, source, accountId, stop, calendarsByUrl }, event, opened, to, patched, snapshotOf),
    async writeThere(event, { url, known }) {
      const data = patched(event, known);
      if (!data) return undefined;
      await client.updateCalendarObject({ calendarObject: { url, etag: known.etag, data } });
      if (index && url !== event.external_object_url) outbound.recordObjectUrl(conn, event.id, url);
      return snapshotOf(event, data);
    },
  }, stop);
}

interface MoveContext { conn: Conn; client: Row; source: string; accountId: number | null; stop: RefusalStop; calendarsByUrl: Map<string, Row> | null }

/**
 * CalDAV has no move: create in the destination, then delete in the source. In this order a
 * failure leaves the event twice, which can be repaired; the other way round it would be gone.
 */
async function moveObject(
  { conn, client, source, accountId, stop, calendarsByUrl }: MoveContext, event: Row, { url, known }: DavOpened, to: string,
  patched: (event: Row, known: DavObject) => string | null, snapshotOf: (event: Row, data: string) => string | null,
): Promise<Moved<DavOpened>> {
  const name = `[${label(source)}]`;
  const { external_calendar_id: uid } = event;
  const data = patched(event, known);
  if (!data || calendarsByUrl === null) return 'wait';
  const destination = calendarsByUrl.get(to);
  if (!destination) {
    log.warn(`${name} Destination calendar ${to} is not available, keeping event ${event.id} where it is.`);
    outbound.clearOutboundMove(conn, event.id, to);
    return 'stay';
  }
  if (stop.blocks(destination.url)) return 'wait';

  // tsdav resolves the name against the URL; without the slash it would replace the last segment.
  const collectionUrl = String(destination.url).replace(/\/?$/, '/');
  const filename = filenameFromUrl(url, uid);
  const objectUrl = new URL(filename, collectionUrl).href;
  try {
    await client.createCalendarObject({ calendar: { ...destination, url: collectionUrl }, filename, iCalString: data })
      .catch(async (err: Row) => {
        // The name is taken. With this event's UID it is the copy of an earlier attempt.
        if (err?.status !== 412) throw err;
        const copy = await findObjectWithUid(client as never, collectionUrl, objectUrl, uid) as DavObject | null;
        if (!copy) throw err;
        await client.updateCalendarObject({ calendarObject: { url: objectUrl, etag: copy.etag, data } });
      });
  } catch (err) {
    if (endsRun(err) || outbound.classifyOutboundError(err) !== 'settled') throw err;
    // 404 here means that the destination is gone, not the event.
    log.warn(`${name} Destination calendar ${to} no longer accepts event ${event.id} (${(err as Error).message}), keeping it where it is.`);
    outbound.clearOutboundMove(conn, event.id, to);
    return 'stay';
  }

  let refusal: Error | null = null;
  try {
    await client.deleteCalendarObject({ calendarObject: { url, etag: known.etag } });
  } catch (err) {
    if (endsRun(err)) throw err;
    if (outbound.classifyOutboundError(err) !== 'settled') refusal = err as Error;
  }
  // The copy exists; only further requests to the source stop.
  if (refusal && isAccountWideRefusal(refusal)) stop.trip(refusal, collectionUrlOf(url));

  // Asked before the rest is queued below, which would look like the user's own deletion.
  const stillThere = !!outbound.reloadEvent(conn, event.id);
  const userDeletedIt = !stillThere && deletedByUser(conn, source, uid, event.external_object_url || url, known.calendarUrl, accountId);
  if (refusal && !userDeletedIt) {
    const status = `Event ${event.id} was copied to ${to} but could not be removed from its old calendar (${refusal.message})`;
    const queued = outbound.queueRefusedDeletion(conn, {
      source, calendarExternalId: known.calendarUrl, eventExternalId: uid, objectUrl: known.url, accountId,
      // After a 412 the copied state is no longer the current one, so no condition.
      etag: outbound.outboundErrorStatus(refusal) === 412 ? null : known.etag ?? null,
    }, refusal);
    if (queued) {
      log.warn(`${name} ${status}; the removal is tried again.`);
    } else if (stillThere) {
      log.warn(`${name} ${status}, and another account already has a pending deletion for that entry; the move stays pending.`);
      outbound.handleUpdateError(conn, refusal, event, 'move', label(source), () => outbound.clearOutboundMove(conn, event.id, to), {
        failureAction: outbound.davFailureAction as never, onWait: ((err: unknown) => stop.trip(err, collectionUrlOf(url))) as never,
      });
      return 'wait';
    }
  }
  if (!stillThere) {
    // Cleaning up locally is not deleting; only the user's deletion takes the copy with it.
    if (userDeletedIt) {
      outbound.queueDeletion(conn, { source, calendarExternalId: to, eventExternalId: uid, objectUrl: objectUrl as never, accountId: accountId as never });
      log.warn(`${name} Event ${event.id} was deleted during its move, queued the deletion of its copy in ${to}.`);
    }
    return 'wait';
  }
  applyMove(conn, event.id, source, to, destination, objectUrl, accountId);
  // The object in the destination is wanted now; a deletion left from a move the other way must not hit it.
  outbound.dropDeletionsIn(conn, { source, calendarExternalId: to, eventExternalId: uid, accountId: accountId as never });
  return { complete: true, snapshot: snapshotOf(event, data) };
}

function applyMove(conn: Conn, eventId: number, source: string, calendarUrl: string, destination: Row, objectUrl: string, accountId: number | null): void {
  const selected = conn.prepare(`
    SELECT calendar_name AS name, calendar_color AS color FROM caldav_calendar_selection
    WHERE calendar_url = ? AND (? IS NULL OR account_id = ?) LIMIT 1
  `).get(calendarUrl, accountId, accountId) as Row | undefined;
  const known = selected ?? conn.prepare('SELECT name, color FROM external_calendars WHERE source = ? AND external_id = ?')
    .get(source, calendarUrl) as Row | undefined;
  const refId = upsertExternalCalendar(conn, source, calendarUrl, known?.name || calendarDisplayName(destination.displayName, calendarUrl), known?.color ?? null);
  conn.prepare('UPDATE calendar_events SET calendar_ref_id = ?, external_object_url = ? WHERE id = ?').run(refId, objectUrl, eventId);
}

/** The route leaves a deletion for the source; a mere local cleanup leaves none. */
function deletedByUser(conn: Conn, source: string, uid: string, objectUrl: string, calendarUrl: string | undefined, accountId: number | null): boolean {
  return !!conn.prepare(`
    SELECT 1 FROM calendar_pending_deletions
    WHERE source = ? AND event_external_id = ? AND (? IS NULL OR caldav_account_id = ?)
      AND (object_url = ? OR (object_url IS NULL AND calendar_external_id = ?))
  `).get(source, uid, accountId, accountId, objectUrl, calendarUrl);
}

/** The immediate attempt after an edit: single objects instead of whole calendars. */
export async function flushAccount(conn: Conn, client: Row, source: string, {
  deletions, updates, needsCalendars, accountId = null, isSelected = null, stop = outbound.createRefusalStop() as RefusalStop,
}: Scope & Pick<DeletionScope, 'isSelected'> & { deletions: Row[]; updates: Row[]; needsCalendars: boolean }): Promise<{ deleted: number; updated: number }> {
  const objects = await fetchObjectsByUrl(client, updates.map((event) => ({
    uid: event.external_calendar_id, url: event.external_object_url, calendarUrl: event.__calendarUrl,
  })));
  let calendarsByUrl: Map<string, Row> | null = null;
  if (needsCalendars) {
    try {
      calendarsByUrl = new Map(((await client.fetchCalendars()) as Row[] ?? []).map((calendar) => [calendar.url, calendar]));
    } catch (err) {
      if (endsRun(err)) throw err;
      log.warn(`Could not list calendars for the immediate attempt: ${(err as Error).message}`);
    }
  }
  const deleted = deletions.length ? await processPendingDeletions(conn, client, source, objects, null, { accountId, isSelected, stop }) : 0;
  const updated = objects.size ? await processPendingUpdates(conn, client, source, objects, calendarsByUrl, { accountId, stop }) : 0;
  return { deleted, updated };
}
