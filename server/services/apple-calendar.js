/**
 * Modul: Apple Calendar Sync (CalDAV)
 * Zweck: Bidirektionaler Sync mit iCloud Calendar via CalDAV-Protokoll
 * Abhängigkeiten: tsdav (ESM - dynamisch importiert), server/db.js
 *
 * Konfiguration (.env):
 *   APPLE_CALDAV_URL              - z.B. https://caldav.icloud.com
 *   APPLE_USERNAME                - Apple-ID E-Mail
 *   APPLE_APP_SPECIFIC_PASSWORD   - App-spezifisches Passwort aus account.apple.com
 *
 * sync_config-Schlüssel:
 *   apple_last_sync - ISO-8601-Timestamp des letzten Syncs
 *   apple_last_error    - Fehlermeldung des letzten Laufs, fehlt nach einem sauberen (#820)
 *   apple_last_error_at - ISO-8601-Timestamp dieses Fehlers
 */

import { createLogger } from '../logger.js';
const log = createLogger('Apple');
import { withTx } from '../db/tx.ts';
import { countSourceEvents, deleteSourceEvents } from './calendar-prune.js';
import { readSyncOutcome, recordSyncOutcome } from './sync-outcome.js';
import { runSerializedDb } from '../utils/sync-lock.js';
import { upsertExternalCalendar } from './external-calendars.js';
import * as outbound from './calendar-outbound/index.js';
import { dropUploadAttemptsOf } from './caldav-upload-attempts.js';
import { davConnection, flushDav } from './calendar-sync/adapters/dav.ts';
import { syncConnection } from './calendar-sync/run.ts';
import { forgetConnection } from './calendar-sync/state.ts';
import { rruleLine } from './recurrence.js';
import { eventDateTimeFields, rruleForDtstart } from '../utils/ics-datetime.js';
import { vtimezoneFor } from '../utils/vtimezone.js';
import { createCalDAVClient, supportsComponent, acceptsNewEntries } from '../utils/caldav-client.js';
import { nearestIcalColorName } from '../utils/ical-color.js';
import { normalizeCalColor, calendarDisplayName } from '../utils/calendar-meta.js';
import { outboundEvent, outboundRecurrenceRule } from './outbound-dtstart.js';

/** @typedef {ReturnType<typeof import('../db.js').get>} Connection */

const APPLE_COLOR = '#FC3C44';

/**
 * Lokale Termine, die auf ihren Upload warten. Mit `id` dieselbe Frage für EINEN
 * Termin: die Upload-Schleife liest ihn frisch, wenn er an der Reihe ist
 * (#1862), und zwar durch dieselbe Auswahl, aus der die Liste stammt.
 */
function collectLocalOutboundEvents(database, id = null) {
  return database.prepare(`
    SELECT e.* FROM calendar_events e
    WHERE e.external_source = 'local' AND e.external_calendar_id IS NULL
      AND (e.local_calendar_id IS NULL OR EXISTS (
        SELECT 1 FROM local_calendars lc
        WHERE lc.id = e.local_calendar_id AND lc.is_default = 1
      ))
      AND e.recurrence_parent_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM calendar_events child
        WHERE child.recurrence_parent_id = e.id
      )
      AND (? IS NULL OR e.id = ?)
  `).all(id, id);
}

/**
 * Der Kalender, in den lokale Termine hinaufgehen (#1840): der erste der
 * Auflistung, der Termine führt (`VEVENT`) und neue annimmt. Ohne Angabe der
 * Rechte zählt ein Kalender als beschreibbar, wie vorher. null: keiner.
 */
function icloudUploadTarget(calendars) {
  return (calendars || []).find((cal) => supportsComponent(cal, 'VEVENT') && acceptsNewEntries(cal)) ?? null;
}

// --------------------------------------------------------
// sync_config Helfer
// --------------------------------------------------------

/** @param {Connection} conn */
function cfgGet(conn, key) {
  const row = conn.prepare('SELECT value FROM sync_config WHERE key = ?').get(key);
  return row ? row.value : null;
}

/** @param {Connection} conn */
function cfgSet(conn, key, value) {
  conn.prepare(`
    INSERT INTO sync_config (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                   updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `).run(key, value);
}

/** @param {Connection} conn */
function cfgDel(conn, key) {
  conn.prepare('DELETE FROM sync_config WHERE key = ?').run(key);
}

// --------------------------------------------------------
// Credentials: sync_config hat Vorrang vor .env
// --------------------------------------------------------

/** @param {Connection} conn */
function getCredentials(conn) {
  const url      = cfgGet(conn, 'apple_caldav_url')      || process.env.APPLE_CALDAV_URL;
  const username = cfgGet(conn, 'apple_username')         || process.env.APPLE_USERNAME;
  const password = cfgGet(conn, 'apple_app_password')     || process.env.APPLE_APP_SPECIFIC_PASSWORD;
  if (!url || !username || !password) return null;
  return { url, username, password };
}

