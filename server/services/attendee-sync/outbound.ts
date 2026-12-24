/**
 * Module: attendee sync, to the server
 * Purpose: carries a change of the assignment, made in Yuvomi, to the attendee list.
 *
 * ONLY THE CHANGE GOES OUT, never the whole assignment: somebody assigned as the
 * default person of a calendar does not become an attendee because a title was edited.
 * The exception is an event Yuvomi creates on the server; it brings its people along.
 *
 * The change waits in `event_attendee_sync.wanted` beside `outbound_dirty` and is
 * settled in calendar-outbound/queue.js with the fields of the same request.
 * Dependencies: ./directory.ts, utils/ics-patch.js
 */
import { createLogger } from '../../logger.js';
import { emailMatchKey } from '../../utils/email-match.js';
import { readICSAttendees, patchICSAttendees } from '../../utils/ics-patch.js';
import {
  attendeeDirectory, attendeeSyncEnabled, davAccountAddresses, googleAttendeeList, type Connection,
} from './directory.ts';

type AttendeePerson = { address: string; name: string };
type WantedRow = { user_id: number; wanted: number; address: string | null };
export type AttendeePlan = {
  /** what it was built from */
  rows: WantedRow[];
  add: (AttendeePerson & { keys: Set<string> })[];
  /** address keys */
  remove: Set<string>;
};

const log = createLogger('AttendeeSync');

const assignedIds = (conn: Connection, eventId: number): number[] => (conn.prepare(
  'SELECT user_id FROM event_assignments WHERE event_id = ? ORDER BY user_id'
).all(eventId) as { user_id: number }[]).map((r) => Number(r.user_id));

/**
 * Notes who was assigned or unassigned since `before`.
 * @returns whether something waits for the push now
 */
export function noteAttendeeChanges(conn: Connection, eventId: number, before: readonly number[]): boolean {
  const directory = attendeeDirectory(conn);
  if (!directory || conn.prepare('SELECT 1 FROM event_attendee_locks WHERE event_id = ?').get(eventId)) return false;
  const after = assignedIds(conn, eventId);
  const changes = [
    ...after.filter((id) => !before.includes(id)).map((id) => ({ id, wanted: 1 })),
    ...before.filter((id) => !after.includes(id)).map((id) => ({ id, wanted: 0 })),
    // Adding needs an address to write; removing matches any the list may use.
  ].filter(({ id, wanted }) => (wanted ? directory.member(id)?.address : directory.member(id)?.keys.size));
  const note = conn.prepare(`
    INSERT INTO event_attendee_sync (event_id, user_id, wanted) VALUES (?, ?, ?)
    ON CONFLICT (event_id, user_id) DO UPDATE SET wanted = excluded.wanted
  `);
  for (const { id, wanted } of changes) note.run(eventId, id, wanted);
  return changes.length > 0;
}

/**
 * What waits for the attendee list of an event, `null` when nothing does.
 */
export function attendeePlan(conn: Connection, eventId: number): AttendeePlan | null {
  const rows = conn.prepare(
    'SELECT user_id, wanted, address FROM event_attendee_sync WHERE event_id = ? AND wanted IS NOT NULL ORDER BY user_id'
  ).all(eventId) as WantedRow[];
  if (!rows.length) return null;
  const directory = attendeeDirectory(conn);
  if (!directory) return null;
  const plan: AttendeePlan = { rows, add: [], remove: new Set() };
  const assigned = assignedIds(conn, eventId);
  for (const row of rows) {
    const member = directory.member(row.user_id);
    // The assignment can have moved on while the setting was off.
    if (!member || assigned.includes(Number(row.user_id)) !== !!row.wanted) continue;
    if (row.wanted && member.address) plan.add.push({ address: member.address, name: member.name, keys: member.keys });
    if (!row.wanted) for (const key of [...member.keys, row.address]) if (key) plan.remove.add(key);
  }
  return plan;
}

