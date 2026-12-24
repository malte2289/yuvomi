/**
 * Module: the attendee lines of an iCalendar component
 * Purpose: read and build ATTENDEE/ORGANIZER (RFC 5545 §3.8.4.1, §3.8.4.3). One
 *          reading for the parser (services/ics-parser.js) and the patcher
 *          (utils/ics-patch.js), so both see the same people on an event.
 * Dependencies: none
 */

/**
 * Splits an unfolded line at `separator` outside of quoted parameter values.
 */
function splitUnquoted(text: string, separator: string, limit = Infinity): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (ch === separator && !quoted && parts.length + 1 < limit) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * The address of a calendar user: the `mailto:` value, else the EMAIL parameter
 * (iCloud names a principal path as the value and the address beside it).
 * `null` when the line names no address.
 */
function readCalendarUser(line: string) {
  const [head, value = ''] = splitUnquoted(line, ':', 2);
  const [name, ...rawParams] = splitUnquoted(head, ';');
  const params = new Map<string, string>();
  for (const raw of rawParams) {
    const eq = raw.indexOf('=');
    if (eq > 0) params.set(raw.slice(0, eq).trim().toUpperCase(), raw.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1'));
  }
  const target = value.trim();
  const address = /^mailto:/i.test(target) ? target.slice(7).trim() : (params.get('EMAIL') || '').replace(/^mailto:/i, '');
  return {
    name: name.trim().toUpperCase(),
    address: address || null,
    declined: (params.get('PARTSTAT') || '').toUpperCase() === 'DECLINED',
  };
}

/** The address on an ATTENDEE line, `undefined` when the line is no ATTENDEE. */
export function attendeeAddressOfLine(line: string): string | null | undefined {
  if (!/^ATTENDEE[;:]/i.test(line)) return undefined;
  return readCalendarUser(line).address;
}

/**
 * The people on one component. Lines of nested components do not count: an email
 * alarm (VALARM) carries ATTENDEE lines of its own, which are its recipients.
 *
 * @param lines  unfolded lines between BEGIN and END of the component
 */
export function readCalendarUsers(lines: string[]): {
  organizer: { address: string | null } | null;
  attendees: { address: string | null; declined: boolean }[];
} {
  let depth = 0;
  let organizer: { address: string | null } | null = null;
  const attendees: { address: string | null; declined: boolean }[] = [];
  for (const line of lines) {
    if (/^BEGIN:/i.test(line)) { depth += 1; continue; }
    if (/^END:/i.test(line)) { depth -= 1; continue; }
    if (depth > 0 || !/^(?:ATTENDEE|ORGANIZER)[;:]/i.test(line)) continue;
    const { name, address, declined } = readCalendarUser(line);
    if (name === 'ORGANIZER') organizer ??= { address };
    else attendees.push({ address, declined });
  }
  return { organizer, attendees };
}

/**
 * An ATTENDEE line for a household member. SCHEDULE-AGENT=NONE (RFC 6638 §7.1)
 * tells the server to send no invitation for it.
 */
export function attendeeLine({ address, name }: { address: string; name?: string | null }): string {
  // A quoted parameter value knows no escape: quotes and control characters go.
  const cn = String(name ?? '').replace(/["\p{Cc}]/gu, ' ').trim();
  return `ATTENDEE;${cn ? `CN="${cn}";` : ''}CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;SCHEDULE-AGENT=NONE:mailto:${address}`;
}
