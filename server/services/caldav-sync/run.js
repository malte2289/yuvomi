// --------------------------------------------------------
// CalDAV am gemeinsamen Ablauf: jedes Konto ist eine Verbindung
// (calendar-sync/adapters/dav.ts). Hier steht, was nur für CalDAV gilt:
// Konten, Kalenderauswahl und der Status.
// Überblick und Schichtung: server/services/caldav-sync.js.
// --------------------------------------------------------

import { createLogger } from '../../logger.js';
import { runSerializedDb } from '../../utils/sync-lock.js';
import { createCalDAVClient, supportsComponent, withAccountOrigin } from '../../utils/caldav-client.js';
import { calendarDisplayName } from '../../utils/calendar-meta.js';
import { davConnection, flushDav } from '../calendar-sync/adapters/dav.ts';
import { syncConnection } from '../calendar-sync/run.ts';
import { connectionError, connectionId } from '../calendar-sync/state.ts';
import * as outbound from '../calendar-outbound/index.js';
import { upsertExternalCalendar } from '../external-calendars.js';
import { getAllAccounts } from './accounts.js';
import { legacyColorHealer } from './legacy.js';
import {
  buildCalDAVICS, selectionOf, reportWaitingDeletions, localUploadsOf, rememberCalendarWritability,
} from './uploads.js';

const log = createLogger('CalDAV');

/** @typedef {import('../calendar-sync/types.ts').Conn} Conn */
/** @typedef {import('../calendar-sync/types.ts').Row} Row */

/**
 * Die Adressen, an die Anfragen dieses Kontos gehen dürfen.
 * @param {Conn} conn
 * @param {Row} account
 * @returns {string[]}
 */
function accountUrls(conn, account) {
  return [
    account.caldav_url,
    ...conn.prepare('SELECT calendar_url FROM caldav_calendar_selection WHERE account_id = ?').all(account.id)
      .map((/** @type {any} */ row) => row.calendar_url),
  ];
}

/**
 * Die Kalender dieses Laufs: eingeschaltet und auf dem Server vorhanden.
 * @param {Conn} conn
 * @param {Row} account
 * @param {Row[]} selected
 * @param {Row[]} listed
 * @param {import('../calendar-sync/types.ts').Run} run
 */
function selectCalendars(conn, account, selected, listed, run) {
  if (listed.length === 0) {
    if (selected.length === 0) {
      reportWaitingDeletions(conn, account);
    } else {
      // Eine unvollständige Antwort, kein leeres Konto: abgeschaltet würde sonst alles.
      run.problem(null, new Error(`The server listed no calendars, but ${selected.length} are selected.`));
    }
    return null;
  }
  // Ein Auftrag für einen Kalender, den es nicht mehr gibt, hat kein Ziel (#1884).
  outbound.dropDeletionsOfMissingCalendars(conn, 'caldav', { accountId: account.id, listedUrls: listed.map((cal) => cal.url) });
  if (selected.length === 0) {
    reportWaitingDeletions(conn, account);
    return null;
  }
  rememberCalendarWritability(conn, account.id, listed);

  const disable = conn.prepare('UPDATE caldav_calendar_selection SET enabled = 0 WHERE account_id = ? AND calendar_url = ?');
  return selected.flatMap(({ calendar_url: url, calendar_name: name, calendar_color: color }) => {
    const server = listed.find((cal) => cal.url === url);
    if (server && supportsComponent(server, 'VEVENT')) {
      return [{ url, name, server, refId: () => upsertExternalCalendar(conn, 'caldav', url, name, color) }];
    }
    log.warn(server ? `Calendar ${name} does not accept events, disabling.` : `Calendar ${url} not found on server, disabling.`);
    disable.run(account.id, url);
    return [];
  });
}

/**
 * @param {Conn} conn
 * @param {Row} account
 * @param {{ createClient?: Function, onFinished?: (result: { seen: number, changed: number }) => void }} [options]
 * @returns {import('../calendar-sync/adapters/dav.ts').DavProfile}
 */
