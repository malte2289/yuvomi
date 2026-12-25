/**
 * Modul: ICS-Abonnements
 * Zweck: Fetch, Parsing, CRUD und periodischer Sync für ICS-URL-Kalenderabonnements.
 *        Enthält SSRF-Schutz, ETag-basiertes Conditional Fetching und RRULE-Expansion.
 * Abhängigkeiten: node:dns/promises, server/utils/db-job.ts, server/services/ics-parser.js,
 *                  server/utils/ssrf.js (zentraler SSRF-Schutz),
 *                  server/utils/http.js (node-nativer Safe-HTTP-Client)
 */

import { localCalendarIdSql, defaultCalendarId, validateCalendarId, importedEventColor } from './local-calendars.js';

import { runDbJob } from '../utils/db-job.ts';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { createLogger } from '../logger.js';
import { withTx } from '../db/tx.ts';
import { assignDefaultToEvent, settlePastInheritedReminders } from './sync-assignment.js';
import { assigneeFields, readAllDefaultAssignees, readDefaultAssignees, validateAssigneeIds, writeDefaultAssignees } from './default-assignees.js';
import { setEventAssignments } from './event-assignments.ts';
import { remindAtCompareKey } from '../utils/reminder-schedule.js';
import { parseICS, createExpansionBudget, expandRRULE, IcsLimitError, MAX_ICS_ENTRIES, normalizeRecurrenceOverrides, providerStatusOf } from './ics-parser.js';
import { isBlockedAddress, readPrivateNetworkOptIn, createGuardedLookup, BlockedAddressError } from '../utils/ssrf.js';
import { safeRequest } from '../utils/http.js';
import { limitSignal } from '../utils/request-limit.ts';
import { icsConnection } from './calendar-sync/adapters/ics.ts';
import { syncConnection } from './calendar-sync/run.ts';
import { connectionError, connectionId, forgetConnection } from './calendar-sync/state.ts';
import { storeImportedExceptions } from './imported-occurrence-key.js';
import { isValidTimeZone } from '../utils/timezone.js';

const log = createLogger('ICS');

/**
 * Die Verbindung, einmal gelesen am Einstieg der Arbeitseinheit (S-E3): in der
 * Route oder, fuer den Sync, in runDbJob.
 * @typedef {ReturnType<typeof import('../db.js').get>} Connection
 */

const SYNC_WINDOW_PAST_MONTHS   = 6;
const SYNC_WINDOW_FUTURE_MONTHS = 12;
const MAX_RESPONSE_MB           = 10;
const MAX_RESPONSE_BYTES        = MAX_RESPONSE_MB * 1024 * 1024;
const FETCH_TIMEOUT_MS          = 15_000;

const ENV_ALLOW_PRIVATE_NETWORK = 'ICS_SUBSCRIPTION_ALLOW_PRIVATE_NETWORK';

const syncingNow = new Set();

/**
 * Opt-in: erlaubt http:// sowie private/lokale Netzwerkziele (z. B. ein Sonarr-,
 * Radarr- oder Home-Assistant-Feed im selben LAN). Hebt den SSRF-Schutz bewusst
 * auf — nur in kontrollierten Umgebungen setzen. Wird zur Laufzeit gelesen, damit
 * Tests process.env vor dem Aufruf setzen können.
 */
function isPrivateNetworkAllowed() {
  return readPrivateNetworkOptIn(ENV_ALLOW_PRIVATE_NETWORK);
}

/**
 * Ein Fehler beim Abruf eines Feeds, den die App benennen kann (#1909): der
 * Text bleibt derselbe (er steht im Log), `code` nennt den Fall und `params`
 * seine Zahl. Die Route macht daraus den `reason`.
 */
function icsFailure(message, code, params) {
  return Object.assign(new Error(message), { code }, params ? { params } : {});
}

/**
 * Reads or expands a foreign calendar; one that asks for too much
 * (IcsLimitError) becomes a case the page can name. Which limit it was, and its
 * number, stay in the message.
 * @template T
 * @param {() => T} read
 * @returns {T}
 */
function withinIcsLimits(read) {
  try { return read(); } catch (err) {
    throw err instanceof IcsLimitError ? icsFailure(err.message, 'calendar_ics_too_many_events') : err;
  }
}

