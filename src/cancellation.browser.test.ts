/**
 * Cancels calls of the built SDK in Chrome, against a local server that never finishes its
 * answers: the browser must close the connection each time. Run with `pnpm test:browser`.
 */
import { readFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const page = `<!doctype html>
<script type="importmap">{"imports":{"zod":"/node_modules/zod/index.js"}}</script>
<script type="module">
  import { createClient } from '/dist/index.js';
  const client = createClient({ url: location.origin, apiKey: 'public-key' });
  const withLimits = (query, { signal, timeout }) =>
    (signal ? query.abortSignal(signal) : query).timeout(timeout ?? Infinity);
  const calls = {
    auth: (options) => client.auth.getSettings(options),
    rest: (options) => withLimits(client.from('todos').select(), options),
    rpc: (options) => withLimits(client.rpc('close_month'), options),
    upload: (options) => client.storage.from('photos').upload('cat.jpg', new Blob(['x']), options),
    download: (options) => client.storage.from('photos').download('cat.jpg', options),
  };
  window.run = async (name, options) => {
    if (options.abortAfter === undefined) {
      return (await calls[name]({ timeout: options.timeout })).error?.code;
    }
    const controller = new AbortController();
    setTimeout(() => controller.abort(), options.abortAfter);
    return (await calls[name]({ signal: controller.signal })).error?.code;
  };
</script>`;

/** Requests to the services whose connection the browser closed before the end. */
let closed: string[] = [];
let sendsHeaders = false;
let server: Server;
let browser: Browser;
let tab: Page;

async function answer(path: string, response: ServerResponse): Promise<void> {
  if (path === '/') {
    response.setHeader('Content-Type', 'text/html').end(page);
  } else if (/^\/(dist|node_modules\/zod)\/[\w./-]+\.js$/.test(path) && !path.includes('..')) {
    const script = await readFile(join(import.meta.dirname, '..', path));
    response.setHeader('Content-Type', 'text/javascript').end(script);
  } else if (/^\/(auth|rest|storage)\/v1\//.test(path)) {
    response.on('close', () => closed.push(path));
    if (sendsHeaders) {
      response.write('{"start":');
    }
  } else {
    response.writeHead(404).end();
  }
}

beforeAll(async () => {
  server = createServer((request, response) => {
    answer(request.url?.split('?')[0] ?? '', response).catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const executablePath = process.env.CHROME_PATH;
  browser = await chromium.launch(
    executablePath === undefined ? { channel: 'chrome' } : { executablePath },
  );
  tab = await browser.newPage();
  await tab.goto(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`);
  await tab.waitForFunction('window.run !== undefined');
}, 30_000);

afterAll(async () => {
  await browser.close();
  server.closeAllConnections();
  server.close();
});

const paths = {
  auth: '/auth/v1/settings',
  rest: '/rest/v1/todos',
  rpc: '/rest/v1/rpc/close_month',
  upload: '/storage/v1/object/photos/cat.jpg',
  download: '/storage/v1/object/photos/cat.jpg',
};

describe.each(Object.entries(paths))('%s in Chrome', (name, path) => {
  it.each([
    ['cancelled before the headers', false, { abortAfter: 100 }, 'aborted'],
    ['cancelled while reading the body', true, { abortAfter: 100 }, 'aborted'],
    ['timed out before the headers', false, { timeout: 100 }, 'timeout'],
    ['timed out while reading the body', true, { timeout: 100 }, 'timeout'],
  ])('closes the connection when %s', async (_case, headers, options, code) => {
    closed = [];
    sendsHeaders = headers;

    const result: unknown = await tab.evaluate(
      `window.run(${JSON.stringify(name)}, ${JSON.stringify(options)})`,
    );

    expect(result).toBe(code);
    await expect.poll(() => closed).toEqual([path]);
  });
});
