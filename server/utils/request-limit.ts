/**
 * Module: time limit for one request
 * Purpose: a server that accepts a connection and then stays silent must not hold
 *          up a run. `withLimit` ends the wait in any case; a fetch that passes on
 *          `limitSignal()` is cancelled as well.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage<AbortSignal>();

/** The signal of the limit this code runs under, if any. */
export const limitSignal = (): AbortSignal | undefined => current.getStore();

export async function withLimit<T>(ms: number, request: () => Promise<T> | T): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The name makes it a network failure for the policies in caldav-client.js.
      const error = Object.assign(new Error(`The server did not answer within ${Math.ceil(ms / 1000)} s.`), { name: 'TimeoutError' });
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([current.run(controller.signal, async () => request()), late]);
  } finally {
    clearTimeout(timer);
  }
}
