/**
 * Modul: CalDAV-Outbound (Fassade)
 * Zweck: Der ausgehende Weg zu einem DAV-Server (CalDAV, iCloud) liegt in
 *        calendar-sync/adapters/dav-send.ts; dieser Pfad bleibt für Aufrufer.
 */
export {
  ObjectIndex, icsFieldsForEvent, filenameFromUrl, fetchObjectsByUrl,
  flushAccount, processPendingDeletions, processPendingUpdates,
} from './calendar-sync/adapters/dav-send.ts';
