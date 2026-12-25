/**
 * Modul: Outlook Calendar Push (Microsoft Graph)
 * Zweck: One-Way-Push Yuvomi → Outlook.com für persönliche Microsoft-Konten
 *        (M365 Family / outlook.com). Multi-Account wie caldav_accounts.
 * Abhängigkeiten: server/utils/sync-lock.js, server/services/calendar-sync/ (kein SDK, plain fetch).
 *        Anfragen und Anmeldung: outlook-calendar/client.js, Termine: outlook-calendar/events.js
 *
 * Die Verbindung kommt als erster Parameter (Strang 4S, S-E3): die Routen lesen
 * sie je Anfrage einmal, der Sync-Lauf bekommt sie von runSerializedDb.
 *
 * Architektur-Entscheidung: Anders als Google/CalDAV gibt es KEINEN Handoff zu
 * external_source='outlook'. Gepushte Events bleiben dauerhaft 'local' — ohne
 * Inbound-Sync würde ein Handoff das Event nach dem ersten Push einfrieren.
 * Der Push-Zustand (Graph-Event-ID + Content-Hash) liegt in outlook_event_links;
 * verwaiste Link-Zeilen sind Tombstones für Remote-Deletes.
 */

import { runSerializedDb } from '../utils/sync-lock.js';
import { createLogger } from '../logger.js';
const log = createLogger('Outlook');

import crypto from 'node:crypto';
import { withTx } from '../db/tx.ts';
import { newNonMembers, nonMemberMessage } from './household-members.js';
import { HttpError } from '../utils/http-error.js';
import { outlookConnection } from './calendar-sync/adapters/outlook.ts';
import { syncConnection } from './calendar-sync/run.ts';
import { connectionId, forgetConnection } from './calendar-sync/state.ts';
import {
  AUTH_BASE, GRAPH_BASE, SCOPES, ReauthRequiredError, ensureAccessToken, expiryFromNow, graphJson, isConfigured, requireConfig, tokenRequest,
} from './outlook-calendar/client.js';
import {
  allDayEndToExclusive, assertSyncTargetsSafe, collectCandidates, contentHash, localEventToGraph, rruleToGraphRecurrence, toGraphDateTime,
} from './outlook-calendar/events.js';

/** @typedef {ReturnType<typeof import('../db.js').get>} Connection */

/**
 * Für Route-Handler: wirft bei fehlender Konfiguration denselben lauten Fehler
 * wie der Google-Provider (loadAuthorizedClient) — bewusst KEIN stilles
 * Leerergebnis, damit eine fehlende Konfiguration (z. B. frische Installation)
 * im Server-Log sofort auffällt. Der Intervall-Sync bleibt davon unberührt
 * (sync() kehrt ohne Konten weiterhin leise zurück).
 */
function assertConfigured() {
  requireConfig();
}

// --------------------------------------------------------
// Konten
// --------------------------------------------------------

/** @param {Connection} conn */
function getAccountById(conn, accountId) {
  return conn.prepare('SELECT * FROM outlook_accounts WHERE id = ?').get(accountId);
}

/** @param {Connection} conn */
function getAllAccounts(conn) {
  return conn.prepare('SELECT * FROM outlook_accounts').all();
}

/**
 * Whether the account exists (#2810, group 10b): the routes with an account in
 * the path ask this before the service, so an unknown account is a 404 of its
 * own instead of the plain Error the service throws for it (500, or 502
 * `remote_failed` as if the server had refused).
 * @param {Connection} conn
 * @param {number} accountId
 * @returns {boolean}
 */
function accountExists(conn, accountId) {
  return conn.prepare('SELECT 1 FROM outlook_accounts WHERE id = ?').get(accountId) !== undefined;
}

