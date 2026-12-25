/**
 * Module: calendar sync, Outlook accounts
 * Purpose: only sends. Yuvomi is the source: events stay local, and what was changed or
 *          deleted in Outlook is set back. outlook_event_links knows where each copy is;
 *          a link whose event no longer belongs there stands for a deletion.
 *
 * Creating is safe to repeat: a random key is written down before the request and sent
 * along as `transactionId`. If the answer is lost, the next run looks for that key in the
 * calendar and takes over the event it finds.
 */
import crypto from 'node:crypto';
import { createLogger } from '../../../logger.js';
import { withTx } from '../../../db/tx.ts';
import { isNetworkFailure } from '../../../utils/caldav-client.js';
import { withLimit } from '../../../utils/request-limit.ts';
import { householdTimeZone } from '../../../utils/timezone.js';
import { ensureAccessToken, GRAPH_BASE, graphJson, graphRequest } from '../../outlook-calendar/client.js';
import { assertSyncTargetsSafe, collectCandidates, contentHash, localEventToGraph } from '../../outlook-calendar/events.js';
import { DisconnectedError, endsRun, REQUEST_LIMIT } from '../run.ts';
import { sendNewEvents } from '../send.ts';
import { clearRefusals, connectionId } from '../state.ts';
import type { Conn, Connection, RefusalStop, Row, Run, Session, SyncOptions } from '../types.ts';

const log = createLogger('Outlook');
const PAUSE_EVERY = 50;

/** Graph leaves out what a PATCH does not name, so an emptied field has to be named. */
const EMPTY = { location: { displayName: '' }, isAllDay: false, recurrence: null };

export interface Counts { synced: number; pushed: number; updated: number; deleted: number }

/** The events of one calendar as Outlook has them. */
interface Listing { changeKeys: Map<string, string | null>; byAttempt: Map<string, Row> }

type Fetch = (url: string, init: Row) => Promise<Row>;

const path = (id: string): string => `/me/events/${encodeURIComponent(id)}`;

/** Refused as a whole: the next event would get the same answer. */
const concernsAccount = (err: unknown): boolean => isNetworkFailure(err) || [401, 429, 503, 504].includes((err as { status?: number }).status ?? 0);

/** The body counts towards the limit too. */
const within = (request: Run['request'], fetchImpl: Fetch): Fetch => (url, init) => request(async () => {
  const answer = await fetchImpl(url, init);
  const data = await answer.json().catch(() => ({}));
  return { ok: answer.ok, status: answer.status, headers: answer.headers, json: async () => data };
});