/**
 * Lädt diese Verbindung lokale Termine zu iCloud hoch? Genau dann, wenn sie
 * Zugangsdaten hat: der Scheduler startet den Lauf nur dann (getStatus), und
 * runSync() steigt ohne sie vor dem Upload aus. Die Kalenderverwaltung fragt
 * dasselbe, bevor ein Kalender gelöscht wird - seine Termine fallen in den
 * Standardkalender, und der geht hinauf (collectLocalOutboundEvents). Eine
 * zweite, ähnliche Prüfung an anderer Stelle sagte irgendwann etwas anderes.
 * @param {Connection} conn
 */
function uploadsLocalEvents(conn) {
  return getCredentials(conn) !== null;
}

/** @param {Connection} conn */
function saveCredentials(conn, url, username, password) {
  // Warnung wenn DB-Verschluesselung nicht aktiv - Credentials liegen dann im Klartext
  if (!process.env.DB_ENCRYPTION_KEY) {
    log.warn('WARNING: DB_ENCRYPTION_KEY is not set - CalDAV credentials will be stored unencrypted.');
  }
  cfgSet(conn, 'apple_caldav_url',  url);
  cfgSet(conn, 'apple_username',    username);
  cfgSet(conn, 'apple_app_password', password);
  // Neue Zugangsdaten: weder Wartezeit noch Fehler der alten gelten weiter.
  forgetConnection(conn, 'apple');
}

/**
 * @param {Connection} conn
 * @param {object} [opts]
 * @param {boolean} [opts.deleteEvents] Gespiegelte Termine mitnehmen (#820).
 * @returns {{ removed: number }}
 */
function clearCredentials(conn, { deleteEvents = false } = {}) {
  // In einer Transaktion, damit nicht die Termine fallen und die Verbindung
  // stehen bleibt (oder umgekehrt).
  return withTx(conn, () => {
    const removed = deleteEvents ? clearMirroredEvents(conn) : 0;
    ['apple_caldav_url', 'apple_username', 'apple_app_password', 'apple_last_sync',
     // Der Fehlerstand gehoert zur Verbindung (#820).
     'apple_last_error', 'apple_last_error_at'].forEach((key) => cfgDel(conn, key));
    forgetConnection(conn, 'apple');
    // Die Notizen nie gebuchter Uploads gehören zur Verbindung (#1882): ohne
    // sie gibt es keinen Weg mehr zu den Objekten, von denen sie handeln.
    // Läuft sie über die APPLE_*-Umgebungsvariablen weiter (`getCredentials`),
    // ist nichts getrennt, und die Notizen bleiben der einzige Beleg.
    if (!getCredentials(conn)) dropUploadAttemptsOf(conn, { source: 'apple' });
    log.info('Disconnected.' + (removed ? ` ${removed} mirrored event(s) removed.` : ''));
    return { removed };
  });
}

/**
 * Entfernt die lokal gespiegelten Apple-Termine (#820). Ohne Wirkung nach außen:
 * der iCloud-Kalender bleibt unberührt, geräumt wird nur die Kopie.
 * @param {Connection} conn
 * @returns {number} Anzahl gelöschter Termine
 */
function clearMirroredEvents(conn) {
  return deleteSourceEvents(conn, 'apple');
}

// --------------------------------------------------------
// Verbindungsstatus
// --------------------------------------------------------

/** @param {Connection} conn */
function getStatus(conn) {
  const configured = uploadsLocalEvents(conn);
  const connected  = !!(cfgGet(conn, 'apple_caldav_url')); // via UI gespeichert
  const lastSync   = cfgGet(conn, 'apple_last_sync');
  // Reist mit dem Status, damit die Rückfrage vor dem Löschen die Zahl sofort
  // nennen kann - und damit die Einstellungen den Rückstand auch dann noch
  // zeigen, wenn längst getrennt wurde (#820).
  const mirroredEvents = countSourceEvents(conn, 'apple');
  // Ein still gescheiterter Lauf sah bisher aus wie ein Kalender, der einfach
  // aufhoert zu aktualisieren - der Fehler stand nur im Serverlog (#820).
  return { configured, connected, lastSync, mirroredEvents, ...readSyncOutcome(conn, 'apple') };
}

/**
 * Verbindungstest: CalDAV-Client erstellen und Kalender abrufen.
 * Wirft einen Fehler wenn die Credentials ungültig sind.
 * @param {Connection} conn
 */
async function testConnection(conn) {
  const creds = getCredentials(conn);
  if (!creds) throw new Error('[Apple] No credentials configured.');

  const client = await createClient(creds);

  const calendars = await client.fetchCalendars();
  if (!calendars.length) {
    const empty = new Error('[Apple] Connected, but no calendars found.');
    empty.code = 'apple_no_calendars';
    throw empty;
  }
  return { ok: true, calendarCount: calendars.length };
}

