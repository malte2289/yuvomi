/**
 * The outbox for every provider that has its state on calendar_events: it reads
 * the columns the app already fills, so routes and dialogs stay as they are.
 */
import {
  MIRRORED_FIELDS, calendarExternalId, dropDeletion, mirroredFieldsChanged,
  pendingDeletions, pendingUpdates, queueDeletion, reloadEvent, settleOutbound,
} from '../../server/services/calendar-outbound/index.js';
import { contentKey } from './state.ts';
import type { Db, Job, Outbox, Row } from './types.ts';

interface Place {
  source: string;
  accountId?: number | null;
  /** Local events waiting for their first upload here, each with its calendar. */
  waiting(db: Db): { row: Row; calendarId: string }[];
}

const contentOf = (row: Row): unknown[] => MIRRORED_FIELDS.map((field) => row[field]);

export function rowOutbox({ source, accountId = null, waiting }: Place): Outbox {
  // The queue's defaults make TypeScript expect null here.
  const scope = { accountId } as any;
  return {
    jobs(db) {
      const deletions = pendingDeletions(db, source, scope).map((d: Row): Job => ({
        kind: 'delete', key: `delete:${d.id}`, calendarId: d.calendar_external_id, eventId: null, row: d,
        ref: { id: d.event_external_id, calendarId: d.calendar_external_id, url: d.object_url, version: d.etag },
      }));
      const updates = pendingUpdates(db, source, scope).filter((row: Row) => row.outbound_dirty).map((row: Row): Job => {
        const calendarId = calendarExternalId(db, row) ?? '';
        return {
          kind: 'update', key: `update:${row.id}:${contentKey(contentOf(row))}`, calendarId, eventId: row.id, row,
          ref: { id: row.external_calendar_id, calendarId, url: row.external_object_url },
        };
      });
      const creations = waiting(db).map(({ row, calendarId }): Job => ({
        kind: 'create', key: `create:${row.id}:${contentKey(calendarId, contentOf(row))}`, calendarId, eventId: row.id, row, ref: null,
      }));
      return [...deletions, ...updates, ...creations];
    },

    settle(db, job, ref) {
      if (job.kind === 'delete') return dropDeletion(db, job.row!.id);
      if (job.kind === 'update') return settleOutbound(db, job.row!);
      const now = reloadEvent(db, job.eventId!);
      if (now?.external_source !== 'local') {
        // Deleted here while the request was under way: take the new copy back.
        queueDeletion(db, { ...scope, source, calendarExternalId: ref!.calendarId, eventExternalId: ref!.id, objectUrl: ref!.url ?? null });
        return;
      }
      const calendarRef = db.prepare('SELECT id FROM external_calendars WHERE source = ? AND external_id = ?')
        .get(source, ref!.calendarId)?.id ?? null;
      db.prepare(`
        UPDATE calendar_events
        SET external_source = ?, external_calendar_id = ?, external_object_url = ?, calendar_ref_id = ?,
            caldav_account_id = ?, outbound_dirty = ?
        WHERE id = ?
      `).run(source, ref!.id, ref!.url ?? null, calendarRef, accountId, mirroredFieldsChanged(job.row, now) ? 1 : 0, now.id);
    },
  };
}
