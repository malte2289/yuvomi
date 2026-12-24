/** Shared: sends what waits in the outbox, for any provider that accepts changes. */
import { MAX_OUTBOUND_ATTEMPTS, outboundErrorStatus } from '../../server/services/calendar-outbound/index.js';
import { isNetworkFailure } from '../../server/utils/caldav-client.js';
import { ownUid } from '../../server/utils/own-uid.js';
import { attemptsOf, clearAttempts, recordAttempt } from './state.ts';
import { pause } from './store.ts';
import type { Connection, Db, Job, Ref } from './types.ts';

export type Step = <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

/** Calls `sent` per confirmed job and `problem` per failed one. A refusal by the whole server is thrown. */
export async function sendChanges(
  db: Db, connection: Connection, step: Step, sent: () => void, problem: (message: string) => void,
): Promise<void> {
  const { write } = connection.adapter;
  const { outbox } = connection;
  if (!write || !outbox) return;

  for (const job of outbox.jobs(db)) {
    const { attempts, refused } = attemptsOf(db, connection, job);
    if (refused) continue;
    await pause();
    try {
      let ref: Ref | null = job.ref;
      try {
        ref = await step((signal) => {
          if (job.kind === 'create') return write.create(job.calendarId, job.row!, ownUid('event', job.eventId, db), signal);
          if (job.kind === 'update') return write.update(job.ref!, job.row!, signal);
          return write.remove(job.ref!, signal).then(() => null);
        });
      } catch (err) {
        // Already gone at the provider: that is what a deletion wanted, and an edit has nothing left to change.
        const gone = [404, 410].includes(Number(outboundErrorStatus(err)));
        if (!gone || job.kind === 'create') throw err;
      }
      outbox.settle(db, job, ref);
      clearAttempts(db, connection, job);
      sent();
    } catch (err) {
      if (concernsEverything(err)) throw err;
      const message = `${job.kind} of ${describe(job)} failed: ${(err as Error).message}`;
      const giveUp = outboundErrorStatus(err) === 400 || attempts + 1 >= MAX_OUTBOUND_ATTEMPTS;
      recordAttempt(db, connection, job, attempts + 1, message, giveUp);
      problem(message);
    }
  }
}

/** Password, rate limit, server down or silent: says nothing about this one event. */
function concernsEverything(err: any): boolean {
  if (err?.name === 'TimeoutError' || err?.name === 'Disconnected') return true;
  const status = Number(outboundErrorStatus(err));
  return status ? status === 401 || status === 429 || status >= 500 : isNetworkFailure(err);
}

const describe = (job: Job): string => (job.row?.title ? `"${job.row.title}"` : 'an event');