// --------------------------------------------------------
// Minimaler ICS-Builder
// --------------------------------------------------------

/**
 * Erstellt einen minimalen ICS-String für ein lokales Event.
 * @param {Connection} conn
 * @param {{ id, title, description, start_datetime, end_datetime, all_day, location, recurrence_rule }} event
 * @returns {string}
 */
function buildICS(conn, event, householdZone = null) {
  // Gebaut wird nur für einen Termin, der noch NICHT oben liegt; seine UID
  // trägt die Kennung dieser Installation (own-uid.js). Bereits gespiegelte
  // Termine behalten `oikos-…@oikos.local` auf dem Server und in
  // external_calendar_id - umbenannt wird nichts, das gäbe Duplikate.
  const uid   = outbound.eventUidFor(conn, event.id);
  const now   = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  // Zeiten samt Zone zentral (#938). Vorher schnitt dieser Pfad die Trennzeichen
  // aus dem gespeicherten Wert und schickte die Ziffern ohne Zonenangabe los -
  // 10 Uhr auf wessen Uhr auch immer.
  // Start/Ende mit der eigenen Wiederholungsregel in Einklang (#986); ein
  // importiertes DTSTART bleibt unberuehrt (#756).
  const when = eventDateTimeFields(outboundEvent(event, { householdZone }), householdZone);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//Familienplaner//DE',
  ];
  // Ein TZID ohne sein VTIMEZONE ist laut RFC 5545 ungueltig.
  if (when.tzid) lines.push(...vtimezoneFor(when.tzid, Number(String(event.start_datetime).slice(0, 4))));
  lines.push(
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${now}`,
    `SUMMARY:${escapeICS(event.title)}`,
    `DTSTART${when.dtstart.params}:${when.dtstart.value}`,
    `DTEND${when.dtend.params}:${when.dtend.value}`,
  );

  if (event.description) lines.push(`DESCRIPTION:${escapeICS(event.description)}`);
  if (event.location)    lines.push(`LOCATION:${escapeICS(event.location)}`);
  // Eigenfarbe als CSS3-Name (RFC 7986, #897). Ein Termin ohne eigene Farbe
  // bekommt keine Zeile und erbt beim Anbieter die des Kalenders.
  const colorName = nearestIcalColorName(event.color);
  if (colorName) lines.push(`COLOR:${colorName}`);

  // Beide Schreibweisen kommen vor: eingelesene Serien tragen die volle
  // ICS-Zeile, lokal angelegte nur den Regelkörper (#756). Roh übernommen ergab
  // letzteres eine Zeile ohne Property-Namen - ein VEVENT, das kein Server als
  // Serie liest. patchICSEvent normalisiert an seiner Stelle genauso.
  // Ein reines Datum als UNTIL wird neben einem getimten DTSTART zum Ende des
  // Ortstags in UTC (#1974, utils/rrule-until.js); ein UNTIL aus dem alten
  // Formular an einer eigenen Serie ohne Zone zuvor zum Datum (#1992).
  if (event.recurrence_rule) {
    lines.push(rruleLine(rruleForDtstart(outboundRecurrenceRule(event), when)));
  }

  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n');
}

function escapeICS(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

// --------------------------------------------------------
// Sync
// --------------------------------------------------------

/**
 * Bidirektionaler CalDAV-Sync mit iCloud.
 * Inbound:  iCloud → lokale DB (Upsert via external_calendar_id = UID)
 * Outbound: lokale Termine (external_source='local', external_calendar_id IS NULL) → iCloud
 */
/**
 * tsdav ist eine optionale Abhängigkeit - `createCalDAVClient` importiert sie
 * dynamisch (graceful degradation) und legt zugleich den `urlFilter` für
 * Kalenderobjekte an, ohne den tsdav Objekte ohne `.ics`-Namen still
 * verschluckt (#883).
 */
async function createClient(creds) {
  return createCalDAVClient({ caldav_url: creds.url, username: creds.username, password: creds.password });
}

/**
 * Sofortversuch direkt nach einer lokalen Änderung oder Löschung (#593), damit ein
 * Termin nicht erst beim nächsten Sync-Intervall in iCloud nachzieht. Holt nur die
 * betroffenen Objekte statt ganzer Kalender; was ohne vollen Abruf nicht geht,
 * bleibt vorgemerkt und läuft im nächsten Sync mit.
 * @returns {Promise<{deleted:number,updated:number}>}
 */
/**
 * iCloud am gemeinsamen Ablauf (calendar-sync/adapters/dav.ts): eine Verbindung,
 * alle Kalender ohne Auswahl, und neue Termine gehen in den ersten Kalender, der
 * Einträge annimmt.
 */
function appleProfile(conn, creds, makeClient = createClient) {
  const refId = (/** @type {any} */ cal) => upsertExternalCalendar(
    conn, 'apple', cal.url, calendarDisplayName(cal.displayName, 'Apple Calendar'), normalizeCalColor(cal.calendarColor) || APPLE_COLOR
  );
  const calendarOf = conn.prepare("SELECT external_id FROM external_calendars WHERE id = ? AND source = 'apple'");
  const owner = conn.prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1').get()?.id;
  /** @type {import('./calendar-sync/adapters/dav.ts').DavProfile} */
  const profile = {
    conn, source: 'apple', accountId: null, name: 'iCloud', log, createdBy: owner, isSelected: null,
    active() {
      const now = getCredentials(conn);
      return now?.url === creds.url && now?.username === creds.username;
    },
    connect: () => makeClient(creds),
    worthListing: () => true,
    select(listed) {
      if (!listed.length || owner === undefined) {
        log.warn(listed.length ? 'No user in database - sync skipped.' : 'No calendars found.');
        return null;
      }
      outbound.dropDeletionsOfMissingCalendars(conn, 'apple', { listedUrls: listed.map((cal) => cal.url) });
      return listed.map((cal) => ({
        url: cal.url, name: calendarDisplayName(cal.displayName, 'Apple Calendar'), server: cal, refId: () => refId(cal),
      }));
    },
    awaitsDeletion() {
      const uids = outbound.pendingDeletionUids(conn, 'apple');
      return (uid) => uids.has(uid);
    },
    waiting: (eventId) => collectLocalOutboundEvents(conn, /** @type {any} */ (eventId ?? null)),
    goesTo: (_event, calendarUrl, listed) => icloudUploadTarget(listed)?.url === calendarUrl,
    uploadTarget(event, listed) {
      const cal = icloudUploadTarget(listed);
      if (!cal) log.warn(`No calendar in this iCloud account accepts new events; event ${event.id} stays local.`);
      return cal && { server: cal, url: cal.url, refId: () => refId(cal) };
    },
    buildIcs: (event, zone) => buildICS(conn, /** @type {any} */ (event), zone),
    calendarOf: (event) => calendarOf.get(event.calendar_ref_id)?.external_id ?? null,
    finished({ seen, removed }) {
      cfgSet(conn, 'apple_last_sync', new Date().toISOString());
      log.info(`Sync completed - ${seen} event(s) seen${removed > 0 ? `, ${removed} deleted` : ''}.`);
    },
  };
  return profile;
}

/**
 * Sofortversuch nach einer Bearbeitung: einzelne Objekte statt des vollen Abrufs.
 * Wirft nie; was hier nicht gelingt, bleibt für den Sync-Lauf liegen.
 *
 * @param {{ makeClient?: (creds: any) => Promise<any> }} [opts]
 * @returns {Promise<{ deleted: number, updated: number }>}
 */
async function flushOutbound({ makeClient } = {}) {
  return runSerializedDb('apple', 'flush', async (conn) => {
    const creds = getCredentials(conn);
    return creds ? flushDav(appleProfile(conn, creds, makeClient)) : { deleted: 0, updated: 0 };
  });
}

/**
 * Der volle Abgleich mit iCloud, über den gemeinsamen Ablauf.
 * @param {{ makeClient?: (creds: any) => Promise<any> } & import('./calendar-sync/types.ts').SyncOptions} [opts]
 */
async function sync({ makeClient, ...options } = {}) {
  return runSerializedDb('apple', options.scheduled ? 'scheduled' : 'sync', async (conn) => {
    const creds = getCredentials(conn);
    if (!creds) {
      const err = Object.assign(new Error('[Apple] No credentials configured (neither in DB nor in .env).'), { code: 'apple_not_configured' });
      recordSyncOutcome(conn, 'apple', err);
      throw err;
    }
    try {
      await syncConnection(conn, {
        ...davConnection(appleProfile(conn, creds, makeClient)),
        report: (error) => recordSyncOutcome(conn, 'apple', error),
      }, options);
    } catch (err) {
      if (!err?.superseded) throw err;
      log.info('Sync stopped: the iCloud connection was replaced or removed while it was running.');
    }
  });
}

export { sync, flushOutbound, getStatus, saveCredentials, clearCredentials,
         clearMirroredEvents, testConnection, uploadsLocalEvents };

// Nur fuer Tests: der ICS-Builder ist der einzige Weg, auf dem ein rein lokaler
// Termin zum Anbieter kommt, und der Sync-Pfad drumherum ist zu gross, um ihn
// dafuer nachzustellen.
export const __test = { buildICS, collectLocalOutboundEvents, icloudUploadTarget };