export function outlookConnection(conn: Conn, account: Row, counts: Counts, fetchImpl: Fetch, { limit = REQUEST_LIMIT }: SyncOptions = {}): Connection {
  const accountId: number = account.id;
  const id = connectionId('outlook', accountId);
  const read = conn.prepare('SELECT * FROM outlook_accounts WHERE id = ?');
  const active = (): boolean => !!read.get(accountId);
  return {
    id, name: 'Outlook', active,
    async openSession(run) {
      try {
        // Visibility and write access may have changed since the account was set up.
        assertSyncTargetsSafe(conn, account);
      } catch (err) {
        // Nothing is sent, but the server is not to blame, so the schedule goes on.
        run.problem(null, err as Error);
        return { readsChanges: false, calendars: [] };
      }
      const token: string = await ensureAccessToken(conn, account, within(run.request, fetchImpl) as never);
      return createSession(run, token);
    },
    report(error) {
      // A connection that has to be renewed already says so itself.
      conn.prepare('UPDATE outlook_accounts SET last_error = ? WHERE id = ? AND needs_reauth = 0').run(error, accountId);
    },
  };

  async function createSession(run: Run, token: string): Promise<Session> {
    const watched = within(run.request, fetchImpl) as never;
    // A create has to see its answer even if the account went away meanwhile, to remove the copy.
    const unwatched = within((call) => withLimit(limit, call), fetchImpl) as never;

    const links = conn.prepare('SELECT * FROM outlook_event_links WHERE account_id = ?').all(accountId) as Row[];
    const attempts = conn.prepare('SELECT * FROM outlook_pending_creates WHERE account_id = ?').all(accountId) as Row[];
    const listings = new Map<string, Listing | null>();
    for (const calendarId of new Set([...links, ...attempts].map((row) => row.outlook_calendar_id as string))) {
      listings.set(calendarId, await listEvents(calendarId));
    }
    resolveAttempts();
    return {
      readsChanges: false, calendars: [],
      sendChanges: removeUnwanted,
      sendNew: (stop) => sendNewEvents(port(stop)),
      finish() {
        conn.prepare('UPDATE outlook_accounts SET last_sync = ? WHERE id = ?').run(new Date().toISOString(), accountId);
        counts.synced++;
      },
    };

    async function listEvents(calendarId: string): Promise<Listing | null> {
      const listing: Listing = { changeKeys: new Map(), byAttempt: new Map() };
      let next: string | null = `/me/calendars/${encodeURIComponent(calendarId)}/events?$select=id,changeKey,transactionId&$top=500`;
      try {
        while (next) {
          const data = await graphJson(next, token, {}, watched) as Row;
          for (const event of data.value || []) {
            listing.changeKeys.set(event.id, event.changeKey ?? null);
            if (event.transactionId) listing.byAttempt.set(event.transactionId, event);
          }
          next = data['@odata.nextLink'] ? data['@odata.nextLink'].replace(GRAPH_BASE, '') : null;
        }
        return listing;
      } catch (err) {
        if (endsRun(err) || isNetworkFailure(err)) throw err;
        log.warn(`Drift check failed for calendar ${calendarId}:`, (err as Error).message);
        return null;
      }
    }

    /** Takes over what an earlier run created without getting the answer. */
    function resolveAttempts(): void {
      const forget = conn.prepare('DELETE FROM outlook_pending_creates WHERE event_id = ? AND account_id = ?');
      for (const attempt of attempts) {
        const listing = listings.get(attempt.outlook_calendar_id);
        const found = listing?.byAttempt.get(attempt.transaction_id);
        // No content hash: what was sent is not known, so the event is written once more.
        if (found) link(attempt.event_id, attempt.outlook_calendar_id, found, '');
        else if (listing) forget.run(attempt.event_id, accountId);
      }
    }

    function link(eventId: number, calendarId: string, event: Row, hash: string): void {
      withTx(conn, () => {
        conn.prepare(`
          INSERT INTO outlook_event_links
            (event_id, account_id, outlook_calendar_id, outlook_event_id, content_hash, outlook_change_key, last_pushed_at, last_error)
          VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'), NULL)
          ON CONFLICT(event_id, account_id) DO UPDATE SET
            outlook_calendar_id = excluded.outlook_calendar_id, outlook_event_id = excluded.outlook_event_id,
            content_hash = excluded.content_hash, outlook_change_key = excluded.outlook_change_key,
            last_pushed_at = excluded.last_pushed_at, last_error = NULL
        `).run(eventId, accountId, calendarId, event.id, hash, event.changeKey ?? null);
        conn.prepare('DELETE FROM outlook_pending_creates WHERE event_id = ? AND account_id = ?').run(eventId, accountId);
      });
    }

    function linkFailed(eventId: number, err: Error): void {
      conn.prepare('UPDATE outlook_event_links SET last_error = ? WHERE event_id = ? AND account_id = ?').run(err.message, eventId, accountId);
    }

    /** Already gone counts as removed. */
    async function removeCopy(outlookId: string, fetcher = watched): Promise<void> {
      const answer = await graphRequest(path(outlookId), token, { method: 'DELETE' }, fetcher);
      if (!answer.ok && answer.status !== 404) throw Object.assign(new Error(`HTTP ${answer.status}`), { status: answer.status });
    }

    /** Copies whose event was deleted, became private or has no target here any more. */
    async function removeUnwanted(stop: RefusalStop): Promise<number> {
      let removed = 0;
      const wanted = collectCandidates(conn, read.get(accountId) as Row) as Map<number, unknown>;
      const current = conn.prepare('SELECT * FROM outlook_event_links WHERE account_id = ?').all(accountId) as Row[];
      for (const row of current.filter(({ event_id: eventId }) => !wanted.has(eventId))) {
        if (stop.blocks()) break;
        try {
          const listing = listings.get(row.outlook_calendar_id);
          if (!listing || listing.changeKeys.has(row.outlook_event_id)) await removeCopy(row.outlook_event_id);
          conn.prepare('DELETE FROM outlook_event_links WHERE event_id = ? AND account_id = ?').run(row.event_id, accountId);
          clearRefusals(conn, id, row.event_id);
          counts.deleted++;
          removed++;
        } catch (err) {
          if (endsRun(err)) throw err;
          log.error(`Failed to delete Outlook event for local event ${row.event_id}:`, (err as Error).message);
          linkFailed(row.event_id, err as Error);
          giveUpIfGeneral(err as Error, stop);
        }
      }
      return removed;
    }

    function giveUpIfGeneral(err: Error, stop: RefusalStop): boolean {
      if (!concernsAccount(err)) return false;
      stop.trip(err);
      return true;
    }

    function port(stop: RefusalStop) {
      let looked = 0;
      return {
        conn, connection: id,
        /** Account, event and target as they are now: each write before this one was a pause. */
        waiting(eventId?: number): Row[] {
          const now = read.get(accountId) as Row | undefined;
          const found = now ? collectCandidates(conn, now, (eventId ?? null) as never) as Map<number, { event: Row; calendarId: string }> : new Map();
          return [...found.values()].map(({ event, calendarId }) => ({ ...event, calendarId }));
        },
        async targetOf(event: Row): Promise<{ calendarId: string; body: Row; hash: string } | null> {
          if (stop.blocks()) return null;
          if (++looked % PAUSE_EVERY === 0) await run.letOthersRun();
          const { calendarId } = event;
          const calendar = conn.prepare(`
            SELECT can_edit FROM outlook_calendar_selection WHERE account_id = ? AND calendar_id = ? AND enabled = 1
          `).get(accountId, calendarId) as Row | undefined;
          if (calendar?.can_edit !== 1) {
            log.warn(`Target calendar ${calendar ? 'is read-only' : `not enabled for account ${accountId}`}, skipping event ${event.id}.`);
            return null;
          }
          const body = localEventToGraph(event, JSON.parse(event.assignee_names_json ?? '[]'), householdTimeZone(conn)) as Row;
          return { calendarId, body, hash: contentHash(body, calendarId) };
        },
        async createThere(event: Row, { calendarId, body, hash }: { calendarId: string; body: Row; hash: string }): Promise<boolean> {
          const known = conn.prepare('SELECT * FROM outlook_event_links WHERE event_id = ? AND account_id = ?').get(event.id, accountId) as Row | undefined;
          if (!known) {
            await createCopy(event.id, calendarId, body, hash);
            counts.pushed++;
            return true;
          }
          const listing = listings.get(known.outlook_calendar_id);
          const moved = known.outlook_calendar_id !== calendarId;
          const missing = !!listing && !listing.changeKeys.has(known.outlook_event_id);
          // A link without a change key is from before they were kept, and is written once.
          const drifted = !!listing && (!known.outlook_change_key || listing.changeKeys.get(known.outlook_event_id) !== known.outlook_change_key);
          if (!moved && !missing && !drifted && known.content_hash === hash) return false;

          if (moved) await removeCopy(known.outlook_event_id);
          if (moved || missing || !await updateCopy(event.id, known, calendarId, body, hash)) {
            await createCopy(event.id, calendarId, body, hash);
          }
          counts.updated++;
          return true;
        },
        failed(event: Row, _target: unknown, err: Error): boolean {
          log.error(`Push failed for event ${event.id} (account ${accountId}):`, err.message);
          linkFailed(event.id, err);
          return giveUpIfGeneral(err, stop);
        },
      };
    }

    /** @returns false if the event no longer exists there */
    async function updateCopy(eventId: number, known: Row, calendarId: string, body: Row, hash: string): Promise<boolean> {
      try {
        const answer = await graphJson(path(known.outlook_event_id), token, { method: 'PATCH', body: { ...EMPTY, ...body } }, watched) as Row;
        link(eventId, calendarId, { id: known.outlook_event_id, changeKey: answer.changeKey }, hash);
        return true;
      } catch (err) {
        if ((err as { status?: number }).status !== 404) throw err;
        return false;
      }
    }

    async function createCopy(eventId: number, calendarId: string, body: Row, hash: string): Promise<void> {
      run.check();
      const pending = conn.prepare('SELECT * FROM outlook_pending_creates WHERE event_id = ? AND account_id = ?').get(eventId, accountId) as Row | undefined;
      const transactionId: string = pending?.outlook_calendar_id === calendarId ? pending.transaction_id : crypto.randomUUID();
      conn.prepare('INSERT OR REPLACE INTO outlook_pending_creates (event_id, account_id, outlook_calendar_id, transaction_id) VALUES (?, ?, ?, ?)')
        .run(eventId, accountId, calendarId, transactionId);
      const created = await graphJson(
        `/me/calendars/${encodeURIComponent(calendarId)}/events`, token, { method: 'POST', body: { ...body, transactionId } }, unwatched,
      ) as Row;
      if (active()) { link(eventId, calendarId, created, hash); return; }
      // The account was removed meanwhile (#2943). No link can be kept for it, so nobody else would remove the copy.
      try {
        await removeCopy(created.id, unwatched);
      } catch (err) {
        log.warn(`Account ${accountId} was deleted during the sync; removing the Outlook copy of event ${eventId} failed:`, (err as Error).message);
      }
      throw new DisconnectedError();
    }
  }
}

