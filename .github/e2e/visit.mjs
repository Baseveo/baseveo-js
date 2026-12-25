/**
 * Uses the example application of `@baseveo/ssr` as a browser would, over HTTP on localhost:
 * signs up, adds a row, reads it and signs out. The argument is the application's address.
 */
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { randomUUID } from 'node:crypto';

const origin = process.argv[2];
let cookie = '';

async function visit(method, path, form) {
  const response = await fetch(origin + path, {
    method,
    redirect: 'manual',
    headers: { Cookie: cookie, ...(method === 'GET' ? {} : { Origin: origin }) },
    ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
  });
  for (const written of response.headers.getSetCookie()) {
    match(written, /^baseveo-session=[^;]*; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax$/);
    cookie = written.includes('Max-Age=0') ? '' : written.split(';')[0];
  }
  return { status: response.status, body: await response.text() };
}

// The server needs a moment to listen.
for (let attempt = 0; ; attempt += 1) {
  try {
    await visit('GET', '/');
    break;
  } catch (error) {
    if (attempt === 50) throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const email = `${randomUUID()}@e2e.test`;
const account = { email, password: 'correct horse battery staple' };
deepStrictEqual(await visit('POST', '/sign-up', account), { status: 303, body: '' });
strictEqual((await visit('POST', '/todos', { title: 'first <b>row</b>' })).status, 303);
const page = await visit('GET', '/');
ok(page.body.includes(email) && page.body.includes('first &lt;b>row&lt;/b>'), page.body);
ok(!page.body.includes('bvs_'));
strictEqual((await visit('POST', '/sign-out')).status, 303);
strictEqual(cookie, '');
match((await visit('GET', '/')).body, /Sign in/);
console.log('the packed @baseveo/ssr serves a signed-in user');
