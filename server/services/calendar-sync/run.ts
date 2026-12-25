/**
 * Module: calendar sync, one run of one connection
 * Purpose: the same flow for every provider.
 *
 *   wait over? -> open -> (send changes) -> read and store each calendar
 *     -> (send changes) -> send new events -> record how it went
 *
 * Changes go out before or after reading, see `Session.readsChanges`. A calendar or
 * event that fails is reported and does not stop the others.
 */
import { createLogger } from '../../logger.js';
import { withLimit } from '../../utils/request-limit.ts';
import { createRefusalStop } from '../calendar-outbound/index.js';
import { isWaiting, recordRun, refusalSummary } from './state.ts';
import { storeSteps } from './store.ts';
import type { Conn, Connection, Problem, RefusalStop, Run, Session, SyncCalendar, SyncOptions } from './types.ts';

const log = createLogger('CalendarSync');

export const REQUEST_LIMIT = 60_000;

/** The account was disconnected or replaced while a run was using it. */
export class DisconnectedError extends Error {
  superseded = true;
  constructor() {
    super('The connection was removed or replaced while the run was in progress.');
    this.name = 'DisconnectedError';
  }
}

/** Ends the run instead of concerning one calendar or event. */
export const endsRun = (err: unknown): boolean => {
  const { superseded, endsRun: ends } = (err ?? {}) as { superseded?: boolean; endsRun?: boolean };
  return !!(superseded || ends);
};

/** Our own bookkeeping cannot be read. Storing events without it could bring deleted ones back. */
const isDatabaseError = (err: unknown): boolean => /^(ERR_)?SQLITE/.test(String((err as { code?: unknown } | null)?.code ?? ''));

export function createRun(connection: Pick<Connection, 'active'>, { limit }: SyncOptions = {}, problems: Problem[] = [], waiting: unknown[] = []): Run {
  const check = (): void => { if (!connection.active()) throw new DisconnectedError(); };
  return {
    check,
    async request(call, own = REQUEST_LIMIT) {
      check();
      const answer = await withLimit(limit ?? own, call);
      check();
      return answer;
    },
    async letOthersRun() {
      await new Promise((resolve) => { setImmediate(resolve); });
      check();
    },
    problem(where, err) {
      log.warn(`[${(connection as Connection).id ?? 'flush'}] ${where ? `${where}: ` : ''}${err.message}`);
      problems.push({ where, err });
    },
    waits(err) { waiting.push(err); },
  };
}

/** The stop signal of the sending loops. What trips it is the reason why changes wait. */
function refusalStop(run: Run): RefusalStop {
  const stop = createRefusalStop() as RefusalStop;
  return { ...stop, trip(err, collectionUrl) { run.waits(err); stop.trip(err, collectionUrl); } };
}

/** The client with every request going through `run.request`. */
export function limitedClient<T extends object>(client: T, run: Run, limits: Record<string, number | undefined>): T {
  const methods = Object.keys(limits).filter((name) => typeof (client as Record<string, unknown>)[name] === 'function');
  return Object.create(client, Object.fromEntries(methods.map((name) => [name, {
    value: (...args: unknown[]) => run.request(
      () => ((client as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!)(...args), limits[name],
    ),
    writable: true, enumerable: true, configurable: true,
  }]))) as T;
}

/** @returns how many events could not be stored */
async function readCalendar(run: Run, calendar: SyncCalendar): Promise<number> {
  const reading = await calendar.readEvents();
  if (!reading) return 0;
  const { place, events, wanted = () => true, abandoned, afterStoring } = reading;
  if (!wanted()) { abandoned?.(); return 0; }
  const steps = storeSteps(place, events);
  let step = steps.next();
  while (!step.done) {
    await run.letOthersRun();
    if (!wanted()) { abandoned?.(); return 0; }
    step = steps.next();
  }
  await afterStoring?.(step.value);
  return step.value.failed.length;
}

async function flow(run: Run, session: Session, stop: RefusalStop): Promise<{ reached: boolean; notSaved: number }> {
  const part = async (where: string | null, work: () => unknown): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (err) {
      if (endsRun(err) || (where && isDatabaseError(err))) throw err;
      run.problem(where, err as Error);
      return false;
    }
  };
  let sent = 0;
  const sendChanges = () => part(null, async () => { sent += await session.sendChanges?.(stop) ?? 0; });

  if (session.readsChanges) await sendChanges();
  let reached = false;
  let notSaved = 0;
  for (const calendar of session.calendars) {
    if (await part(calendar.name, async () => { notSaved += await readCalendar(run, calendar); })) reached = true;
  }
  await part(null, () => session.afterReading?.());
  if (!session.readsChanges) await sendChanges();
  if (!stop.blocks()) await part(null, async () => { sent += await session.sendNew?.(stop) ?? 0; });
  // Without a calendar to read, only sending shows whether the provider is there.
  if (!session.calendars.length) reached = sent > 0 || !stop.blocks();
  return { reached, notSaved };
}

export interface SyncResult { ran: boolean; reached: boolean; problems: Problem[] }

/** Throws only what ended the run; everything else is in `problems`. */
export async function syncConnection(conn: Conn, connection: Connection, options: SyncOptions = {}): Promise<SyncResult> {
  const { id } = connection;
  const now = options.now ?? Date.now();
  if (options.scheduled && isWaiting(conn, id, now)) {
    log.debug(`[${id}] Waiting after earlier failures.`);
    return { ran: false, reached: false, problems: [] };
  }
  const problems: Problem[] = [];
  const waiting: unknown[] = [];
  const run = createRun(connection, options, problems, waiting);
  const textOf = (err: Problem['err']): string => err.shown ?? err.message;
  const record = (reached: boolean, { last, notSaved = 0 }: { last?: Error; notSaved?: number } = {}): void => {
    const texts = [
      ...problems.map(({ where, err }) => (where && where !== connection.name ? `${where}: ` : '') + textOf(err)), last?.message,
      notSaved && `${notSaved} event(s) from ${connection.name} could not be saved.`,
      waiting.length > 0 && `Changes are waiting to be sent: ${textOf(waiting[0] as Error)}`, refusalSummary(conn, id, now),
    ];
    const error = texts.filter(Boolean).join(' ') || null;
    recordRun(conn, id, { error, reached, now });
    connection.report?.(error);
  };

  try {
    const work = async () => {
      const session = await connection.openSession(run);
      if (!session) return { reached: problems.length === 0, notSaved: 0 };
      const result = await flow(run, session, refusalStop(run));
      if (result.reached) session.finish?.(problems);
      return result;
    };
    const { reached, notSaved } = await (connection.guard ? connection.guard(work) : work());
    record(reached, { notSaved: connection.notSaved?.() ?? notSaved });
    return { ran: true, reached, problems };
  } catch (err) {
    // Whoever disconnected has cleared the status; a late error does not belong to what is there now.
    if (!(err as DisconnectedError).superseded) record(false, { last: err as Error });
    throw err;
  }
}
