/**
 * Module: calendar sync, sending what waits
 * Purpose: one loop each for deletions, changes and new events, for every provider.
 *          The loops decide about attempts, stopping and refusals. How a request
 *          looks and where a provider keeps its state is the port's business.
 */
import { createLogger } from '../../logger.js';
import * as outbound from '../calendar-outbound/index.js';
import { endsRun } from './run.ts';
import { clearRefusals, connectionId, recordRefusal } from './state.ts';
import type { Conn, RefusalStop, Row } from './types.ts';

const log = createLogger('CalendarOutbound');

type FailureAction = (err: unknown, attempts: number) => string;

/** `send`: where to. `drop`: it needs no request, and why. null: not in this run. */
export type Located<T> = { send: T; collection?: string } | { drop: string; warn?: boolean } | null;

export interface DeletionPort<T> {
  conn: Conn;
  source: string;
  accountId?: number | null;
  label: string;
  failureAction: FailureAction;
  rows(): Row[];
  locate(row: Row): Located<T>;
  removeThere: (row: Row, target: T) => Promise<unknown>;
  /** An answer that means something of its own here; undefined: judge it as usual. */
  answer?(row: Row, target: T, err: unknown): Located<T> | undefined;
}

export async function sendDeletions<T>(port: DeletionPort<T>, stop: RefusalStop): Promise<{ done: number; sent: number }> {
  const { conn, source, label, failureAction } = port;
  const connection = connectionId(source, port.accountId);
  let done = 0;
  let sent = 0;
  const drop = (row: Row, { drop: why, warn }: { drop: string; warn?: boolean }): void => {
    log[warn ? 'warn' : 'info'](`[${label}] ${why}, dropping the pending deletion.`);
    outbound.dropDeletion(conn, row.id);
    done++;
  };
  for (const row of port.rows()) {
    const located = port.locate(row);
    if (!located) continue;
    if ('drop' in located) { drop(row, located); continue; }
    if (stop.blocks(located.collection)) continue;
    try {
      await port.removeThere(row, located.send);
      outbound.dropDeletion(conn, row.id);
      done++;
      sent++;
    } catch (err) {
      if (endsRun(err)) throw err;
      const own = port.answer?.(row, located.send, err);
      if (own === null) continue;
      if (own && 'drop' in own) { drop(row, own); continue; }
      if (failureAction(err, row.attempts) === 'give-up') recordRefusal(conn, connection, { subject: `deletion:${row.event_external_id}`, err });
      const finished = outbound.handleDeletionError(conn, err, row, label, {
        failureAction: failureAction as never, onWait: ((refusal: unknown) => stop.trip(refusal, located.collection)) as never,
      });
      if (finished && outbound.classifyOutboundError(err) === 'settled') done++;
    }
  }
  return { done, sent };
}

/** An event whose place at the provider is known and that may be changed there. */
export interface Opened { calendarId: string; collection?: string }

/** How a move ended: written there with its content, moved only, or the event stays or waits. */
export type Moved<O> = { complete: true; snapshot: string | null } | { opened: O } | 'stay' | 'wait';

export interface UpdatePort<O extends Opened> {
  conn: Conn;
  source: string;
  accountId?: number | null;
  label: string;
  failureAction: FailureAction;
  /** For a server that may refuse one calendar and take the others. */
  collectionOf?(calendarId: string): string;
  rows(): Row[];
  /** null: not in this run, or already settled by the port. */
  openEvent: (event: Row) => Promise<O | null>;
  moveThere?: (event: Row, opened: O, to: string) => Promise<Moved<O>>;
  /** After a change was given up, for a provider that does not report again what was passed over meanwhile. */
  gaveUp?(opened: O): void;
  /** @returns the snapshot that recognises the times when they come back */
  writeThere: (event: Row, opened: O) => Promise<string | null | undefined>;
}

