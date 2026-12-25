export default {
    version: 301,
    description: 'calendar: what the sync remembers per connection',
    // One row per connection ('google', 'apple', 'caldav:<id>', 'outlook:<id>', 'ics:<id>').
    // `versions` holds what the server's calendars looked like after the last quiet run.
    //
    // calendar_sync_refusals: changes a provider refused for good, until they get
    // through, the event is gone or a week has passed.
    //
    // outlook_pending_creates: written before a POST and removed once its answer is
    // booked. What is left over names an event that may already exist in Outlook.
    up: `
      CREATE TABLE calendar_sync_connections (
        id              TEXT PRIMARY KEY,
        last_error      TEXT,
        last_error_at   TEXT,
        failures        INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        versions        TEXT
      );
      CREATE TABLE calendar_sync_refusals (
        connection_id TEXT NOT NULL,
        subject       TEXT NOT NULL,
        event_id      INTEGER REFERENCES calendar_events(id) ON DELETE CASCADE,
        error         TEXT NOT NULL,
        refused_at    TEXT NOT NULL,
        PRIMARY KEY (connection_id, subject)
      );
      CREATE INDEX idx_calendar_sync_refusals_event ON calendar_sync_refusals(event_id);
      CREATE TABLE outlook_pending_creates (
        event_id            INTEGER NOT NULL,
        account_id          INTEGER NOT NULL REFERENCES outlook_accounts(id) ON DELETE CASCADE,
        outlook_calendar_id TEXT NOT NULL,
        transaction_id      TEXT NOT NULL,
        PRIMARY KEY (event_id, account_id)
      );
    `,
  };
