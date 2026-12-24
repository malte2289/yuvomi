/** The only list of providers. A new one is an adapter file and a line here. */
import { icloudConnections, caldavConnections, type DavClient } from './adapters/dav.ts';
import { googleConnections, type GoogleClient } from './adapters/google.ts';
import { feedConnections, type Fetch } from './adapters/ics.ts';
import { outlookConnections } from './adapters/outlook.ts';
import type { Connection, Db } from './types.ts';

/** How to reach the servers. The proof of concept passes test servers. */
export interface Clients { google: GoogleClient; dav: DavClient; graph: Fetch; feeds: Fetch }

export const connectionsOf = (db: Db, clients: Clients): Connection[] => [
  ...googleConnections(db, clients.google),
  ...caldavConnections(db, clients.dav),
  ...icloudConnections(db, clients.dav),
  ...outlookConnections(db, clients.graph),
  ...feedConnections(db, clients.feeds),
];
