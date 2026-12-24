/**
 * A `fetch` stand-in that answers when the test says so, to cancel calls at a chosen moment.
 * @module
 */
import type { Fetch } from '../http.js';

/** A request waiting for the test to answer it. */
export interface PendingRequest {
  url: URL;
  signal: AbortSignal | undefined;
  /** Answers with a JSON body, complete. */
  respond(status: number, body: unknown): void;
  /** Sends the headers and the start of a body whose end never comes. */
  respondPartly(status: number, start: string): void;
}

/** A manual `fetch` with the requests it received. */
export interface ManualFetch {
  fetch: Fetch;
  requests: PendingRequest[];
}

/** Creates a manual `fetch`, which obeys the signals it is given unless `ignoreSignals` is set. */
export function manualFetch(options: { ignoreSignals?: boolean } = {}): ManualFetch {
  const requests: PendingRequest[] = [];
  const fetch: Fetch = (input, init) =>
    new Promise((resolve, reject) => {
      const signal = options.ignoreSignals === true ? undefined : (init.signal ?? undefined);
      signal?.addEventListener('abort', () => {
        reject(new DOMException('This operation was aborted', 'AbortError'));
      });
      requests.push({
        url: new URL(input),
        signal: init.signal ?? undefined,
        respond: (status, body) => {
          resolve(new Response(JSON.stringify(body), { status }));
        },
        respondPartly: (status, start) => {
          const body = new ReadableStream({
            start: (controller) => {
              controller.enqueue(new TextEncoder().encode(start));
              signal?.addEventListener('abort', () => {
                controller.error(new DOMException('This operation was aborted', 'AbortError'));
              });
            },
          });
          resolve(new Response(body, { status }));
        },
      });
    });
  return { fetch, requests };
}
