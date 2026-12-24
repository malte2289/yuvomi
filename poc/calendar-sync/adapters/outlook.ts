/** Outlook: send only, so it has no `read` and keeps its state in outlook_event_links. */
import { __test } from '../../../server/services/outlook-calendar.js';
import { householdTimeZone } from '../../../server/utils/timezone.js';
import { contentKey } from '../state.ts';
import type { Adapter, Connection, Db, Job, Outbox, Row } from '../types.ts';
import type { Fetch } from './ics.ts';

const { collectCandidates, contentHash, localEventToGraph } = __test as any;

const payloadOf = (db: Db, row: Row): Row => localEventToGraph(row, JSON.parse(row.assignee_names_json ?? '[]'), householdTimeZone(db));

function outlookAdapter(db: Db, account: Row, send: Fetch): Adapter {
  const graph = async (method: string, path: string, body: Row | null, signal: AbortSignal): Promise<any> => {
    const answer = await send(`https://graph.microsoft.com/v1.0${path}`, {
      method, signal, headers: { Authorization: `Bearer ${account.access_token}`, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!answer.ok) throw Object.assign(new Error(`HTTP ${answer.status}`), { status: answer.status });
    return answer.status === 204 ? null : answer.json();
  };
  return {
    async calendars(signal) {
      const { value } = await graph('GET', '/me/calendars', null, signal);
      return value.map((item: Row) => ({ id: item.id, name: item.name, color: null }));
    },
    write: {
      idFor: () => null,
      async create(calendarId, row, key, signal) {
        // Graph recognises a repeated transactionId and answers with the event it already has.
        const created = await graph('POST', `/me/calendars/${encodeURIComponent(calendarId)}/events`,
          { ...payloadOf(db, row), transactionId: key }, signal);
        return { id: created.id, calendarId, version: created.changeKey };
      },
      async update(ref, row, signal) {
        const cleared = { location: { displayName: '' }, recurrence: null, isAllDay: false };
        const updated = await graph('PATCH', `/me/events/${encodeURIComponent(ref.id)}`, { ...cleared, ...payloadOf(db, row) }, signal);
        return { ...ref, version: updated.changeKey };
      },
      async remove(ref, signal) {
        await graph('DELETE', `/me/events/${encodeURIComponent(ref.id)}`, null, signal);
      },
    },
  };
}

/** Same outbox contract as rowOutbox, over the link table Outlook already has. */
function linkOutbox(account: Row): Outbox {
  return {
    jobs(db) {
      const wanted: Map<number, { event: Row; calendarId: string }> = collectCandidates(db, account);
      const links: Row[] = db.prepare('SELECT * FROM outlook_event_links WHERE account_id = ?').all(account.id);
      const refOf = (link: Row) => ({ id: link.outlook_event_id, calendarId: link.outlook_calendar_id });
      const jobs = links.filter((link) => !wanted.has(link.event_id)).map((link): Job => ({
        kind: 'delete', key: `delete:${link.outlook_event_id}`, calendarId: link.outlook_calendar_id, eventId: link.event_id, row: null, ref: refOf(link),
      }));
      for (const [eventId, { event, calendarId }] of wanted) {
        const link = links.find((candidate) => candidate.event_id === eventId);
        const hash = contentHash(payloadOf(db, event), link?.outlook_calendar_id ?? calendarId);
        if (link?.content_hash === hash) continue;
        const kind = link ? 'update' : 'create';
        jobs.push({
          kind, key: `${kind}:${eventId}:${contentKey(hash)}`, eventId, row: event,
          calendarId: link?.outlook_calendar_id ?? calendarId, ref: link ? refOf(link) : null,
        });
      }
      return jobs;
    },
    settle(db, job, ref) {
      if (job.kind === 'delete') {
        db.prepare('DELETE FROM outlook_event_links WHERE event_id = ? AND account_id = ?').run(job.eventId, account.id);
        return;
      }
      db.prepare(`
        INSERT OR REPLACE INTO outlook_event_links
          (event_id, account_id, outlook_calendar_id, outlook_event_id, content_hash, outlook_change_key, last_pushed_at)
        VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      `).run(job.eventId, account.id, ref!.calendarId, ref!.id, contentHash(payloadOf(db, job.row!), ref!.calendarId), ref!.version ?? null);
    },
  };
}

export function outlookConnections(db: Db, send: Fetch): Connection[] {
  return db.prepare('SELECT * FROM outlook_accounts WHERE needs_reauth = 0 ORDER BY id').all().map((account: Row): Connection => ({
    id: `outlook:${account.id}`, source: 'outlook', accountId: account.id, subscriptionId: null,
    adapter: outlookAdapter(db, account, send), outbox: linkOutbox(account),
    selected: () => [], calendarRef: () => null,
    active: () => !!db.prepare('SELECT 1 FROM outlook_accounts WHERE id = ? AND needs_reauth = 0').get(account.id),
  }));
}