export async function sendUpdates<O extends Opened>(port: UpdatePort<O>, stop: RefusalStop): Promise<number> {
  const { conn, label } = port;
  const connection = connectionId(port.source, port.accountId);
  const settled = (id: number): void => { clearRefusals(conn, connection, id); done++; };
  let done = 0;
  for (const { id } of port.rows()) {
    if (stop.blocks()) continue;
    const requested: Row | null = outbound.reloadEvent(conn, id);
    if (!requested) continue;
    let opened = await port.openEvent(requested);
    if (!opened) continue;
    // A pause lies behind us: what counts is the row as it is now.
    let event: Row | null = outbound.reloadEvent(conn, id);
    // Another calendar was chosen just now: the next run decides about that one.
    if (!event || (event.outbound_move_to && event.outbound_move_to !== requested.outbound_move_to)) continue;
    if (stop.blocks(opened.collection)) continue;

    const to: string | null = event.outbound_move_to;
    const fail = (err: Error, what: 'move' | 'update', row: Row, collection?: string): void => {
      if (port.failureAction(err, row.outbound_attempts) === 'give-up') recordRefusal(conn, connection, { eventId: id, err });
      outbound.handleUpdateError(conn, err, row, what, label,
        () => (what === 'move' ? outbound.clearOutboundMove(conn, id, to ?? undefined) : outbound.clearOutbound(conn, id)),
        { failureAction: port.failureAction as never, onWait: ((refusal: unknown) => stop.trip(refusal, collection)) as never });
    };

    let movedTo: string | null = null;
    if (to && to !== opened.calendarId && port.moveThere) {
      let moved: Moved<O>;
      try {
        moved = await port.moveThere(event, opened, to);
      } catch (err) {
        if (endsRun(err)) throw err;
        const now = outbound.reloadEvent(conn, id);
        if (now?.outbound_move_to === to) fail(err as Error, 'move', now, port.collectionOf?.(to));
        else if (port.failureAction(err, 0) === 'wait') stop.trip(err, port.collectionOf?.(to));
        continue;
      }
      if (moved === 'wait') continue;
      if (moved !== 'stay') {
        movedTo = to;
        if ('complete' in moved) {
          outbound.settleOutbound(conn, event, to as never, event, { snapshot: moved.snapshot } as never);
          settled(id);
          continue;
        }
        opened = moved.opened;
      }
    } else if (to) {
      outbound.clearOutboundMove(conn, event.id, to);
    }

    event = outbound.reloadEvent(conn, id);
    if (!event) continue;
    if (!event.outbound_dirty) {
      if (movedTo) {
        outbound.settleOutbound(conn, event, movedTo as never, requested);
        settled(id);
      }
      continue;
    }
    try {
      const snapshot = await port.writeThere(event, opened);
      if (snapshot === undefined) continue;
      outbound.settleOutbound(conn, event, movedTo as never, requested, { snapshot } as never);
      settled(id);
    } catch (err) {
      if (endsRun(err)) throw err;
      fail(err as Error, 'update', event, opened.collection);
      if (port.failureAction(err, event.outbound_attempts) === 'give-up') port.gaveUp?.(opened);
    }
  }
  return done;
}

export interface NewEventPort<T> {
  conn: Conn;
  /** For the status of refused events. */
  connection: string;
  /** The events that wait, or one of them if it still does. */
  waiting(eventId?: number): Row[];
  /** null: not in this run; the port has said why. A reason: refused, and shown in the status. */
  targetOf: (event: Row) => Promise<T | null | { refused: string }> | T | null | { refused: string };
  /** Creates and books it. Sending twice must leave one event. False: it is no longer wanted here. */
  createThere: (event: Row, target: T) => Promise<boolean>;
  /** Returns true if the refusal concerns more than this event. */
  failed(event: Row, target: T | null, err: Error): boolean;
}

export async function sendNewEvents<T extends object>(port: NewEventPort<T>): Promise<number> {
  let created = 0;
  for (const { id } of port.waiting()) {
    const [event] = port.waiting(id);
    if (!event) continue;
    let target: T | null = null;
    try {
      const answer = await port.targetOf(event);
      if (!answer) continue;
      if ('refused' in answer) {
        recordRefusal(port.conn, port.connection, { eventId: id, err: answer.refused });
        continue;
      }
      target = answer;
      if (await port.createThere(event, target)) created++;
      clearRefusals(port.conn, port.connection, id);
    } catch (err) {
      if (endsRun(err)) throw err;
      if (!port.failed(event, target, err as Error)) recordRefusal(port.conn, port.connection, { eventId: id, err });
    }
  }
  return created;
}
