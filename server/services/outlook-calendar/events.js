// --------------------------------------------------------
// Outlook: welche Termine ein Konto bekommt und wie sie in Graph aussehen.
// Überblick: server/services/outlook-calendar.js.
// --------------------------------------------------------

import crypto from 'node:crypto';
import { parseRRule } from '../recurrence.js';
import { outboundEvent } from '../outbound-dtstart.js';
import { visibleWhere } from '../../authorize/index.ts';

/** @typedef {ReturnType<typeof import('../../db.js').get>} Connection */

class OutlookAutoSyncOverrideError extends Error {
  /** @param {number} linkedOverrideCount */
  constructor(linkedOverrideCount) {
    super('Outlook kann Serien mit verknüpften Einzelausnahmen nicht synchronisieren. Deaktiviere ihren Zielkalender, damit sie lokal bearbeitbar bleiben. Du musst keine Einzelausnahmen löschen.');
    this.name = 'OutlookAutoSyncOverrideError';
    this.code = 'outlook_auto_sync_overrides';
    this.status = 409;
    this.linkedOverrideCount = linkedOverrideCount;
  }
}

// JS-Wochentagsnummern (parseRRule/DAY_MAP: 0=SU..6=SA) → Graph-daysOfWeek.
const GRAPH_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Yuvomi-RRULE-Subset → Graph-recurrence ({pattern, range}).
 * MONTHLY mit BYDAY degradiert bewusst zum absoluten Monatstag (PoC-Grenze).
 * @param {string} rrule - RRULE-Body (mit oder ohne "RRULE:"-Prefix)
 * @param {string} startDate - 'YYYY-MM-DD' (DTSTART-Datum)
 * @param {string} tz - Haushaltszone für `recurrenceTimeZone`
 * @returns {{pattern: object, range: object}|null}
 */
export function rruleToGraphRecurrence(rrule, startDate, tz) {
  const parsed = parseRRule(rrule);
  if (!parsed || !startDate) return null;

  const start = new Date(startDate + 'T00:00:00Z');
  if (isNaN(start.getTime())) return null;

  let pattern;
  if (parsed.freq === 'DAILY') {
    pattern = { type: 'daily', interval: parsed.interval };
  } else if (parsed.freq === 'WEEKLY') {
    const days = parsed.byday.length
      ? parsed.byday.map((/** @type {number} */ d) => GRAPH_DAYS[d])
      : [GRAPH_DAYS[start.getUTCDay()]];
    pattern = { type: 'weekly', interval: parsed.interval, daysOfWeek: days, firstDayOfWeek: 'monday' };
  } else if (parsed.freq === 'MONTHLY') {
    // "AM LETZTEN TAG DES MONATS" (#960) HAT IN GRAPH KEINE ENTSPRECHUNG, und
    // der naheliegende Ersatz ist keiner: `relativeMonthly` mit `index: 'last'`
    // ueber alle sieben Wochentage liest sich wie "der letzte Tag", trifft ihn
    // aber nicht - Graph nimmt bei mehreren `daysOfWeek` den ersten passenden
    // Tag des Musters, nicht den spaetesten. Und zurueck ueber ICS kaeme ein
    // BYSETPOS-Muster, das diese Engine gar nicht liest.
    //
    // Also lieber GAR KEINE Wiederholung als eine andere: ein Einzeltermin ist
    // sichtbar unvollstaendig, eine Serie am falschen Tag nicht.
    if (parsed.bymonthday === -1) return null;
    pattern = { type: 'absoluteMonthly', interval: parsed.interval, dayOfMonth: start.getUTCDate() };
  } else if (parsed.freq === 'YEARLY') {
    pattern = {
      type: 'absoluteYearly',
      interval: parsed.interval,
      dayOfMonth: start.getUTCDate(),
      month: start.getUTCMonth() + 1,
    };
  } else {
    return null;
  }

  /** @type {Record<string, any>} */
  let range;
  if (parsed.until) {
    range = { type: 'endDate', startDate, endDate: parsed.until.toISOString().slice(0, 10) };
  } else if (parsed.count) {
    range = { type: 'numbered', startDate, numberOfOccurrences: parsed.count };
  } else {
    range = { type: 'noEnd', startDate };
  }
  range.recurrenceTimeZone = tz;

  return { pattern, range };
}