/** @param {Connection} conn */
function listAccounts(conn) {
  // Tokens bewusst NICHT zurückgeben (Muster caldav-sync.listAccounts).
  return conn.prepare(`
    SELECT id, name, email, needs_reauth, created_at, last_sync, last_error,
           auto_sync_calendar_id, owner_user_id
    FROM outlook_accounts
    ORDER BY created_at DESC
  `).all().map((acc) => ({
    id: acc.id,
    name: acc.name,
    email: acc.email,
    needsReauth: acc.needs_reauth === 1,
    createdAt: acc.created_at,
    lastSync: acc.last_sync,
    lastError: acc.last_error,
    autoSyncCalendarId: acc.auto_sync_calendar_id,
    ownerUserId: acc.owner_user_id,
  }));
}

/**
 * Partial-Update eines Kontos. Nur übergebene Felder werden geändert;
 * autoSyncCalendarId/ownerUserId akzeptieren null zum Deaktivieren.
 * Der Auto-Sync-Zielkalender muss beschreibbar sein und wird beim Setzen
 * automatisch als Push-Ziel aktiviert (enabled=1).
 * @param {Connection} conn
 */
function updateAccount(conn, accountId, { name, autoSyncCalendarId, ownerUserId } = {}) {
  const account = getAccountById(conn, accountId);
  if (!account) throw new HttpError(404, 'Outlook account not found.', { reason: 'outlook_account_not_found' });

  const updates = [];
  const values = [];
  let calendarToEnable = null;
  let proposedAutoSyncCalendarId = account.auto_sync_calendar_id;
  let proposedOwnerUserId = account.owner_user_id;

  if (name !== undefined) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new HttpError(400, 'name is required.', { reason: 'outlook_account_name_invalid' });
    updates.push('name = ?');
    values.push(trimmed);
  }

  if (autoSyncCalendarId !== undefined) {
    if (autoSyncCalendarId === null || autoSyncCalendarId === '') {
      updates.push('auto_sync_calendar_id = NULL');
      proposedAutoSyncCalendarId = null;
    } else {
      if (typeof autoSyncCalendarId !== 'string') {
        throw new HttpError(400, 'autoSyncCalendarId must be a string or null.');
      }
      const cal = conn.prepare(`
        SELECT can_edit FROM outlook_calendar_selection
        WHERE account_id = ? AND calendar_id = ?
      `).get(accountId, autoSyncCalendarId);
      if (!cal) throw new HttpError(404, 'Calendar not found for this account.', { reason: 'outlook_calendar_not_found' });
      if (cal.can_edit !== 1) throw new HttpError(400, 'Calendar is read-only.', { reason: 'outlook_calendar_read_only' });
      calendarToEnable = autoSyncCalendarId;
      proposedAutoSyncCalendarId = autoSyncCalendarId;
      updates.push('auto_sync_calendar_id = ?');
      values.push(autoSyncCalendarId);
    }
  }

  if (ownerUserId !== undefined) {
    if (ownerUserId === null || ownerUserId === '') {
      updates.push('owner_user_id = NULL');
      proposedOwnerUserId = null;
    } else {
      const userId = Number(ownerUserId);
      if (!Number.isInteger(userId) || !conn.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) {
        throw new HttpError(400, 'Unknown owner user id.', { reason: 'calendar_assignee_unknown' });
      }
      // Neu nur Haushaltsmitglieder (#1207); der gespeicherte Owner bleibt gueltig.
      const strangers = newNonMembers(conn, [userId], {
        stored: account.owner_user_id == null ? [] : [account.owner_user_id],
      });
      if (strangers.length) {
        const rejected = new Error(nonMemberMessage(strangers));
        rejected.code = 'not_household_member';
        throw rejected;
      }
      updates.push('owner_user_id = ?');
      values.push(userId);
      proposedOwnerUserId = userId;
    }
  }

  if (updates.length === 0) throw new HttpError(400, 'No fields to update.', { reason: 'outlook_no_fields_to_update' });
  values.push(accountId);
  withTx(conn, () => {
    if (calendarToEnable) {
      conn.prepare(`
        UPDATE outlook_calendar_selection SET enabled = 1
        WHERE account_id = ? AND calendar_id = ?
      `).run(accountId, calendarToEnable);
    }
    conn.prepare(`UPDATE outlook_accounts SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    if ((autoSyncCalendarId !== undefined || ownerUserId !== undefined)
        && proposedAutoSyncCalendarId && proposedOwnerUserId) {
      assertSyncTargetsSafe(conn, getAccountById(conn, accountId));
    }
  });
  return { success: true };
}

/** @param {Connection} conn */
function deleteAccount(conn, accountId) {
  const account = getAccountById(conn, accountId);
  if (!account) throw new HttpError(404, 'Outlook account not found.', { reason: 'outlook_account_not_found' });

  // Bereits gepushte Events bleiben in Outlook stehen (kein Token-Zugriff mehr
  // garantiert); Events mit diesem Ziel werden wieder rein lokal.
  conn.prepare(`
    UPDATE calendar_events
    SET target_outlook_account_id = NULL, target_outlook_calendar_id = NULL
    WHERE target_outlook_account_id = ?
  `).run(accountId);
  // CASCADE räumt outlook_calendar_selection + outlook_event_links auf.
  conn.prepare('DELETE FROM outlook_accounts WHERE id = ?').run(accountId);
  forgetConnection(conn, connectionId('outlook', accountId));

  log.info(`Deleted Outlook account ${accountId} ("${account.name}").`);
  return { success: true };
}

// --------------------------------------------------------
// OAuth (Authorization Code + Refresh, persönliche Konten)
// --------------------------------------------------------

/**
 * Auth-URL für den Redirect des Admins, mit CSRF-state in der Session.
 * prompt=select_account: mehrere Familienkonten am selben (Admin-)Browser.
 * @param {object} session - Express-Session (state wird dort gespeichert)
 * @returns {string}
 */
function getAuthUrl(session) {
  const { clientId, redirectUri } = requireConfig();
  const state = crypto.randomBytes(32).toString('hex');
  if (session) session.outlookOAuthState = state;
  const params = new URLSearchParams({
    client_id:     clientId,
    response_type: 'code',
    redirect_uri:  redirectUri,
    response_mode: 'query',
    scope:         SCOPES,
    state,
    prompt:        'select_account',
  });
  return `${AUTH_BASE}/authorize?${params.toString()}`;
}

/**
 * OAuth-Callback: Code gegen Tokens tauschen, Konto upserten (Reconnect
 * desselben Microsoft-Kontos ersetzt Tokens statt zu duplizieren) und die
 * Kalenderliste initial laden.
 * @param {Connection} conn
 * @param {string} code
 * @returns {Promise<{accountId: number}>}
 */
async function handleCallback(conn, code, fetchImpl = fetch) {
  const tokens = await tokenRequest({ grant_type: 'authorization_code', code }, fetchImpl);
  if (!tokens.refresh_token) {
    throw new Error('[Outlook] No refresh token received - check that offline_access scope is granted.');
  }

  const me = await graphJson('/me?$select=id,displayName,mail,userPrincipalName', tokens.access_token, {}, fetchImpl);
  const email = me.mail || me.userPrincipalName || null;
  const name  = me.displayName || email || 'Outlook';

  const existing = me.id
    ? conn.prepare(`
        SELECT id
        FROM outlook_accounts
        WHERE ms_user_id = ?
      `).get(me.id)
    : null;

  let accountId;
  if (existing) {
    conn.prepare(`
      UPDATE outlook_accounts
      SET email = ?, access_token = ?, refresh_token = ?, token_expiry = ?,
          needs_reauth = 0, last_error = NULL
      WHERE id = ?
    `).run(email, tokens.access_token, tokens.refresh_token, expiryFromNow(tokens.expires_in), existing.id);
    accountId = existing.id;
    forgetConnection(conn, connectionId('outlook', accountId));
    log.info(`Reconnected Outlook account ${accountId} (${email || 'unknown'}).`);
  } else {
    const result = conn.prepare(`
      INSERT INTO outlook_accounts (name, ms_user_id, email, access_token, refresh_token, token_expiry)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(name, me.id || null, email, tokens.access_token, tokens.refresh_token, expiryFromNow(tokens.expires_in));
    accountId = result.lastInsertRowid;
    log.info(`Connected Outlook account ${accountId} (${email || 'unknown'}).`);
  }

  await refreshCalendarSelection(conn, accountId, tokens.access_token, fetchImpl);
  return { accountId };
}

// --------------------------------------------------------
// Graph-HTTP-Helfer
// --------------------------------------------------------

// --------------------------------------------------------
// Kalenderauswahl
// --------------------------------------------------------

/** @param {Connection} conn */
async function refreshCalendarSelection(conn, accountId, accessToken, fetchImpl = fetch) {
  const calendars = [];
  let path = '/me/calendars?$select=id,name,hexColor,canEdit,isDefaultCalendar&$top=50';
  while (path) {
    const data = await graphJson(path, accessToken, {}, fetchImpl);
    calendars.push(...(data.value || []));
    // @odata.nextLink ist eine absolute URL — auf den Graph-Pfad reduzieren.
    path = data['@odata.nextLink'] ? data['@odata.nextLink'].replace(GRAPH_BASE, '') : null;
  }

  withTx(conn, () => {
    // enabled-Zustand bekannter Kalender überlebt den Refresh.
    const enabledMap = new Map(
      conn.prepare('SELECT calendar_id, enabled FROM outlook_calendar_selection WHERE account_id = ?')
        .all(accountId).map((r) => [r.calendar_id, r.enabled])
    );
    conn.prepare('DELETE FROM outlook_calendar_selection WHERE account_id = ?').run(accountId);
    const ins = conn.prepare(`
      INSERT INTO outlook_calendar_selection
        (account_id, calendar_id, calendar_name, calendar_color, can_edit, enabled)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const cal of calendars) {
      ins.run(
        accountId,
        cal.id,
        cal.name || 'Calendar',
        /^#[0-9a-fA-F]{6}$/.test(cal.hexColor || '') ? cal.hexColor : null,
        cal.canEdit === false ? 0 : 1,
        // Neue Kalender starten deaktiviert: der Connect-Flow soll erst zur Anlage
        // eines dedizierten Zielkalenders führen, statt alles anzubieten.
        enabledMap.get(cal.id) ?? 0
      );
    }
  });

  log.info(`Refreshed ${calendars.length} calendars for Outlook account ${accountId}.`);
  return listCalendarSelection(conn, accountId);
}

/** @param {Connection} conn */
function listCalendarSelection(conn, accountId) {
  return conn.prepare(`
    SELECT calendar_id, calendar_name, calendar_color, can_edit, enabled
    FROM outlook_calendar_selection
    WHERE account_id = ?
    ORDER BY calendar_name
  `).all(accountId).map((cal) => ({
    calendarId: cal.calendar_id,
    calendarName: cal.calendar_name,
    calendarColor: cal.calendar_color,
    canEdit: cal.can_edit === 1,
    enabled: cal.enabled === 1,
  }));
}

/** @param {Connection} conn */
async function listCalendars(conn, accountId, { refresh = false } = {}, fetchImpl = fetch) {
  const account = getAccountById(conn, accountId);
  if (!account) throw new HttpError(404, 'Outlook account not found.', { reason: 'outlook_account_not_found' });
  if (!refresh) return listCalendarSelection(conn, accountId);
  const accessToken = await ensureAccessToken(conn, account, fetchImpl);
  return refreshCalendarSelection(conn, accountId, accessToken, fetchImpl);
}

/** @param {Connection} conn */
function setCalendarEnabled(conn, accountId, calendarId, enabled) {
  withTx(conn, () => {
    const result = conn.prepare(`
      UPDATE outlook_calendar_selection SET enabled = ?
      WHERE account_id = ? AND calendar_id = ?
    `).run(enabled ? 1 : 0, accountId, calendarId);
    if (result.changes === 0) {
      throw new HttpError(404, 'Calendar not found for this account.', { reason: 'outlook_calendar_not_found' });
    }
    if (enabled) assertSyncTargetsSafe(conn, getAccountById(conn, accountId));
  });
  return { success: true };
}

// --------------------------------------------------------
// Sync (One-Way-Push)
// --------------------------------------------------------

/**
 * Bringt jedes Konto über den gemeinsamen Ablauf auf den Yuvomi-Stand
 * (calendar-sync/adapters/outlook.ts). Kein Inbound. Ein Konto-Fehler bricht
 * nur dieses Konto ab und steht in dessen Status.
 * @param {{ fetchImpl?: typeof fetch } & import('./calendar-sync/types.ts').SyncOptions} [options] - fetch injizierbar (Tests)
 */
function sync(options = {}) {
  return runSerializedDb('outlook', options.scheduled ? 'scheduled' : 'sync', (conn) => runOutlookSync(conn, options));
}

/** @param {Connection} conn */
async function runOutlookSync(conn, { fetchImpl = fetch, ...options } = {}) {
  const counts = { synced: 0, pushed: 0, updated: 0, deleted: 0 };
  const result = (success) => ({
    success, syncedAccounts: counts.synced, pushed: counts.pushed, updated: counts.updated, deleted: counts.deleted,
  });
  const accounts = getAllAccounts(conn);
  if (accounts.length === 0) {
    log.debug('No Outlook accounts configured.');
    return result(true);
  }
  if (!isConfigured()) {
    log.warn('Accounts exist but MS_CLIENT_ID/MS_CLIENT_SECRET/MS_REDIRECT_URI are not set - skipping.');
    return result(false);
  }
  for (const { id } of accounts) {
    // Neu gelesen: während die Konten davor liefen, kann dieses entfernt oder neu verbunden worden sein.
    const account = getAccountById(conn, id);
    if (!account || account.needs_reauth) {
      // Der Zustand steht in der UI ("Neu verbinden"); alle 15 min ins Log
      // gehört er nicht (No-Op-Log-Konvention, vgl. #601).
      log.debug(`Account ${id} needs reconnect or is gone, skipping.`);
      continue;
    }
    try {
      await syncConnection(conn, outlookConnection(conn, account, counts, fetchImpl, options), options);
    } catch (err) {
      log[err.superseded ? 'info' : 'error'](`Sync failed for account ${id}:`, err.message);
    }
  }
  const { synced, pushed, updated, deleted } = counts;
  // Leere Läufe bleiben unter dem Default-Log-Level (No-Op-Konvention, #601).
  log[pushed + updated + deleted > 0 ? 'info' : 'debug'](`Outlook push complete: ${synced}/${accounts.length} accounts, ${pushed} created, ${updated} updated, ${deleted} deleted.`);
  return result(true);
}

/** @param {Connection} conn */
function getStatus(conn) {
  const accounts = listAccounts(conn).map((acc) => ({
    ...acc,
    enabledCalendars: conn.prepare(
      'SELECT COUNT(*) AS count FROM outlook_calendar_selection WHERE account_id = ? AND enabled = 1'
    ).get(acc.id).count,
  }));
  return {
    configured: isConfigured(),
    accounts,
    totalAccounts: accounts.length,
  };
}

export {
  accountExists,
  getAuthUrl,
  handleCallback,
  sync,
  getStatus,
  listAccounts,
  updateAccount,
  deleteAccount,
  listCalendars,
  listCalendarSelection,
  setCalendarEnabled,
  assertConfigured,
  ReauthRequiredError,
};

export const __test = {
  rruleToGraphRecurrence,
  allDayEndToExclusive,
  toGraphDateTime,
  localEventToGraph,
  contentHash,
  collectCandidates,
  ensureAccessToken,
  refreshCalendarSelection,
  ReauthRequiredError,
};
