// SYNC-PROVIDER fixture: every line marked `provider-N` must be reported once, every other line
// must stay silent. The shared sync asks its adapter, never which provider it is.
import { open } from './adapters/google.ts';
export function wrong(source: string) {
  const a = source === 'google'; // provider-1
  const b = source === 'ics'; // provider-2
  const isOutlook = true; // provider-3
  const c = `SELECT 1 FROM outlook_accounts`; // provider-4
  return [a, b, c].length;
}
/** Google is named in a comment. */
export const right = [open, 'caldav_account_id', `SELECT caldav_account_id FROM calendar_events`, 'topics'];
