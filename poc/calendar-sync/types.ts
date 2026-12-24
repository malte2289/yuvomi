/**
 * The contract between the shared flow and a provider (Ports & Adapters).
 *
 * An adapter translates and talks to its server. It never touches calendar_events,
 * never decides whether to retry, and never knows about another provider.
 */

// The app's connection and rows are untyped JavaScript today.
export type Db = any;
export type Row = Record<string, any>;

/** A provider's event in the one form the shared store understands. */
export interface RemoteEvent {
  id: string;
  url?: string | null;
  title: string;
  description: string | null;
  location: string | null;
  color: string | null;
  start: string;
  end: string | null;
  allDay: boolean;
  zone: string | null;
  rule: string | null;
  status?: string | null;
  /** The series this changed date belongs to. */
  seriesId?: string | null;
  /** Dates the series leaves out, as the ICS parser returns them. */
  exceptions?: Row | null;
}

export interface RemoteCalendar {
  id: string;
  name: string;
  color: string | null;
  zone?: string | null;
  /** Changes whenever something in the calendar changes (CalDAV: ctag). */
  version?: string | null;
}

/** What a read returns. `full`: the list is complete, so what is missing was deleted. */
export interface Changes {
  events: RemoteEvent[];
  gone: string[];
  full: boolean;
  cursor: string | null;
}

/** Where an event lives at the provider. */
export interface Ref {
  id: string;
  calendarId: string;
  url?: string | null;
  version?: string | null;
}

export interface Adapter {
  calendars(signal: AbortSignal): Promise<RemoteCalendar[]>;
  /** Missing: the provider is send only. `null`: nothing changed since `cursor`. */
  read?(calendar: RemoteCalendar, cursor: string | null, signal: AbortSignal): Promise<Changes | null>;
  /** Missing: the provider is read only. */
  write?: Writer;
}

export interface Writer {
  /** The ID an event created with this key gets, or null if the provider chooses it. */
  idFor(key: string): string | null;
  /** Creating twice with the same key must leave one event. */
  create(calendarId: string, row: Row, key: string, signal: AbortSignal): Promise<Ref>;
  update(ref: Ref, row: Row, signal: AbortSignal): Promise<Ref>;
  remove(ref: Ref, signal: AbortSignal): Promise<void>;
}

/** One thing to send. `key` changes with the content, so an edit gets fresh attempts. */
export interface Job {
  kind: 'create' | 'update' | 'delete';
  key: string;
  calendarId: string;
  eventId: number | null;
  row: Row | null;
  ref: Ref | null;
}

/** Where the app remembers what waits and what was sent. */
export interface Outbox {
  jobs(db: Db): Job[];
  /** The provider has confirmed the job. */
  settle(db: Db, job: Job, ref: Ref | null): void;
}

/** One account or feed: an adapter plus what the app knows about it. */
export interface Connection {
  id: string;
  /** Value of calendar_events.external_source. */
  source: string;
  accountId: number | null;
  subscriptionId: number | null;
  adapter: Adapter;
  outbox: Outbox | null;
  /** The calendars to read. */
  selected(calendars: RemoteCalendar[]): RemoteCalendar[];
  /** Row in external_calendars, or null if the provider has none. */
  calendarRef(calendar: RemoteCalendar): number | null;
  /** False as soon as somebody disconnects it. */
  active(): boolean;
}
