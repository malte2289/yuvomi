export default {
    version: 302,
    description: 'calendar_events: outbound_cleared, the fields emptied before sending',
    // Comma-separated column names, only meaningful while `outbound_dirty = 1`
    // (`clearedFields`, services/calendar-outbound/policy.js). Google keeps what a
    // change does not name, so an emptied field has to be cleared by name, and one
    // that is merely empty here must not be: it may have been filled in there.
    up: 'ALTER TABLE calendar_events ADD COLUMN outbound_cleared TEXT',
  };
