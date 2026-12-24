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
 * Dependencies: ./directory.js, utils/ics-patch.js
 */
import { createLogger } from '../../logger.js';
import { emailMatchKey } from '../../utils/email-match.js';
import { readICSAttendees, patchICSAttendees } from '../../utils/ics-patch.js';
import { attendeeDirectory, attendeeSyncEnabled, googleAttendeeList } from './directory.js';

/** @typedef {import('./directory.js').Connection} Connection */
/** @typedef {{ address: string, name: string }} AttendeePerson */
/**
 * @typedef {object} AttendeePlan
 * @property {{ user_id: number, wanted: number }[]} rows  what it was built from
 * @property {(AttendeePerson & { keys: Set<string> })[]} add
 * @property {Set<string>} remove  address keys
 */

const log = createLogger('AttendeeSync');

/** @returns {number[]} */
const assignedIds = (/** @type {Connection} */ conn, /** @type {number} */ eventId) => conn.prepare(
  'SELECT user_id FROM event_assignments WHERE event_id = ? ORDER BY user_id'
).all(eventId).map((/** @type {any} */ r) => Number(r.user_id));

/**
 * Notes who was assigned or unassigned since `before`.
 * @param {Connection} conn
 * @param {number} eventId
 * @param {readonly number[]} before
 * @returns {boolean} whether something waits for the push now
 */
export function noteAttendeeChanges(conn, eventId, before) {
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
 * @param {Connection} conn
 * @param {number} eventId
 * @returns {AttendeePlan|null}
 */
export function attendeePlan(conn, eventId) {
  const rows = conn.prepare(
    'SELECT user_id, wanted, address FROM event_attendee_sync WHERE event_id = ? AND wanted IS NOT NULL ORDER BY user_id'
  ).all(eventId);
  if (!rows.length) return null;
  const directory = attendeeDirectory(conn);
  if (!directory) return null;
  /** @type {AttendeePlan} */
  const plan = { rows, add: [], remove: new Set() };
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
 * What the server made of the list is learned by reading it (inbound.js), not here.
 * @param {Connection} conn
 * @param {number} eventId
 * @param {AttendeePlan|null} [plan]
 * @returns {boolean}
 */
export function settleAttendeePlan(conn, eventId, plan = null) {
  const settle = conn.prepare('UPDATE event_attendee_sync SET wanted = NULL WHERE event_id = ? AND user_id = ? AND wanted = ?');
  for (const row of plan?.rows ?? []) settle.run(eventId, row.user_id, row.wanted);
  return attendeeSyncEnabled(conn)
    && !!conn.prepare('SELECT 1 FROM event_attendee_sync WHERE event_id = ? AND wanted IS NOT NULL').get(eventId);
}

/** Gives up what waits, together with `clearOutbound()`. @param {Connection} conn @param {number} eventId */
export function dropAttendeePlan(conn, eventId) {
  conn.prepare('UPDATE event_attendee_sync SET wanted = NULL WHERE event_id = ? AND wanted IS NOT NULL').run(eventId);
}

const leftAlone = (/** @type {number} */ eventId) => {
  log.info(`Event ${eventId} has attendees or an organizer outside the household, its attendee list stays as it is.`);
  return null;
};

/** @param {AttendeePlan} plan @param {(string|null|undefined)[]} addresses */
const missingFrom = (plan, addresses) => {
  const listed = new Set(addresses.map(emailMatchKey));
  return plan.add.filter((person) => ![...person.keys].some((key) => listed.has(key)));
};

/**
 * The attendee list Google should hold after `plan`, built from the list it holds
 * now, since a patch replaces it as a whole. `null`: do not send the field.
 * The `etag` goes along, so that a list changed in between is not overwritten.
 *
 * @param {Connection} conn
 * @param {number} eventId
 * @param {AttendeePlan} plan
 * @param {any} item  the event as Google answers it
 * @returns {{ attendees: object[], etag: string|null }|null}
 */
export function googleAttendeesAfter(conn, eventId, plan, item) {
  const list = googleAttendeeList(item);
  const directory = attendeeDirectory(conn);
  if (!list || !directory) return null;
  if (!directory.read(list).writable) return leftAlone(eventId);
  const current = item.attendees ?? [];
  const kept = current.filter((/** @type {any} */ a) => !plan.remove.has(emailMatchKey(a.email)));
  const added = missingFrom(plan, current.map((/** @type {any} */ a) => a.email));
  if (kept.length === current.length && !added.length) return null;
  return { attendees: [...kept, ...added.map(({ address }) => ({ email: address }))], etag: item.etag ?? null };
}

/**
 * The calendar object after `plan`. Every other line of it stays as it is.
 * @param {Connection} conn
 * @param {{ id: number, external_source: string, external_calendar_id: string, caldav_account_id?: number|null }} event
 * @param {AttendeePlan|null} plan
 * @param {string} ics
 * @returns {string}
 */
export function icsWithAttendees(conn, event, plan, ics) {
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
 * The user name of a CalDAV or iCloud account; often the address its events are
 * organized under.
 * @param {Connection} conn
 * @param {string} source
 * @param {number|null} [accountId]
 * @returns {(string|null)[]}
 */
export function davAccountAddresses(conn, source, accountId = null) {
  if (source === 'apple') {
    return [
      conn.prepare("SELECT value FROM sync_config WHERE key = 'apple_username'").get()?.value ?? null,
      process.env.APPLE_USERNAME ?? null,
    ];
  }
  return [conn.prepare('SELECT username FROM caldav_accounts WHERE id = ?').get(accountId)?.username ?? null];
}

/**
 * The people a new event brings along on its first upload. `null` while the setting
 * is off, so that the booking afterwards knows the list was not sent.
 * @param {Connection} conn
 * @param {number} eventId
 * @returns {{ ids: number[], people: AttendeePerson[] }|null}
 */
export function attendeesForUpload(conn, eventId) {
  const directory = attendeeDirectory(conn);
  if (!directory) return null;
  const ids = assignedIds(conn, eventId);
  const people = ids.flatMap((id) => {
    const member = directory.member(id);
    return member?.address ? [{ address: member.address, name: member.name }] : [];
  });
  return { ids, people };
}
