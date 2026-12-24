/** ICS text -> events in the shared form, for everything that speaks iCalendar. */
import { normalizeRecurrenceOverrides, parseICS, providerStatusOf } from '../../../server/services/ics-parser.js';
import type { RemoteEvent, Row } from '../types.ts';

export function eventsFromIcs(text: string, url: string | null = null): RemoteEvent[] {
  return normalizeRecurrenceOverrides(parseICS(text)).map((ev: Row): RemoteEvent => ({
    id: ev.uid, url, title: ev.summary, description: ev.description, location: ev.location, color: ev.color ?? null,
    start: ev.dtstart, end: ev.dtend, allDay: !!ev.allDay, zone: ev.tzid ?? null, rule: ev.rrule ?? null,
    status: providerStatusOf(ev), seriesId: ev.seriesUid ?? null,
    exceptions: ev.rrule && Array.isArray(ev.exdates) ? ev : null,
  }));
}
