// --------------------------------------------------------
// Outlook: Konfiguration, Anmeldung und Anfragen an Microsoft Graph.
// Überblick: server/services/outlook-calendar.js.
// --------------------------------------------------------

import { limitSignal } from '../../utils/request-limit.ts';

/** Im Lauf gilt dessen Zeitlimit, sonst ein eigenes. */
const requestSignal = () => limitSignal() ?? AbortSignal.timeout(60_000);

/** @typedef {ReturnType<typeof import('../../db.js').get>} Connection */

// /consumers statt /common: die Entra-App ist für "Personal Microsoft accounts
// only" registriert; so kann sich kein Organisations-Konto versehentlich anmelden.
export const AUTH_BASE  = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
export const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
// User.Read wird für GET /me (Anzeigename + E-Mail der Konto-Zeile) benötigt.
export const SCOPES = 'offline_access Calendars.ReadWrite User.Read';

/** Refresh-Token ist ungültig/abgelaufen — Konto braucht manuellen Reconnect. */
export class ReauthRequiredError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ReauthRequiredError';
  }
}

function envConfig() {
  return {
    clientId:     process.env.MS_CLIENT_ID,
    clientSecret: process.env.MS_CLIENT_SECRET,
    redirectUri:  process.env.MS_REDIRECT_URI,
  };
}

export function isConfigured() {
  const { clientId, clientSecret, redirectUri } = envConfig();
  return !!(clientId && clientSecret && redirectUri);
}

export function requireConfig() {
  if (!isConfigured()) {
    // `code`: the routes answer this own case with their sentence (Phase 0 H).
    throw Object.assign(new Error('[Outlook] MS_CLIENT_ID, MS_CLIENT_SECRET, and MS_REDIRECT_URI must be set.'), { code: 'outlook_not_configured' });
  }
  return envConfig();
}

/**
 * @param {Record<string, string>} bodyParams
 * @returns {Promise<any>}
 */
export async function tokenRequest(bodyParams, fetchImpl = fetch) {
  const { clientId, clientSecret, redirectUri } = requireConfig();
  const body = new URLSearchParams({
    client_id:     /** @type {string} */ (clientId),
    client_secret: /** @type {string} */ (clientSecret),
    redirect_uri:  /** @type {string} */ (redirectUri),
    scope:         SCOPES,
    ...bodyParams,
  });
  const res = await fetchImpl(`${AUTH_BASE}/token`, {
    signal: requestSignal(),
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = /** @type {any} */ (await res.json().catch(() => ({})));
  if (!res.ok) {
    const code = data.error || `HTTP ${res.status}`;
    // invalid_grant: Refresh-Token abgelaufen/widerrufen (MSA rotieren und
    // verfallen nach ~90 Tagen Inaktivität) → Konto braucht Reconnect.
    if (code === 'invalid_grant') {
      throw new ReauthRequiredError(data.error_description || 'invalid_grant');
    }
    throw new Error(`[Outlook] Token request failed: ${code} ${data.error_description || ''}`.trim());
  }
  return data;
}

/** @param {number | string} expiresIn */
export function expiryFromNow(expiresIn) {
  const seconds = Number(expiresIn) || 3600;
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/**
 * Gültiges Access-Token für ein Konto liefern; refresht bei Ablauf (< 5 min
 * Restlaufzeit). Persistiert IMMER das ggf. rotierte Refresh-Token.
 * Bei invalid_grant: needs_reauth=1 setzen und ReauthRequiredError werfen.
 * @param {Connection} conn
 * @param {Record<string, any>} account
 * @returns {Promise<string>} Access-Token
 */
export async function ensureAccessToken(conn, account, fetchImpl = fetch) {
  const expiry = account.token_expiry ? Date.parse(account.token_expiry) : 0;
  if (account.access_token && expiry - Date.now() > 5 * 60_000) {
    return account.access_token;
  }
  let data;
  try {
    data = await tokenRequest(
      { grant_type: 'refresh_token', refresh_token: account.refresh_token },
      fetchImpl
    );
  } catch (err) {
    if (err instanceof ReauthRequiredError) {
      conn.prepare(`
        UPDATE outlook_accounts SET needs_reauth = 1, last_error = ? WHERE id = ?
      `).run(`Reconnect required: ${err.message}`, account.id);
    }
    throw err;
  }
  conn.prepare(`
    UPDATE outlook_accounts
    SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
        token_expiry = ?, needs_reauth = 0
    WHERE id = ?
  `).run(data.access_token, data.refresh_token || null, expiryFromNow(data.expires_in), account.id);
  return data.access_token;
}

/**
 * @param {string} path
 * @param {string} accessToken
 * @param {{ method?: string, body?: Record<string, any> }} [options]
 */
export async function graphRequest(path, accessToken, { method = 'GET', body } = {}, fetchImpl = fetch) {
  const doFetch = () => fetchImpl(`${GRAPH_BASE}${path}`, {
    signal: requestSignal(),
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  let res = await doFetch();
  // Graph-Throttling: einmal Retry-After honorieren, danach gibt der Aufrufer
  // auf (der Intervall-Sync versucht es in 15 min ohnehin erneut).
  if (res.status === 429) {
    const wait = Math.min(Number(res.headers.get('retry-after')) || 5, 60);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    res = await doFetch();
  }
  return res;
}

/**
 * @param {string} path
 * @param {string} accessToken
 * @param {{ method?: string, body?: Record<string, any> }} [options]
 * @returns {Promise<any>}
 */
export async function graphJson(path, accessToken, options = {}, fetchImpl = fetch) {
  const res = await graphRequest(path, accessToken, options, fetchImpl);
  const data = /** @type {any} */ (await res.json().catch(() => ({})));
  if (!res.ok) {
    const message = data.error?.message || `HTTP ${res.status}`;
    const err = /** @type {Error & { status?: number }} */ (new Error(`[Outlook] Graph request ${options.method || 'GET'} ${path} failed: ${message}`));
    err.status = res.status;
    throw err;
  }
  return data;
}