function normalizeUrl(raw) {
  const allowPrivate = isPrivateNetworkAllowed();
  const url = new URL(raw.replace(/^webcal:\/\//i, 'https://'));
  const allowed = allowPrivate ? ['https:', 'http:'] : ['https:'];
  if (!allowed.includes(url.protocol)) {
    throw icsFailure(allowPrivate
      ? 'Only http://, https:// and webcal:// URLs are allowed.'
      : 'Only https:// and webcal:// URLs are allowed.', 'calendar_ics_url_scheme');
  }
  return url.href;
}

/**
 * `allowPrivateNetwork` defaults to this module's own opt-in
 * (ICS_SUBSCRIPTION_ALLOW_PRIVATE_NETWORK) but can be swapped for another
 * module's - waste-url-source.js passes its own WASTE_SOURCE_ALLOW_PRIVATE_NETWORK
 * check here instead of keeping a second copy of this whole function.
 */
async function checkSSRF(urlStr, allowPrivateNetwork = isPrivateNetworkAllowed) {
  if (allowPrivateNetwork()) return;
  const hostname = new URL(urlStr).hostname;
  // URL.hostname liefert IPv6 in Klammern ([::1]) – für isIP/Filter entfernen.
  const host = hostname.replace(/^\[|\]$/g, '');
  // Literale IPs werden von dns.resolve4/6 nicht aufgelöst (liefert []), müssen
  // also direkt geprüft werden – sonst schlüpft https://192.168.0.1/ durch.
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedAddressError(host);
    return;
  }
  const v4 = await dns.resolve4(hostname).catch(() => []);
  const v6 = await dns.resolve6(hostname).catch(() => []);
  for (const addr of [...v4, ...v6]) {
    if (isBlockedAddress(addr)) {
      throw new BlockedAddressError(addr);
    }
  }
}

async function fetchAndParse(urlRaw, etag, lastModified) {
  const url = normalizeUrl(urlRaw);
  await checkSSRF(url);

  const headers = {};
  if (etag)         headers['If-None-Match']     = etag;
  if (lastModified) headers['If-Modified-Since'] = lastModified;

  const controller = new AbortController();
  const timer      = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  // createGuardedLookup validiert die Ziel-IP JEDER Verbindung — auch die von
  // Redirect-Zielen — zum Verbindungszeitpunkt (Anti-Rebinding). Bei aktivem Opt-in
  // für private Netze entfällt er bewusst (Default-DNS).
  const reqOpts = { headers, signal: AbortSignal.any([controller.signal, limitSignal() ?? controller.signal]) };
  if (!isPrivateNetworkAllowed()) reqOpts.lookup = createGuardedLookup();
  let res;
  try {
    res = await safeRequest(url, reqOpts);
  } finally { clearTimeout(timer); }

  if (res.status === 304) return { notModified: true };
  if (!res.ok) throw icsFailure(`HTTP ${res.status}`, 'calendar_ics_http_status', { status: res.status });

  const tooLarge = () => icsFailure(`ICS file exceeds the ${MAX_RESPONSE_MB} MB limit.`, 'calendar_ics_too_large', { limit_mb: MAX_RESPONSE_MB });
  const cl = parseInt(res.headers.get('content-length') || '0', 10);
  if (cl > MAX_RESPONSE_BYTES) throw tooLarge();

  let body = '', received = 0;
  for await (const chunk of res.body) {
    received += chunk.length;
    if (received > MAX_RESPONSE_BYTES) throw tooLarge();
    body += chunk.toString();
  }

  return {
    events:          withinIcsLimits(() => parseICS(body, { maxEntries: MAX_ICS_ENTRIES })),
    newEtag:         res.headers.get('etag') || null,
    newLastModified: res.headers.get('last-modified') || null,
    // Ob die Antwort überhaupt ein Kalender ist: ein leerer Feed hat keine Termine, eine HTML-Seite auch nicht.
    calendar:        /BEGIN:VCALENDAR/i.test(body.slice(0, 4096)),
    notModified:     false,
  };
}

function syncWindow() {
  const now = new Date();
  const past = new Date(now); past.setMonth(past.getMonth() - SYNC_WINDOW_PAST_MONTHS);
  const future = new Date(now); future.setMonth(future.getMonth() + SYNC_WINDOW_FUTURE_MONTHS);
  return { windowStart: past.toISOString().slice(0, 10), windowEnd: future.toISOString().slice(0, 10) };
}

/**
 * Holt ein Abo und löst seine Serien im Zeitfenster auf; `null`, wenn der Feed unverändert ist.
 * @param {Record<string, any>} sub
 */
async function readFeed(sub) {
  const { events, calendar, newEtag, newLastModified, notModified } = await fetchAndParse(sub.url, sub.etag, sub.last_modified).catch((err) => {
    // Ein abgelehnter Verbindungsaufbau nennt Adresse und Port und wäre mit
    // erlaubtem privatem Netz ein Port-Scanner. Im Status steht deshalb nur der Fall.
    if (!String(err?.code).startsWith('calendar_ics_')) err.shown = 'The feed could not be fetched.';
    throw err;
  });
  if (notModified) return null;
  // Eine Anmelde- oder Fehlerseite mit Status 200 ist kein leerer Kalender.
  if (!calendar) throw new Error('The answer is not a calendar.');

  const { windowStart, windowEnd } = syncWindow();
  const budget = createExpansionBudget();
  const flat = [];
  for (const ev of normalizeRecurrenceOverrides(events)) {
    if (ev.rrule) flat.push(...withinIcsLimits(() => expandRRULE(ev, windowStart, windowEnd, budget)));
    else if (ev.dtstart >= windowStart && ev.dtstart <= windowEnd) flat.push(ev);
  }
  return { events: flat, total: events.length, etag: newEtag, lastModified: newLastModified };
}

/**
 * Gleicht ein Abo über den gemeinsamen Ablauf ab (calendar-sync/adapters/ics.ts).
 * @param {import('./calendar-sync/types.ts').Conn} database
 * @param {Record<string, any>} sub
 * @param {{ rethrowFetch?: boolean } & import('./calendar-sync/types.ts').SyncOptions} [options]
 */
async function syncOne(database, sub, { rethrowFetch = false, ...options } = {}) {
  if (syncingNow.has(sub.id)) {
    log.info(`Subscription ${sub.id} is already syncing - skipped.`);
    return;
  }
  syncingNow.add(sub.id);
  try {
    const { problems } = await syncConnection(database, icsConnection(database, sub, () => readFeed(sub)), options);
    if (problems.length) log.warn(`Subscription ${sub.id} (${sub.name}): fetch failed - ${problems[0].err.message}`);
    if (rethrowFetch && problems.length) throw problems[0].err;
  } catch (err) {
    if (!err?.superseded) throw err;
    log.info(`Subscription ${sub.id} was removed while it was syncing.`);
  } finally { syncingNow.delete(sub.id); }
}

/**
 * Gleicht ein Abo oder alle ab. Die Abos laufen nebeneinander: ein langsamer
 * Server hält die anderen nicht auf.
 * @param {number | null} [subscriptionId]
 * @param {{ rethrowFetch?: boolean } & import('./calendar-sync/types.ts').SyncOptions} [opts] `rethrowFetch`
 *   gibt den Fehler eines einzeln angeforderten Abos an den Aufrufer.
 */
function sync(subscriptionId, opts = {}) {
  return runDbJob(async (database) => {
    const { rethrowFetch = false, ...options } = opts;
    const subs = subscriptionId
      ? database.prepare('SELECT * FROM ics_subscriptions WHERE id = ?').all(subscriptionId)
      : database.prepare('SELECT * FROM ics_subscriptions').all();
    const rethrow = Boolean(subscriptionId) && rethrowFetch;
    await Promise.all(subs.map(async (sub) => {
      try { await syncOne(database, sub, { ...options, rethrowFetch: rethrow }); }
      catch (err) {
        log.error(`Subscription ${sub.id} sync failed: ${err.message}`);
        if (rethrow) throw err;
      }
    }));
  });
}

/** @param {Connection} database */
function withAssignees(database, sub, ids = readDefaultAssignees(database, 'subscription', sub.id)) {
  const { lastError } = connectionError(database, connectionId('ics', sub.id));
  return { ...sub, last_error: lastError, ...assigneeFields(ids) };
}

/**
 * Ein Abo mit seinen Standard-Personen, oder undefined.
 * @param {Connection} database
 */
function getOne(database, subId) {
  const sub = database.prepare('SELECT * FROM ics_subscriptions WHERE id = ?').get(subId);
  return sub ? withAssignees(database, sub) : undefined;
}

/** @param {Connection} database */
function getAll(database, userId) {
  const sets = readAllDefaultAssignees(database, 'subscription');
  return database.prepare(`
    SELECT * FROM ics_subscriptions WHERE shared = 1 OR created_by = ? ORDER BY name ASC
  `).all(userId).map((sub) => withAssignees(database, sub, sets.get(Number(sub.id)) ?? []));
}

/**
 * Reduziert eine ICS-RRULE auf das lokal unterstützte Subset
 * (FREQ / INTERVAL / BYDAY / UNTIL / COUNT) und gibt sie ohne "RRULE:"-Präfix
 * zurück – passend zum rrule()-Validator und zur Recurrence-Engine. Nicht
 * abbildbare Regeln (BYMONTHDAY, Ordinal-BYDAY …) ergeben null → Einzeltermin.
 * COUNT begrenzt endliche Serien; ohne Erhalt würde aus einer 10-fachen
 * Wiederholung eine unendliche Serie (#513). COUNT und UNTIL schließen sich
 * laut RFC 5545 aus – bei beidem gewinnt COUNT (die konkrete Anzahl).
 */
function toLocalRRule(raw) {
  if (!raw) return null;
  const body  = String(raw).replace(/^RRULE:/i, '');
  const parts = {};
  for (const seg of body.split(';')) {
    const eq = seg.indexOf('=');
    if (eq === -1) continue;
    parts[seg.slice(0, eq).toUpperCase()] = seg.slice(eq + 1).toUpperCase();
  }
  const freq = parts.FREQ;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return null;
  let rule = `FREQ=${freq}`;
  const interval = parseInt(parts.INTERVAL ?? '1', 10);
  if (Number.isInteger(interval) && interval > 1 && interval < 100) rule += `;INTERVAL=${interval}`;
  if (parts.BYDAY) {
    const days = parts.BYDAY.split(',')
      .map((d) => d.trim())
      .filter((d) => /^(MO|TU|WE|TH|FR|SA|SU)$/.test(d));
    if (days.length) rule += `;BYDAY=${days.join(',')}`;
  }
  // Genau `-1` bei MONTHLY, in der Reihenfolge, die der Validator erwartet
  // (#960). Der Reduzierer laesst alles weg, was die Engine nicht bedient - und
  // seit "am letzten Tag des Monats" darstellbar ist, gehoert es dazu. Ohne
  // diese Zeile kaeme eine importierte Monatsletzten-Serie als blosses
  // `FREQ=MONTHLY` an und liefe danach auf dem Tag ihres Startdatums.
  if (freq === 'MONTHLY' && String(parts.BYMONTHDAY ?? '').trim() === '-1') rule += ';BYMONTHDAY=-1';
  const count = parts.COUNT ? parseInt(parts.COUNT, 10) : null;
  if (Number.isInteger(count) && count > 0) {
    rule += `;COUNT=${count}`;
  } else if (parts.UNTIL) {
    const m = /^(\d{8})(T\d{6}Z)?/.exec(parts.UNTIL);
    if (m) rule += `;UNTIL=${m[1]}${m[2] || ''}`;
  }
  return rule;
}

/**
 * Der Kalender oder die Personen eines Imports kommen nach dem Laden des Feeds
 * nicht mehr in Frage (#2947): dieselbe Absage, die die Route vor dem Laden
 * gegeben haette. Ein TypeError wie die Kalender-Absage davor: Aufrufer, die
 * den Dienst direkt rufen, sehen dieselbe Art Fehler.
 */
class ImportRefusedAfterFeed extends TypeError {
  /** @param {string} error @param {string | undefined} reason */
  constructor(error, reason) {
    super(error);
    this.name = 'ImportRefusedAfterFeed';
    /** The 400 the route gives for this before the feed was loaded. */
    this.answer = { error, reason };
  }
}

/**
 * Einmaliger Import von Terminen aus einer ICS-Datei (roher Text) oder einem
 * geteilten Kalender-Feed (URL) in echte, bearbeitbare lokale Termine
 * (external_source='local', subscription_id=NULL). Anders als ein Abonnement
 * werden die Termine nicht periodisch synchronisiert und gehören danach dem
 * Nutzer. Wiederholungsserien bleiben als Serie erhalten (RRULE, nicht
 * expandiert); die Herkunfts-UID wird als external_calendar_id gespeichert, um
 * versehentliche Doppelimporte desselben Feeds zu überspringen.
 *
 * PERSONEN FUER DEN LAUF (#1940). `assigneeIds` (geprueft von der Route,
 * Haushaltsmitglieder) bekommt jeder neue Termin dieses Laufs. Ein Termin, den
 * dieselbe Person schon importiert hat (gleiche UID), wird dann nicht bloss
 * uebersprungen: die gewaehlten Personen kommen zu denen dazu, die schon daran
 * stehen. So landet der Zahnarzttermin zweier Kinder aus zwei Links als EIN
 * Termin mit beiden. Gesucht wird dann in jedem lokalen Kalender - die Frage
 * ist "ist der Termin schon hier", nicht "in diesem Kalender". Nichts wird
 * entfernt, nichts sonst am Termin geaendert. Ohne Personen bleibt alles wie
 * bisher. Die Personen werden nicht gespeichert: ein Import hat keinen
 * Kalender, der sie fuer spaeter tragen koennte.
 *
 * @param {Connection} database
 * @returns {Promise<{ imported:number, skipped:number, assigned:number, total:number }>}
 *   `assigned`: schon vorhandene Termine, die dabei eine Person dazubekamen
 *   (sie zaehlen auch in `skipped`).
 */
async function importToLocal(database, userId, { ics, url, color, localCalendarId = null, assigneeIds = [], assertStillAllowed = () => {} } = {}) {
  let rawEvents;
  if (typeof ics === 'string' && ics.trim()) {
    rawEvents = withinIcsLimits(() => parseICS(ics, { maxEntries: MAX_ICS_ENTRIES }));
  } else if (typeof url === 'string' && url.trim()) {
    const result = await fetchAndParse(url, null, null);
    rawEvents = result.events || [];
  } else {
    throw new Error('Either an ICS file or a URL is required.');
  }
  // Die Gates der Route (Modulrecht) gelten nach dem Laden des Feeds (#2947).
  assertStillAllowed();
  const calendarCheck = validateCalendarId(database, localCalendarId);
  // Der Kalender wurde waehrend des Ladens geloescht (#2947): dieselbe 400 wie
  // davor, mit dem Grund nur fuer "gibt es nicht mehr" - wie die Route.
  if (calendarCheck.error) {
    throw new ImportRefusedAfterFeed(calendarCheck.error,
      calendarCheck.reason === 'calendar_selected_calendar_not_found' ? calendarCheck.reason : undefined);
  }
  // Ebenso die Personen (#2947): die Route hat sie vor dem Laden des Feeds
  // geprueft; wer seitdem aus dem Haushalt fiel, bekommt keinen Termin.
  if (assigneeIds?.length) {
    const assigneeCheck = validateAssigneeIds(database, { assignee_user_ids: assigneeIds }, {
      listField: 'assignee_user_ids', singleField: 'assignee_user_id',
    });
    if ('error' in assigneeCheck && assigneeCheck.error) throw new ImportRefusedAfterFeed(assigneeCheck.error, assigneeCheck.reason);
  }
  // RECURRENCE-ID-Overrides zusammenführen: Master behält die Serie, geänderte
  // Einzel-Vorkommen werden eigenständige Termine statt die Serie zu killen (#549).
  rawEvents = normalizeRecurrenceOverrides(rawEvents);

  // Die Farbe des Formulars ist nur dann eine Eigenfarbe, wenn sie von der des
  // Zielkalenders abweicht (#2303). Bis dahin stand hier `color || '#007AFF'`
  // mit der Begruendung, ein Import habe keinen Kalender, von dem er erben
  // koennte - seit es lokale Kalender gibt, hat er einen, und die kopierte
  // Farbe hielt ihn bei jedem Umfaerben auf der alten fest. Eine COLOR aus der
  // Datei selbst bleibt wie im Abo-Sync (#891) die Farbe dieses Termins.
  const { color: fallbackColor, chosen: fallbackChosen } = importedEventColor(database, localCalendarId, color);
  // `series_authored = 1`: die Termine gehoeren nach dem Import dem Nutzer und
  // sind lokale Zeilen wie jede hier angelegte - so hat sie der ausgehende Weg
  // schon behandelt, als er noch `external_source` las (#1935).
  const insert = database.prepare(`
    INSERT INTO calendar_events
      (title, description, start_datetime, end_datetime, all_day, location,
       color, external_calendar_id, external_source, subscription_id,
       recurrence_rule, tzid, user_modified, created_by, local_calendar_id, series_authored, color_modified)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', NULL, ?, ?, 0, ?, ?, 1, ?)
  `);
  const existsStmt = database.prepare(`
    SELECT 1 FROM calendar_events e
    WHERE e.created_by = ? AND e.subscription_id IS NULL AND e.external_calendar_id = ?
      AND ${localCalendarIdSql()} = ?
    LIMIT 1
  `);

  // Mit Personen: der Termin derselben Person mit derselben UID, in jedem
  // lokalen Kalender. Die aelteste Zeile, falls ein frueherer Lauf ohne Personen
  // ihn in zwei Kalender gelegt hat.
  //
  // NUR EIN FRUEHERER IMPORT, NIE EIN GESPIEGELTER TERMIN (Review zu #1940):
  // ein aus CalDAV, iCloud oder Google eingelesener Termin traegt dieselbe Art
  // UID in `external_calendar_id`, gehoert dem Konto, das den Sync betreibt, und
  // hat keine `subscription_id` - ohne `external_source = 'local'` haette der
  // Import an ihm Zuweisung, Erinnerungen und Anhangrechte geaendert.
  const existingAnyCalendar = database.prepare(`
    SELECT e.id, e.assigned_to FROM calendar_events e
    WHERE e.created_by = ? AND e.subscription_id IS NULL AND e.external_source = 'local'
      AND e.external_calendar_id = ?
    ORDER BY e.id LIMIT 1
  `);
  const assigneesOf = database.prepare('SELECT user_id FROM event_assignments WHERE event_id = ? ORDER BY user_id');
  const setPrimary = database.prepare('UPDATE calendar_events SET assigned_to = ? WHERE id = ? AND assigned_to IS NULL');
  const people = [...new Set((assigneeIds ?? []).map(Number))];
  const nowKey = remindAtCompareKey(new Date());

  // Die Personen zu einem schon vorhandenen Termin dazu. Ueber
  // setEventAssignments(), die eine Schreibstelle der Zuweisung: sie gibt der
  // neuen Person die Erinnerungen des Anlegers und gleicht die Freigabe eines
  // Anhangs an - nur dazu, nie enger (#1358). Vergangene geerbte Erinnerungen
  // gelten als verworfen wie beim Nachtragen (#1154).
  // @returns {boolean} true, wenn mindestens eine Person dazukam
  const addPeople = (eventId, primary) => {
    const before = assigneesOf.all(eventId).map((r) => Number(r.user_id));
    const added = people.filter((id) => !before.includes(id));
    if (primary == null) setPrimary.run(people[0], eventId);
    if (!added.length) return false;
    setEventAssignments(database, eventId, [...before, ...added], { grantAssigneesOnly: true });
    settlePastInheritedReminders(database, eventId, added, nowKey);
    return true;
  };

  let imported = 0;
  let skipped  = 0;
  let assigned = 0;
  const total  = rawEvents.length;

  withTx(database, () => {
    for (const ev of rawEvents) {
      if (!ev.dtstart) { skipped++; continue; }
      // Ein abgesagter Termin wird gar nicht erst uebernommen (#2499): ohne
      // Sync gibt es keine Wiederzusage, die ihn spaeter zurueckholte, und die
      // Kopie gehoert danach dem Nutzer - eine Absage darin waere tot.
      if (providerStatusOf(ev) === 'CANCELLED') { skipped++; continue; }
      if (ev.uid && people.length) {
        const existing = existingAnyCalendar.get(userId, ev.uid);
        if (existing) {
          skipped++;
          if (addPeople(existing.id, existing.assigned_to)) assigned++;
          continue;
        }
      } else if (ev.uid && existsStmt.get(userId, ev.uid, localCalendarId ?? defaultCalendarId(database))) {
        skipped++;
        continue;
      }
      try {
        const localRule = toLocalRRule(ev.rrule);
        // Die Zone des DTSTART bleibt an der Serie (#2306), wie bei CalDAV und
        // iCloud: ohne sie liefen die Vorkommen nach einer Umstellung auf der
        // UTC-Uhr des Starts weiter, und eine Absage traf den Nachbartag.
        // Nur an einer Serie - ein Einzeltermin hat keine Vorkommen zu halten -
        // und nur eine IANA-Zone: einen fremden Namen (Windows-Zonen) kennt
        // die Expansion nicht, der Start bleibt dann wie bisher ohne Zone.
        const tzid = localRule && !ev.allDay && isValidTimeZone(ev.tzid) ? ev.tzid : null;
        const info = insert.run(
          ev.summary, ev.description, ev.dtstart, ev.dtend,
          ev.allDay ? 1 : 0, ev.location, ev.color || fallbackColor || null,
          ev.uid || null, localRule, tzid, userId, localCalendarId,
          // Die Herkunft der Farbe (#2303): eine COLOR aus der Datei und eine
          // abweichend gewaehlte Formularfarbe sind Angaben UEBER DIESEN
          // Termin (1); nur eine Kopie der Kalenderfarbe (0) folgt dem Kalender.
          ev.color || fallbackChosen ? 1 : 0,
        );
        // EXDATE nur übernehmen, wenn die Serie erhalten blieb (localRule != null).
        // Schluessel in Format A, wo die Uhr der Zeile das Vorkommen kennt
        // (#2000, #2034 Schritt 5).
        if (localRule && Array.isArray(ev.exdates) && ev.exdates.length) {
          storeImportedExceptions(database, Number(info.lastInsertRowid), ev);
        }
        if (people.length) assignDefaultToEvent(database, Number(info.lastInsertRowid), people);
        imported++;
      } catch (err) {
        log.error(`Import UID ${ev.uid}: ${err.message}`);
        skipped++;
      }
    }
  });

  log.info(`Imported ${imported}/${total} events for user ${userId} (${skipped} skipped, ${assigned} assigned).`);
  return { imported, skipped, assigned, total };
}

/** @param {Connection} database */
async function create(database, userId, { name, url, color, shared, default_assignee_user_ids = [] }) {
  const normalizedUrl = normalizeUrl(url);
  await checkSSRF(normalizedUrl);
  // Die Zuweisung steht VOR dem ersten syncOne() in der Zeile - danach gesetzt
  // hätte sie die eben eingelesenen Termine nicht mehr erreicht (#730).
  const subId = withTx(database, () => {
    const id = Number(database.prepare(
      `INSERT INTO ics_subscriptions (name,url,color,shared,created_by)
       VALUES (?,?,?,?,?)`
    ).run(name, normalizedUrl, color, shared ? 1 : 0, userId).lastInsertRowid);
    writeDefaultAssignees(database, 'subscription', id, default_assignee_user_ids);
    return id;
  });
  const newSub = database.prepare('SELECT * FROM ics_subscriptions WHERE id = ?').get(subId);
  // Das Abo steht; ein gescheiterter erster Abruf ist eine Warnung, kein
  // Fehlschlag des Anlegens. `syncError` ist der Fehler selbst, die Route
  // macht daraus Text und Fall (#2566).
  let syncError = null;
  try { await syncOne(database, newSub, { rethrowFetch: true }); } catch (err) { syncError = err; }
  return { sub: withAssignees(database, newSub), syncError };
}

/** @param {Connection} database */
function update(database, userId, subId, fields, isAdmin) {
  const sub = database.prepare('SELECT * FROM ics_subscriptions WHERE id = ?').get(subId);
  if (!sub) return null;
  if (!isAdmin && sub.created_by !== userId) throw new Error('Not authorized.');
  const name   = fields.name   !== undefined ? fields.name   : sub.name;
  const color  = fields.color  !== undefined ? fields.color  : sub.color;
  const shared = fields.shared !== undefined ? (fields.shared ? 1 : 0) : sub.shared;
  withTx(database, () => {
    database.prepare(`UPDATE ics_subscriptions SET name = ?, color = ?, shared = ? WHERE id = ?`)
      .run(name, color, shared, subId);
    if (fields.default_assignee_user_ids !== undefined) {
      writeDefaultAssignees(database, 'subscription', subId, fields.default_assignee_user_ids);
    }
  });
  return withAssignees(database, database.prepare('SELECT * FROM ics_subscriptions WHERE id = ?').get(subId));
}

/** @param {Connection} database */
function remove(database, userId, subId, isAdmin) {
  const sub = database.prepare('SELECT * FROM ics_subscriptions WHERE id = ?').get(subId);
  if (!sub) return false;
  if (!isAdmin && sub.created_by !== userId) throw new Error('Not authorized.');
  database.prepare('DELETE FROM ics_subscriptions WHERE id = ?').run(subId);
  forgetConnection(database, connectionId('ics', subId));
  return true;
}

export { sync, getAll, getOne, create, update, remove, importToLocal, ImportRefusedAfterFeed, toLocalRRule, fetchAndParse, normalizeUrl, checkSSRF, isPrivateNetworkAllowed };
