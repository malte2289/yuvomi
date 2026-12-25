// --------------------------------------------------------
// Uploads: rein lokale Termine als ICS bauen und zum Anbieter hochladen, wartende
// Uploads und Löschungen zählen und melden.
// Überblick und Schichtung: server/services/caldav-sync.js.
// --------------------------------------------------------

import { createLogger } from '../../logger.js';
import * as outbound from '../calendar-outbound/index.js';
import { escapeICSText } from '../../utils/ics-format.js';
import { eventDateTimeFields, rruleForDtstart } from '../../utils/ics-datetime.js';
import { vtimezoneFor } from '../../utils/vtimezone.js';
import { writableColumn } from '../../utils/caldav-client.js';
import { rruleLine } from '../recurrence.js';
import { nearestIcalColorName } from '../../utils/ical-color.js';
import { outboundEvent, outboundRecurrenceRule } from '../outbound-dtstart.js';

/** @typedef {ReturnType<typeof import('../../db.js').get>} Connection */

const log = createLogger('CalDAV');

/** @param {Connection} conn */
export function buildCalDAVICS(conn, event, householdZone = null) {
  const uid  = outbound.eventUidFor(conn, event.id);
  const now  = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  // Die Zeiten und ihre Zone bestimmt eventDateTimeFields; bis #938 stand hier
  // ein blankes `DTSTART:20260830T100000`, das keinen Zeitpunkt bezeichnet,
  // sondern eine Uhrzeit ohne Uhr.
  // Start/Ende mit der eigenen Wiederholungsregel in Einklang (#986); ein
  // importiertes DTSTART bleibt unberuehrt (#756).
  const when = eventDateTimeFields(outboundEvent(event, { householdZone }), householdZone);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//CalDAV Sync//EN',
  ];
  // RFC 5545: ein TZID-Parameter braucht sein VTIMEZONE im selben VCALENDAR,
  // und zwar bevor es benutzt wird.
  if (when.tzid) lines.push(...vtimezoneFor(when.tzid, Number(String(event.start_datetime).slice(0, 4))));
  lines.push(
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${now}`,
    `SUMMARY:${escapeICSText(event.title)}`,
    `DTSTART${when.dtstart.params}:${when.dtstart.value}`,
    `DTEND${when.dtend.params}:${when.dtend.value}`,
  );

  if (event.description)     lines.push(`DESCRIPTION:${escapeICSText(event.description)}`);
  if (event.location)        lines.push(`LOCATION:${escapeICSText(event.location)}`);
  // Eigenfarbe als CSS3-Name (RFC 7986, #897). Ein Termin ohne eigene Farbe
  // bekommt keine Zeile und erbt beim Anbieter die des Kalenders.
  const colorName = nearestIcalColorName(event.color);
  if (colorName) lines.push(`COLOR:${colorName}`);

  // Ein reines Datum als UNTIL wird neben einem getimten DTSTART zum Ende des
  // Ortstags in UTC (#1974, utils/rrule-until.js); ein UNTIL aus dem alten
  // Formular an einer eigenen Serie ohne Zone zuvor zum Datum (#1992).
  if (event.recurrence_rule) {
    lines.push(rruleLine(rruleForDtstart(outboundRecurrenceRule(event), when)));
  }

  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n');
}

/**
 * Ist dieser Kalender für das Konto JETZT eingeschaltet (#1884)? Gelesen bei
 * jedem Aufruf: gefragt wird unmittelbar vor einem DELETE, und zwischen zwei
 * Aufträgen liegt ein await, in dem die Auswahl sich ändern kann. Ohne
 * Rücksicht auf den Schlussstrich, wie überall, wo zwei Kalender-URLs
 * verglichen werden.
 * @param {Connection} conn
 */
export function selectionOf(conn, accountId) {
  const enabled = conn.prepare(
    'SELECT calendar_url FROM caldav_calendar_selection WHERE account_id = ? AND enabled = 1'
  );
  return (calendarUrl) => enabled.all(accountId).some((row) => outbound.sameCalendarUrl(row.calendar_url, calendarUrl));
}

// Konto → Zahl der wartenden Aufträge, die zuletzt gemeldet wurde. Der Zustand
// kann Monate dauern; im Standard-Log steht er einmal, wenn er sich ändert,
// nicht bei jedem Lauf.
const reportedWaiting = new Map();

/**
 * Meldet, wie viele Löschaufträge dieses Kontos auf einen abgewählten Kalender
 * warten (#1884). Vorher blieben sie ohne jede Zeile liegen.
 * @param {Connection} conn
 */
export function reportWaitingDeletions(conn, account) {
  const waiting = outbound.deletionsWaitingForSelection(conn, 'caldav', {
    accountId: account.id, isSelected: selectionOf(conn, account.id),
  });
  const before = reportedWaiting.get(account.id) || 0;
  reportedWaiting.set(account.id, waiting);
  if (!waiting) return;
  const line = `Account ${account.id} ("${account.name}"): ${waiting} pending deletion(s) wait for a calendar that is not selected. `
    + 'Nothing is deleted there while it is switched off; they are carried out once it is selected again and dropped if it no longer exists on the server.';
  if (waiting !== before) log.info(line);
  else log.debug(line);
}

/**
 * Lokale Termine, die auf ihren Upload in dieses Konto warten. EINE Auswahl für
 * zwei Fragesteller: der Upload nimmt seine Termine daraus, und der Abruf
 * übernimmt ein schon oben liegendes eigenes Objekt nur für einen Termin, der
 * hier steht (adoptOwnEventUpload).
 *
 * Ein Ziel ist ein PAAR aus Konto und Kalender, und es zählt nur, solange
 * dieser Kalender in der Auswahl dieses Kontos eingeschaltet ist (#1860) -
 * dieselbe Menge, die das Formular anbietet und die die Route annimmt
 * (`caldavTargetOffered`). Ein gespeichertes Ziel ausserhalb davon bleibt
 * stehen und wartet: wird der Kalender wieder eingeschaltet, geht der Termin
 * hinaus.
 * @param {Connection} conn
 */
export function localUploadsOf(conn, accountId, id = null) {
  // Mit `id` dieselbe Frage für EINEN Termin: die Upload-Schleife liest ihn
  // frisch, wenn er an der Reihe ist (#1862) - durch dieselbe Auswahl.
  return conn.prepare(`
    SELECT e.* FROM calendar_events e
    WHERE e.external_source = 'local' AND e.target_caldav_account_id = ?
      AND EXISTS (
        SELECT 1 FROM caldav_calendar_selection s
        WHERE s.account_id = e.target_caldav_account_id
          AND s.calendar_url = e.target_caldav_calendar_url
          AND s.enabled = 1
      )
      AND (? IS NULL OR e.id = ?)
  `).all(accountId, id, id);
}

/**
 * Wie viele lokale Termine haben diesen Kalender als Ziel und warten noch
 * auf ihren Upload (#1840)? Die Kontoeinstellungen nennen die Zahl neben
 * einem Kalender, der keine neuen Termine annimmt: ein schon gewähltes Ziel,
 * das sich als nur lesbar herausstellt, wird nicht still geleert.
 * @param {Connection} conn
 */
export function countWaitingUploads(conn, accountId, calendarUrl) {
  return conn.prepare(`
    SELECT COUNT(*) AS n FROM calendar_events
    WHERE external_source = 'local' AND target_caldav_account_id = ?
      AND target_caldav_calendar_url = ?
  `).get(accountId, calendarUrl).n;
}

/**
 * Die Schreibrechte aus einer Auflistung in die Auswahl übernehmen (#1840):
 * jeder Lauf liest sie mit, und ein Kalender, der inzwischen nur lesbar
 * geteilt ist (oder wieder beschreibbar), steht so in der Auswahl, die die
 * Formulare anbieten. Ein Kalender, den die Auflistung nicht nennt, bleibt,
 * wie er war.
 * @param {Connection} conn
 */
export function rememberCalendarWritability(conn, accountId, serverCalendars) {
  const update = conn.prepare(`
    UPDATE caldav_calendar_selection SET writable = ?
    WHERE account_id = ? AND calendar_url = ?
  `);
  for (const cal of serverCalendars || []) {
    if (!cal?.url) continue;
    update.run(writableColumn(cal), accountId, cal.url);
  }
}