// Yuvomi speichert inklusive Ganztags-Enden; Graph verlangt exklusiv
// (Mitternacht-zu-Mitternacht) - +1 Tag (Muster google-calendar/fields.js).
/** @param {string | null | undefined} dateStr */
export function allDayEndToExclusive(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * DB-Datetime → Graph {dateTime, timeZone}. Lokal angelegte Events sind naive
 * "YYYY-MM-DDTHH:MM" (api/formats.ts) → Sekunden ergänzen, TZ Europe/Berlin.
 * Importierte Events können Z/Offset tragen → nach UTC normalisieren.
 * @param {string} dt - Datetime aus calendar_events
 * @param {string} tz - Haushaltszone für naive Datetimes
 */
export function toGraphDateTime(dt, tz) {
  if (!dt) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dt)) {
    return { dateTime: `${dt}:00`, timeZone: tz };
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(dt)) {
    return { dateTime: dt, timeZone: tz };
  }
  const parsed = new Date(dt);
  if (isNaN(parsed.getTime())) return { dateTime: dt, timeZone: tz };
  return { dateTime: parsed.toISOString().slice(0, 19), timeZone: 'UTC' };
}

// Die Zone, in der Yuvomi seine zonenlosen Wanduhrzeiten meint. Bis v2.27.0 stand
// hier fest 'Europe/Berlin' - als "Parität mit dem Google-Outbound" begründet,
// obwohl der schon damals die Zone des Zielkalenders nahm und nur als RÜCKFALL
// auf `TZ` ging. Ein Haushalt in Toronto schickte seine Termine damit sechs
// Stunden verschoben zu Outlook, und installation.md musste die Abweichung als
// Einschränkung dokumentieren. Jetzt ist es dieselbe Haushaltszone wie überall
// sonst (#829).
/**
 * Lokales calendar_events-Row → Microsoft-Graph-Event-Payload.
 * Zugewiesene Personen erscheinen als Titel-Suffix "Titel (A, B)" — gleiche
 * Konvention wie der ICS-Export-Feed (#482). Da die Namen Teil des Payloads
 * sind, löst eine Zuweisungs-Änderung über den Content-Hash ein PATCH aus.
 * Kein Teilnehmer-/Reminder-/Farb-Mapping (PoC-Umfang).
 * @param {Record<string, any>} rawEvent - Zeile aus calendar_events
 * @param {string[]} assigneeNames - Anzeigenamen der zugewiesenen Personen
 * @param {string} tz - Haushaltszone
 */
export function localEventToGraph(rawEvent, assigneeNames, tz) {
  // Wie bei Google (#986): erst begradigen, dann ableiten - der Anker fuer
  // rruleToGraphRecurrence haengt am selben Startdatum.
  // Keine Zeile mit Outlook-Ziel traegt heute eine `tzid`; wer kuenftig eine schreibt, aendert hier den Zweig in outboundDateRange (#1993).
  const event = outboundEvent(rawEvent, { householdZone: tz });
  const allDay = !!event.all_day;
  const subject = assigneeNames.length
    ? `${event.title} (${assigneeNames.join(', ')})`
    : event.title;
  /** @type {Record<string, any>} */
  const payload = {
    subject,
    body: { contentType: 'text', content: event.description || '' },
  };
  if (event.location) payload.location = { displayName: event.location };

  if (allDay) {
    const startDate = event.start_datetime.slice(0, 10);
    const endDate   = (event.end_datetime || event.start_datetime).slice(0, 10);
    payload.isAllDay = true;
    payload.start = { dateTime: `${startDate}T00:00:00`, timeZone: tz };
    payload.end   = { dateTime: `${allDayEndToExclusive(endDate)}T00:00:00`, timeZone: tz };
  } else {
    payload.start = toGraphDateTime(event.start_datetime, tz);
    payload.end   = toGraphDateTime(event.end_datetime || event.start_datetime, tz);
  }

  if (event.recurrence_rule) {
    const recurrence = rruleToGraphRecurrence(event.recurrence_rule, event.start_datetime.slice(0, 10), tz);
    // EIN AUSGELASSENES FELD LOESCHT NICHTS. Der Sync aktualisiert bestehende
    // Verknuepfungen per PATCH, und was dort fehlt, bleibt drueben unveraendert:
    // eine Serie, die hier auf eine nicht abbildbare Regel umgestellt wurde,
    // liefe in Outlook mit ihrer ALTEN Wiederholung weiter, waehrend der
    // Inhalts-Hash so gespeichert wird, als sei alles zusammengelaufen. `null`
    // sagt Graph ausdruecklich "keine Wiederholung" und macht daraus einen
    // Einzeltermin - sichtbar unvollstaendig statt unsichtbar falsch.
    payload.recurrence = recurrence ?? null;
  }

  return payload;
}