function caldavProfile(conn, account, { createClient = createCalDAVClient, onFinished = () => {} } = {}) {
  const selection = conn.prepare(`
    SELECT calendar_url, calendar_name, calendar_color FROM caldav_calendar_selection WHERE account_id = ? AND enabled = 1
  `);
  const known = conn.prepare('SELECT 1 FROM caldav_calendar_selection WHERE account_id = ? AND calendar_url = ?');
  const current = conn.prepare('SELECT 1 FROM caldav_accounts WHERE id = ? AND caldav_url = ? AND username = ?');
  const calendarOf = conn.prepare("SELECT external_id FROM external_calendars WHERE id = ? AND source = 'caldav'");
  const owner = /** @type {any} */ (conn.prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1').get());
  /** @returns {Row[]} */
  const selected = () => /** @type {Row[]} */ (selection.all(account.id));

  return {
    conn, source: 'caldav', accountId: account.id, name: account.name, log, createdBy: owner?.id ?? 1,
    active: () => !!current.get(account.id, account.caldav_url, account.username),
    connect: async () => withAccountOrigin(await createClient(account), accountUrls(conn, account)),
    worthListing() {
      // Ohne Auswahl nur noch, um Löschungen für verschwundene Kalender abzuräumen.
      return selected().length > 0
        || outbound.pendingDeletions(conn, 'caldav', { accountId: account.id }).some((/** @type {Row} */ row) => row.calendar_external_id);
    },
    select: (listed, run) => selectCalendars(conn, account, selected(), listed, run),
    isSelected: selectionOf(conn, account.id),
    awaitsDeletion: () => outbound.pendingDeletionGuard(conn, 'caldav', { accountId: account.id }),
    waiting: (eventId) => localUploadsOf(conn, account.id, /** @type {any} */ (eventId ?? null)),
    goesTo: (event, calendarUrl) => event.target_caldav_calendar_url === calendarUrl,
    uploadTarget(event, listed) {
      const url = event.target_caldav_calendar_url;
      const server = listed.find((cal) => cal.url === url);
      if (server) return { server, url, refId: () => upsertExternalCalendar(conn, 'caldav', url, calendarDisplayName(server.displayName, /** @type {any} */ (url)), null) };
      log.warn(`Target calendar ${url} not found, skipping event ${event.id}.`);
      return null;
    },
    buildIcs: (event, zone) => buildCalDAVICS(conn, event, zone),
    calendarOf(event) {
      const url = /** @type {any} */ (calendarOf.get(event.calendar_ref_id))?.external_id || event.target_caldav_calendar_url;
      return url && known.get(account.id, url) ? url : null;
    },
    colors: (listed) => legacyColorHealer(conn, account.id, listed),
    finished({ seen, changed, removed }) {
      conn.prepare('UPDATE caldav_accounts SET last_sync = ? WHERE id = ?').run(new Date().toISOString(), account.id);
      reportWaitingDeletions(conn, account);
      log.debug(`Account ${account.id} sync complete: ${seen} events seen, ${changed} changed${removed > 0 ? ` (${removed} deleted)` : ''}.`);
      onFinished({ seen, changed });
    },
  };
}

/**
 * Gleicht alle Konten ab, in fester Reihenfolge: führen zwei Konten denselben
 * Kalender, entscheidet sie, wem ein Termin gehört. Ein stummer Server hält die
 * anderen höchstens bis zum Zeitlimit auf, und ein Konto, das scheitert, steht
 * mit seinem Fehler im Status.
 *
 * @param {{ createClient?: Function } & import('../calendar-sync/types.ts').SyncOptions} [opts]
 */
export async function sync({ createClient, ...options } = {}) {
  return runSerializedDb('caldav', options.scheduled ? 'scheduled' : 'sync', async (/** @type {Conn} */ conn) => {
    // Was zu keinem Konto gehört, kann niemand senden.
    outbound.dropDeletionsWithoutAccount(conn);
    outbound.ageUpdatesWithoutAccount(conn);

    const accounts = getAllAccounts(conn);
    if (accounts.length === 0) {
      log.debug('No CalDAV accounts configured.');
      return { success: true, syncedAccounts: 0, syncedEvents: 0 };
    }
    const total = { accounts: 0, seen: 0, changed: 0 };
    for (const account of accounts) {
      const profile = caldavProfile(conn, account, {
        createClient,
        onFinished({ seen, changed }) {
          total.accounts++;
          total.seen += seen;
          total.changed += changed;
        },
      });
      try {
        await syncConnection(conn, davConnection(profile), options);
      } catch (err) {
        log.error(`Sync failed for account ${account.id}:`, /** @type {Error} */ (err).message);
      }
    }

    // INFO nur bei tatsächlichen Änderungen, sonst DEBUG
    log[total.changed > 0 ? 'info' : 'debug'](`CalDAV sync complete: ${total.accounts}/${accounts.length} accounts, `
      + `${total.seen} events seen, ${total.changed} changed.`);
    return { success: true, syncedAccounts: total.accounts, syncedEvents: total.seen };
  });
}

/**
 * Sofortversuch nach einer lokalen Änderung, Konto für Konto. Wirft nie: was
 * nicht hinausgeht, bleibt für den nächsten Lauf vorgemerkt.
 *
 * @param {{ createClient?: Function } & import('../calendar-sync/types.ts').SyncOptions} [opts]
 * @returns {Promise<{ deleted: number, updated: number }>}
 */
export async function flushOutbound({ createClient, ...options } = {}) {
  return runSerializedDb('caldav', 'flush', async (/** @type {Conn} */ conn) => {
    const total = { deleted: 0, updated: 0 };
    for (const account of getAllAccounts(conn)) {
      const { deleted, updated } = await flushDav(caldavProfile(conn, account, { createClient }), options);
      total.deleted += deleted;
      total.updated += updated;
    }
    return total;
  });
}

/** @param {Conn} conn */
export function getStatus(conn) {
  const accounts = getAllAccounts(conn);
  const enabled = conn.prepare('SELECT COUNT(*) AS n FROM caldav_calendar_selection WHERE enabled = 1 AND (? IS NULL OR account_id = ?)');
  const count = (/** @type {number | null} */ id) => /** @type {any} */ (enabled.get(id, id)).n;
  return {
    accounts: accounts.map((/** @type {Row} */ account) => ({
      id: account.id,
      name: account.name,
      caldavUrl: account.caldav_url,
      username: account.username,
      lastSync: account.last_sync,
      enabledCalendars: count(account.id),
      ...connectionError(conn, connectionId('caldav', account.id)),
    })),
    totalAccounts: accounts.length,
    totalEnabledCalendars: count(null),
  };
}
