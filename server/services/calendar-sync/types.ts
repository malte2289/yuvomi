/**
 * Module: calendar sync, the contract between the shared flow and a provider
 *
 * The flow (run.ts) decides when something happens: order, isolation, time limits,
 * waiting after failures, what a status shows. store.ts writes events into rows,
 * send.ts works through what waits. An adapter translates and talks to its server.
 */
import type { get } from '../../db.js';

export type Conn = ReturnType<typeof get>;
/** Rows come from SQLite and provider answers from JSON; both are untyped in this codebase. */
export type Row = Record<string, any>;

/** A provider's event in the one form the shared store understands. */
export interface Incoming {
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  color: string | null;
  start: string;
  end: string | null;
  allDay: boolean;
  zone: string | null;
  rule: string | null;
  /** Left out: this provider says nothing about it, and the row keeps what it has. */
  status?: string | null;
  url?: string | null;
  /** The provider's own object, for the hooks of its adapter. */
  raw: Row;
}

/** Where events go, and what is special about this provider's rows. */
export interface Place {
  conn: Conn;
  source: string;
  accountId: number | null;
  calRefId: number | null;
  /** Further columns of a new row. */
  columns?: Record<string, (event: Incoming) => unknown>;
  createdBy(): number | null;
  /** People a new event gets. */
  people(): number[];
  /** True: nothing more to do for this event. */
  handled?(event: Incoming): boolean;
  /** The row to update, null for a new event, false to leave it alone. */
  find(event: Incoming): Row | null | false;
  /** Rows whose content stays as the household edited it. */
  keeps?(row: Row): boolean;
  seriesRowId?(event: Incoming): number | null;
  /** Runs in the same transaction. Returns true if it changed something. */
  stored?(event: Incoming, id: number, before: Row | null): boolean;
}

export interface Stored {
  /** Events that belong here, changed or not. */
  seen: number;
  changed: Set<number>;
  failed: string[];
}

/** One calendar, read from the server and not stored yet. */
export interface Reading {
  place: Place;
  events: Incoming[];
  /** False once the calendar was deselected; the rest is then not stored. */
  wanted?(): boolean;
  abandoned?(): void;
  afterStoring?: (result: Stored) => Promise<void> | void;
}

export interface SyncCalendar {
  name: string;
  /** null: nothing to store. */
  readEvents: () => Promise<Reading | null>;
}

/** Stops further requests of a run after a refusal that concerns more than one event. */
export interface RefusalStop {
  blocks(collectionUrl?: string): boolean;
  trip(err: unknown, collectionUrl?: string): void;
  reason(collectionUrl?: string): unknown;
}

/** A connection whose server has answered. */
export interface Session {
  /**
   * Whether a read returns only changes. Then edits go out first: a change made on
   * both sides would otherwise be passed over and not be reported again. A complete
   * read comes first, because it shows the state an edit is written on top of.
   */
  readsChanges: boolean;
  calendars: SyncCalendar[];
  /** After all calendars were read, for example to remove what is gone. */
  afterReading?(): void;
  /** Both return how many got through. */
  sendChanges?(stop: RefusalStop): Promise<number>;
  sendNew?(stop: RefusalStop): Promise<number>;
  /** After a run in which at least a part worked. */
  finish?(problems: Problem[]): void;
}

/** `shown`: what a status says instead of the message, if that tells more than everyone may know. */
export interface Problem { where: string | null; err: Error & { shown?: string } }

export interface Run {
  /** One request: refused after a disconnect, ended after the time limit. */
  request<T>(call: () => Promise<T>, limit?: number): Promise<T>;
  /** Throws once the connection is gone or has been replaced. */
  check(): void;
  /** Lets the app answer other requests, then checks. */
  letOthersRun: () => Promise<void>;
  problem(where: string | null, err: Error): void;
  /** Changes stay here until the provider takes them: shown in the status, but the run did not fail. */
  waits(err: unknown): void;
}

export interface Connection {
  id: string;
  /** For messages. */
  name: string;
  active(): boolean;
  /** null: there is nothing to do; a reason to show goes to `run.problem`. */
  openSession: (run: Run) => Promise<Session | null>;
  /** Around the whole run, to translate an error of the provider's sign-in. */
  guard?<T>(run: () => Promise<T>): Promise<T>;
  /** Events still not saved, if the provider keeps count beyond one run. */
  notSaved?(): number;
  /** Where else the result is kept (older columns and settings the pages read). */
  report?(error: string | null): void;
}

export interface SyncOptions {
  /** Called by the schedule: respects the wait after failures. A person asking does not wait. */
  scheduled?: boolean;
  now?: number;
  /** Milliseconds one request may take. */
  limit?: number;
}