// Der Payload wird deterministisch aufgebaut — der Hash erkennt inhaltliche
// Änderungen und macht unveränderte Events zu No-Ops (0 Graph-Requests).
/**
 * @param {Record<string, any>} payload
 * @param {string} calendarId
 */
export function contentHash(payload, calendarId) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(payload) + '|' + calendarId)
    .digest('hex');
}

// Zugewiesene Personen alphabetisch als JSON-Array je Event (Muster
// ics-export.js #482) — wird zum Titel-Suffix "Titel (A, B)".
const ASSIGNEE_NAMES_SQL = `(
  SELECT json_group_array(name) FROM (
    SELECT u.display_name AS name
    FROM event_assignments ea JOIN users u ON u.id = ea.user_id
    WHERE ea.event_id = e.id
    ORDER BY u.display_name
  )
) AS assignee_names_json`;

/**
 * Kandidaten eines Kontos: eventId → { event, calendarId }.
 * a) Auto-Sync (falls Zielkalender + Owner gesetzt): alle lokalen, für den
 *    Owner sichtbaren Events → Auto-Kalender. Extern synchronisierte Events
 *    (google/caldav/ics/apple) sind bewusst ausgeschlossen — die hängen
 *    typischerweise schon nativ in Outlook und würden Duplikate erzeugen.
 * b) Explizites Ziel-pro-Termin — gewinnt bei Kollision mit a).
 * @param {Connection} conn
 * @param {Record<string, any>} account
 * @param {number | null} [eventId] nur dieser Termin
 * @returns {Map<any, any>} eventId → { event, calendarId }
 */
export function collectCandidates(conn, account, eventId = null) {
  const candidates = new Map();
  // Mit eventId nur dieser eine Termin: die Probe direkt vor seinem Schreiben (#2943).
  const onlyOne = eventId == null ? '' : 'AND e.id = ?';
  const onlyOneArgs = eventId == null ? [] : [eventId];

  if (account.auto_sync_calendar_id && account.owner_user_id) {
    const rows = conn.prepare(`
      SELECT e.*, ${ASSIGNEE_NAMES_SQL}
      FROM calendar_events e
      WHERE e.external_source = 'local'
        AND e.recurrence_parent_id IS NULL
        AND ${visibleWhere('events', 'e', '?')}
        ${onlyOne}
    `).all(account.owner_user_id, account.owner_user_id, ...onlyOneArgs);
    for (const event of rows) {
      candidates.set(event.id, { event, calendarId: account.auto_sync_calendar_id });
    }
  }

  const explicit = conn.prepare(`
    SELECT e.*, ${ASSIGNEE_NAMES_SQL}
    FROM calendar_events e
    WHERE e.external_source = 'local'
      AND e.recurrence_parent_id IS NULL
      AND e.target_outlook_account_id = ?
      ${onlyOne}
  `).all(account.id, ...onlyOneArgs);
  for (const event of explicit) {
    candidates.set(event.id, { event, calendarId: event.target_outlook_calendar_id });
  }

  return candidates;
}

/**
 * @param {Connection} conn
 * @param {Record<string, any>} account
 */
export function assertSyncTargetsSafe(conn, account, candidates = collectCandidates(conn, account)) {
  // Dieselbe Kandidatenmenge wie beim Push: ein explizites Ziel dieses Kontos
  // gewinnt vor Auto-Sync, und nur aktivierte, beschreibbare Ziele werden gepusht.
  const writableCalendars = new Set(conn.prepare(`
    SELECT calendar_id FROM outlook_calendar_selection
    WHERE account_id = ? AND enabled = 1 AND can_edit = 1
  `).all(account.id).map((/** @type {any} */ row) => row.calendar_id));
  const overrideParents = new Set(conn.prepare(`
    SELECT DISTINCT recurrence_parent_id FROM calendar_events
    WHERE recurrence_parent_id IS NOT NULL
  `).all().map((/** @type {any} */ row) => row.recurrence_parent_id));
  let linkedOverrideCount = 0;
  for (const { event, calendarId } of candidates.values()) {
    if (writableCalendars.has(calendarId) && overrideParents.has(event.id)) linkedOverrideCount++;
  }
  if (linkedOverrideCount > 0) throw new OutlookAutoSyncOverrideError(linkedOverrideCount);
}