/**
 * Settles a sent plan and says whether a change that came in meanwhile still waits.
 * What the server made of the list is learned by reading it (inbound.ts), not here.
 */
export function settleAttendeePlan(conn: Connection, eventId: number, plan: AttendeePlan | null = null): boolean {
  const settle = conn.prepare('UPDATE event_attendee_sync SET wanted = NULL WHERE event_id = ? AND user_id = ? AND wanted = ?');
  for (const row of plan?.rows ?? []) settle.run(eventId, row.user_id, row.wanted);
  return attendeeSyncEnabled(conn)
    && !!conn.prepare('SELECT 1 FROM event_attendee_sync WHERE event_id = ? AND wanted IS NOT NULL').get(eventId);
}

/** Gives up what waits, together with `clearOutbound()`. */
export function dropAttendeePlan(conn: Connection, eventId: number): void {
  conn.prepare('UPDATE event_attendee_sync SET wanted = NULL WHERE event_id = ? AND wanted IS NOT NULL').run(eventId);
}

const leftAlone = (eventId: number): null => {
  log.info(`Event ${eventId} has attendees or an organizer outside the household, its attendee list stays as it is.`);
  return null;
};

const missingFrom = (plan: AttendeePlan, addresses: (string | null | undefined)[]) => {
  const listed = new Set(addresses.map(emailMatchKey));
  return plan.add.filter((person) => ![...person.keys].some((key) => listed.has(key)));
};

/**
 * The attendee list Google should hold after `plan`, built from the list it holds
 * now, since a patch replaces it as a whole. `null`: do not send the field.
 * The `etag` goes along, so that a list changed in between is not overwritten.
 *
 * @param item  the event as Google answers it
 */
export function googleAttendeesAfter(
  conn: Connection,
  eventId: number,
  plan: AttendeePlan,
  item: any,
): { attendees: object[]; etag: string | null } | null {
  const list = googleAttendeeList(item);
  const directory = attendeeDirectory(conn);
  if (!list || !directory) return null;
  if (!directory.read(list).writable) return leftAlone(eventId);
  const current = item.attendees ?? [];
  const kept = current.filter((a: any) => !plan.remove.has(emailMatchKey(a.email)));
  const added = missingFrom(plan, current.map((a: any) => a.email));
  if (kept.length === current.length && !added.length) return null;
  return { attendees: [...kept, ...added.map(({ address }) => ({ email: address }))], etag: item.etag ?? null };
}

/**
 * The calendar object after `plan`. Every other line of it stays as it is.
 */
export function icsWithAttendees(
  conn: Connection,
  event: { id: number; external_source: string; external_calendar_id: string; caldav_account_id?: number | null },
  plan: AttendeePlan | null,
  ics: string,
): string {
  if (!plan) return ics;
  const list = readICSAttendees(ics, event.external_calendar_id);
  const directory = attendeeDirectory(conn, davAccountAddresses(conn, event.external_source, event.caldav_account_id));
  if (!list || !directory) return ics;
  if (!directory.read(list).writable) return leftAlone(event.id) ?? ics;
  return patchICSAttendees(ics, event.external_calendar_id, {
    add: missingFrom(plan, list.attendees.map((a) => a.address)),
    removes: (address) => plan.remove.has(emailMatchKey(address)),
  });
}

/**
 * The people a new event brings along on its first upload. `null` while the setting
 * is off, so that the booking afterwards knows the list was not sent.
 */
export function attendeesForUpload(conn: Connection, eventId: number): { ids: number[]; people: AttendeePerson[] } | null {
  const directory = attendeeDirectory(conn);
  if (!directory) return null;
  const ids = assignedIds(conn, eventId);
  const people = ids.flatMap((id) => {
    const member = directory.member(id);
    return member?.address ? [{ address: member.address, name: member.name }] : [];
  });
  return { ids, people };
}
