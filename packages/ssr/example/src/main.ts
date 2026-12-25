/**
 * Serves the application with Node.js. Its settings come from the environment: only
 * `BASEVEO_APPLICATION_KEY` is a secret.
 * @module
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';

import { createApplication } from './app.js';

function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set`);
  }
  return value;
}

const origin = setting('APPLICATION_ORIGIN');
const handle = createApplication(
  {
    url: setting('BASEVEO_URL'),
    apiKey: setting('BASEVEO_ANON_KEY'),
    applicationKey: setting('BASEVEO_APPLICATION_KEY'),
    trustedOrigins: [origin],
  },
  origin,
);

createServer((incoming, outgoing) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    headers.set(name, Array.isArray(value) ? value.join(', ') : (value ?? ''));
  }
  const method = incoming.method ?? 'GET';
  const request = new Request(new URL(incoming.url ?? '/', origin), {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD'
      ? {}
      : { body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half' }),
  });
  // Behind a proxy of yours, read the visitor's address from the header that it sets instead.
  handle(request, incoming.socket.remoteAddress)
    .then(async (response) => {
      outgoing.statusCode = response.status;
      outgoing.setHeaders(response.headers);
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    })
    .catch((error: unknown) => {
      console.error(error);
      outgoing.writeHead(500).end();
    });
}).listen(Number(process.env['PORT'] ?? 3000), '127.0.0.1');
