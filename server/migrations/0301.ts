export default {
    version: 301,
    description: 'calendar: household members as attendees of synced events',
    up: `
      -- One row per event and household member the attendee sync keeps track of.
      -- Only members ever stand here; an address that belongs to nobody in the
      -- household is not stored anywhere (services/attendee-sync/).
      --
      -- on_server: the member stood on the attendee list the last time it was read.
      --            The next read compares against it, so an assignment removed or
      --            added by hand is not undone by an unchanged list.
      -- address:   the address of the member the list used, NULL until read.
      -- wanted:    a change made in Yuvomi that waits for its push: 1 add,
      --            0 remove, NULL nothing.
      CREATE TABLE event_attendee_sync (
        event_id  INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
        user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        address   TEXT,
        on_server INTEGER NOT NULL DEFAULT 0 CHECK (on_server IN (0, 1)),
        wanted    INTEGER CHECK (wanted IN (0, 1)),
        PRIMARY KEY (event_id, user_id)
      );
      CREATE INDEX idx_event_attendee_sync_user ON event_attendee_sync(user_id);

      -- Events whose attendee list Yuvomi reads but never writes: somebody outside
      -- the household is on it or organizes the event. Only that fact, not who.
      CREATE TABLE event_attendee_locks (
        event_id INTEGER PRIMARY KEY REFERENCES calendar_events(id) ON DELETE CASCADE
      );
    `,
  };
