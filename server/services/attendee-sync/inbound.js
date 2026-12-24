/**
 * Module: attendee sync, from the server
 * Purpose: carries changes of an attendee list over to the assignments of the event.
 *
 * ONLY WHAT CHANGED ON THE LIST since the last read is applied (`event_attendee_sync.
 * on_server`). An assignment made or removed by hand in Yuvomi stays, however often an
 * unchanged list is read again. It also means that a server which drops an attendee
 * Yuvomi wrote takes no assignment away: the entry was never read back.
 * Dependencies: services/event-assignments.ts, services/sync-assignment.js
 */
import { setEventAssignments } from '../event-assignments.ts';
import {
  assignNewOverride, reassignDefaultOnCalendarMove, settlePastInheritedReminders,
} from '../sync-assignment.js';
import { remindAtCompareKey } from '../../utils/reminder-schedule.js';
import { attendeeDirectory } from './directory.js';

/** @typedef {import('./directory.js').Connection} Connection */
/** @typedef {import('./directory.js').AttendeeReading} AttendeeReading */

/**
 * One reader per run and account, `null` while the setting is off.
 * @param {Connection} conn
 * @param {(string|null|undefined)[]} [accountAddresses]
 */
export function attendeeInbound(conn, accountAddresses = []) {
  const directory = attendeeDirectory(conn, accountAddresses);
  if (!directory) return null;

  const known = conn.prepare('SELECT user_id, address FROM event_attendee_sync WHERE event_id = ? AND on_server = 1');
  const remember = conn.prepare(`
    INSERT INTO event_attendee_sync (event_id, user_id, address, on_server) VALUES (?, ?, ?, 1)
    ON CONFLICT (event_id, user_id) DO UPDATE SET address = excluded.address, on_server = 1
  `);
  const forget = conn.prepare('DELETE FROM event_attendee_sync WHERE event_id = ? AND user_id = ?');
  const dropUnread = conn.prepare('DELETE FROM event_attendee_sync WHERE event_id = ? AND on_server = 0');
  const dropWanted = conn.prepare('UPDATE event_attendee_sync SET wanted = NULL WHERE event_id = ? AND wanted IS NOT NULL');
  const inherit = conn.prepare(`
    INSERT OR IGNORE INTO event_attendee_sync (event_id, user_id, address, on_server)
    SELECT ?, user_id, address, 1 FROM event_attendee_sync WHERE event_id = ? AND on_server = 1
  `);
  const lock = conn.prepare('INSERT OR IGNORE INTO event_attendee_locks (event_id) VALUES (?)');
  const unlock = conn.prepare('DELETE FROM event_attendee_locks WHERE event_id = ?');
  const assigned = conn.prepare('SELECT user_id FROM event_assignments WHERE event_id = ? ORDER BY rowid');
  const primary = conn.prepare('SELECT assigned_to FROM calendar_events WHERE id = ?');
  const setPrimary = conn.prepare('UPDATE calendar_events SET assigned_to = ? WHERE id = ?');

  /** @param {number} eventId @param {number[]} added @param {number[]} gone */
  function reassign(eventId, added, gone) {
    const first = primary.get(eventId)?.assigned_to ?? null;
    const before = [...new Set([first, ...assigned.all(eventId).map((/** @type {any} */ r) => r.user_id)])]
      .filter((id) => id !== null);
    const after = [...before.filter((id) => !gone.includes(id)), ...added.filter((id) => !before.includes(id))];
    if (after.length === before.length && after.every((id, i) => id === before[i])) return false;
    setPrimary.run(after[0] ?? null, eventId);
    // As with a default assignee: an attachment opens to the new person where it
    // already follows the assignment, and reminders of the past stay quiet.
    setEventAssignments(conn, eventId, after, { grantAssigneesOnly: true });
    settlePastInheritedReminders(conn, eventId, added, remindAtCompareKey(new Date()));
    return true;
  }

  return {
    read: directory.read,

    /**
     * The event has just been read and nothing local waits on it.
     * @param {number} eventId
     * @param {AttendeeReading} reading
     * @param {{ seriesId?: number|null }} [options]  the series a new changed occurrence
     *   belongs to, whose assignment it has just inherited
     * @returns {boolean} whether the assignment changed
     */
    apply(eventId, reading, { seriesId = null } = {}) {
      if (seriesId !== null) inherit.run(eventId, seriesId);
      dropUnread.run(eventId);
      dropWanted.run(eventId);
      if (reading.writable) unlock.run(eventId);
      else lock.run(eventId);

      const before = new Map(known.all(eventId).map((/** @type {any} */ r) => [r.user_id, r.address]));
      const added = [];
      for (const [userId, address] of reading.present) {
        if (!before.has(userId)) added.push(userId);
        if (before.get(userId) !== address) remember.run(eventId, userId, address);
      }
      const gone = [];
      for (const [userId, address] of before) {
        // Somebody whose address changed in Contacts still stands on the list under the
        // old one, and a former member keeps what they were part of.
        if (reading.present.has(userId) || reading.listed.has(address) || !directory.member(userId)) continue;
        gone.push(userId);
        forget.run(eventId, userId);
      }
      return added.length || gone.length ? reassign(eventId, added, gone) : false;
    },
  };
}

/** @typedef {ReturnType<typeof attendeeInbound>} AttendeeReader  `null` while the setting is off */

/**
 * The assignment of a stored event that was read again. Members named on its list
 * keep the default people of its calendar away, also when it moved to another one.
 *
 * @param {Connection} conn
 * @param {AttendeeReader} reader
 * @param {AttendeeReading|null} reading  what this event's list says, `null` without one
 * @param {number} eventId
 * @param {Parameters<typeof reassignDefaultOnCalendarMove>[2]} move
 * @returns {boolean} whether the attendee list changed the assignment
 */
export function assignReadEventWithAttendees(conn, reader, reading, eventId, move) {
  if (!reading?.present.size) reassignDefaultOnCalendarMove(conn, eventId, move);
  return reading ? !!reader?.apply(eventId, reading) : false;
}

/**
 * The assignment of an event read for the first time: the members on its list take
 * the place of the default people. A changed occurrence first inherits its series.
 *
 * @param {Connection} conn
 * @param {AttendeeReader} reader
 * @param {AttendeeReading|null} reading
 * @param {number} eventId
 * @param {{ seriesId: number|null, defaultUserIds: number[] }} assignment
 */
export function assignNewEventWithAttendees(conn, reader, reading, eventId, { seriesId, defaultUserIds }) {
  assignNewOverride(conn, eventId, seriesId, reading?.present.size ? [] : defaultUserIds);
  if (reading) reader?.apply(eventId, reading, { seriesId });
}
