/**
 * Module: attendee sync, who is who
 * Purpose: maps the addresses on an attendee list to household members, and decides
 *          whether Yuvomi may write that list.
 *
 * AN UNKNOWN ADDRESS IS NEVER TOUCHED. It is not stored, not logged, not added and
 * not removed. It has one effect: an event it stands on is read, never written.
 * A server or another client may tell everybody on the list about any change of it,
 * and only without strangers on the list does that stay inside the household.
 *
 * Off by default: `calendar_sync_attendees` in sync_config (server/settings/registry.ts).
 * Dependencies: services/household-members.js, services/member-email.js, utils/email-match.js
 */
import { householdMemberSql } from '../household-members.js';
import { singleAddress } from '../member-email.js';
import { emailMatchKey } from '../../utils/email-match.js';

export type Connection = ReturnType<typeof import('../../db.js').get>;
type Member = { id: number; name: string; address: string | null; keys: Set<string> };
type ListedPerson = { address?: string | null; declined?: boolean; own?: boolean };
export type AttendeeReading = { present: Map<number, string>; listed: Set<string>; writable: boolean };

export function attendeeSyncEnabled(conn: Connection): boolean {
  const row = conn.prepare("SELECT value FROM sync_config WHERE key = 'calendar_sync_attendees'").get() as
    { value: string | null } | undefined;
  return row?.value === '1';
}

/**
 * The user name of a CalDAV or iCloud account; often the address its events are
 * organized under.
 */
export function davAccountAddresses(conn: Connection, source: string, accountId: number | null = null): (string | null)[] {
  if (source === 'apple') {
    const stored = conn.prepare("SELECT value FROM sync_config WHERE key = 'apple_username'").get() as
      { value: string | null } | undefined;
    return [stored?.value ?? null, process.env.APPLE_USERNAME ?? null];
  }
  const account = conn.prepare('SELECT username FROM caldav_accounts WHERE id = ?').get(accountId) as
    { username: string | null } | undefined;
  return [account?.username ?? null];
}

/**
 * The household as the attendee lists see it, or `null` while the setting is off.
 * An address two members share names neither of them.
 *
 * @param accountAddresses  addresses of the synced account itself: they may
 *   organize an event without being a member's
 */
export function attendeeDirectory(conn: Connection, accountAddresses: (string | null | undefined)[] = []) {
  if (!attendeeSyncEnabled(conn)) return null;
  const rows = conn.prepare(`
    SELECT u.id, u.display_name AS name, c.email, ce.value AS alt
    FROM users u
    JOIN contacts c ON c.family_user_id = u.id
    LEFT JOIN contact_emails ce ON ce.contact_id = c.id
    WHERE ${householdMemberSql('u')}
    ORDER BY u.id, c.id, ce.id
  `).all() as { id: number; name: string; email: string | null; alt: string | null }[];

  const members = new Map<number, Member>();
  const byKey = new Map<string, number | null>();
  for (const row of rows) {
    let member = members.get(row.id);
    if (!member) members.set(row.id, member = { id: row.id, name: row.name, address: null, keys: new Set() });
    member.address ??= singleAddress(row.email);
    for (const raw of [row.email, row.alt]) {
      const address = singleAddress(raw);
      if (!address) continue;
      const key = emailMatchKey(address);
      member.keys.add(key);
      byKey.set(key, byKey.has(key) && byKey.get(key) !== row.id ? null : row.id);
    }
  }
  const accountKeys = new Set(accountAddresses.map(singleAddress).filter(Boolean).map(emailMatchKey));
  const userIdOf = (address: unknown) => byKey.get(emailMatchKey(address)) ?? null;
  const knows = (address: unknown) => userIdOf(address) !== null || accountKeys.has(emailMatchKey(address));

  return {
    member: (userId: number) => members.get(Number(userId)) ?? null,

    /**
     * What a list says about the household.
     *   present  - members on it who did not decline, with the address it uses
     *   listed   - every address key on it that did not decline; for comparison
     *              during this read only, never stored
     *   writable - nobody unknown is on it or organizes the event
     *
     * @param list  `own`: the provider says this entry is the synced calendar itself
     */
    read({ attendees, organizer = null }: { attendees: ListedPerson[]; organizer?: ListedPerson | null }): AttendeeReading {
      const present = new Map<number, string>();
      const listed = new Set<string>();
      let writable = !organizer || !!organizer.own || knows(organizer.address);
      for (const person of attendees) {
        if (!person.own && !knows(person.address)) writable = false;
        if (person.declined || !person.address) continue;
        listed.add(emailMatchKey(person.address));
        const userId = userIdOf(person.address);
        if (userId !== null && !present.has(userId)) present.set(userId, emailMatchKey(person.address));
      }
      return { present, listed, writable };
    },
  };
}

/**
 * The attendee list of a Google event, or `null` when Google left entries out
 * (`attendeesOmitted`) and nothing can be concluded from it.
 */
export function googleAttendeeList(item: any) {
  if (item.attendeesOmitted) return null;
  return {
    // Google takes a change of the list from the organizer only. In any other calendar
    // the event is a guest's copy, also when a member organizes it.
    organizer: item.organizer ? { own: item.organizer.self === true } : null,
    attendees: (item.attendees ?? []).map((a: any) => ({
      address: a.email ?? null, declined: a.responseStatus === 'declined', own: a.self === true,
    })),
  };
}

/**
 * A copy of an event another member's calendar holds as an attendee. Google gives
 * it the id of the original, so in the calendar of the organizer Yuvomi already has it.
 * @param currentCalendarId  the calendar the stored row lies in
 */
export function isGuestCopy(item: any, currentCalendarId: string | null | undefined): boolean {
  return !!item.organizer && item.organizer.self !== true
    && !!currentCalendarId && item.organizer.email === currentCalendarId;
}
