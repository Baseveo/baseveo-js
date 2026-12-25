# @baseveo/ssr

Baseveo sessions for applications that render pages on their own server, such as Next.js, Nuxt, SvelteKit or TanStack Start. It depends on no framework.

The browser holds one `HttpOnly` cookie, which no script can read. Neither the page nor your server gets an access token or a refresh token. Baseveo checks the session on every request, so a sign-out applies at once, on every instance of your application. The guide of each framework and the rules to follow are in [Server rendering](https://baseveo.com/docs/guides/server-rendering/).

## Getting started

```bash
npm install @baseveo/ssr @baseveo/baseveo-js
```

Needs Baseveo v0.13.0 or later. Both packages have the same version: update them together.

Give your application a key of its own, in the gateway's `SSR_APPLICATION_KEYS`, as `name:key`. With `baseveo start`, it is the `application key` that the command prints. Then, once when your server starts:

```ts
import { createBaseveoServer } from '@baseveo/ssr';

export const server = createBaseveoServer({
  url: 'https://api.example.com', // the gateway, as browsers reach it
  apiKey: process.env.BASEVEO_ANON_KEY!,
  applicationKey: process.env.BASEVEO_APPLICATION_KEY!, // secret: never in the browser
  trustedOrigins: ['https://app.example.com'], // the addresses of your application
});
```

| Option                       | Role                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `url`                        | the gateway's public address                                                                     |
| `internalUrl`                | where your server reaches the gateway, if not at `url`, as on a private network                  |
| `apiKey`                     | the `anon` key; never the `service_role` key, which ignores the user's rights                    |
| `applicationKey`             | your application's key                                                                           |
| `trustedOrigins`             | the addresses of your application: all `https`, or all `http://localhost` on your machine        |
| `timeout`, `transferTimeout` | the most a call may last, in milliseconds: 10 seconds by default, and no limit for file contents |
| `fetch`                      | another `fetch` than the global one                                                              |

And **one client for each request**, never kept or shared:

```ts
import { headerCookies, privateHeaders } from '@baseveo/ssr';

async function handle(request: Request): Promise<Response> {
  const headers = new Headers(privateHeaders);
  const baseveo = server.client({ request, cookies: headerCookies(request.headers, headers) });

  const { data: user, error } = await baseveo.auth.getUser();
  if (error !== null) return new Response('Try again later', { status: 503, headers });
  if (user === null) return new Response('Please sign in', { headers });

  const { data: todos } = await baseveo.from('todos').select(); // this user's rows only
  return Response.json(todos, { headers });
}
```

`from`, `rpc`, `schema` and `storage` are those of the [SDK](../../README.md), with the user's rights. `example/` is a complete application without a framework.

`client` takes:

- `request`: the browser's request, or an object with its `method` and `headers`;
- `cookies`: `get(name)`, and `set(name, value, attributes)` where the response can still take cookies. `headerCookies` does it with standard headers; most frameworks have functions of this form;
- `clientIp`: the visitor's address, for rate limits. Take it from a header that your own proxy sets, never from one that visitors can write. Without it, only the limit of the whole application applies.

## Signing in and out

These change the session, so they need a `POST` from one of your `trustedOrigins`, and a response that takes cookies:

```ts
await baseveo.auth.signInWithPassword({ email, password });
await baseveo.auth.signUp({ email, password }); // data is null when the address must be confirmed
await baseveo.auth.updateUser({ password, currentPassword }); // ends the other sessions
await baseveo.auth.signOut(); // or { scope: 'others' } or { scope: 'global' }
```

They return `{ data, error }`, like the SDK, with the user and never the session. Send the headers that hold the cookie with **every** response, redirects included, and before the body starts.

A `next` parameter that says where to go after a sign-in can be written by anyone: `applicationPath(next)` returns it only if it is a path of your application, else `/`.

### Email links

The page that a link opens shows a button. Only the `POST` of that button calls `verifyOtp({ type, token })`: mail scanners open links, and would use the token up.

### OAuth

```ts
// POST: starts, and redirects the browser to data.url
const { data } = await baseveo.auth.signInWithOAuth({
  provider: 'github',
  redirectTo: 'https://app.example.com/auth/callback',
  returnTo: '/account',
});

// GET /auth/callback: finishes, and redirects to data.returnTo
const { data } = await baseveo.auth.finishOAuth(new URL(request.url).searchParams);
```

A second cookie keeps the attempt for 10 minutes. Without it the return is refused (`missing_oauth_attempt`), so nobody can sign a visitor in to another account.

### Second factor

```ts
const { data: level } = await baseveo.auth.mfa.getAuthenticatorAssuranceLevel();
if (level?.currentLevel !== level?.nextLevel) {
  // ask for a code, then, in a POST:
  await baseveo.auth.mfa.challengeAndVerify({ factorId, code });
}
```

A right code replaces the cookie. Enrolment and recovery codes work as in the SDK. Protect the rows themselves with a policy that requires `aal2`: hiding a page is not enough.

## Realtime

The page connects by itself, with a token that only realtime accepts and that lasts 5 minutes at most. Add a route for it on your server:

```ts
// POST /realtime-token
return baseveo.realtimeTokenResponse();
```

and name it in the page, with the SDK:

```ts
import { createClient } from '@baseveo/baseveo-js';

const page = createClient({ url, apiKey: anonKey, realtimeTokenUrl: '/realtime-token' });
page.realtime.subscribe({ table: 'todos' }, { onChange: console.log });
```

Realtime closes the connection within 5 seconds after the session ends.

## Edge functions

```ts
const { data, error } = await baseveo.functions.invoke('send-invite', { body: { to: 'bob' } });
```

`functions` works as in the SDK, for the signed-in visitor. The function receives an access token of 5 minutes at most: never the session's credential, nor the application key. A function that takes longer than the 10 seconds of a call needs its own `timeout`.

## Errors

| `error.code`                                                  | Meaning                                                                     | What to do                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------- |
| `invalid_session` (401)                                       | the session is over, replaced or unknown                                    | show the sign-in page                               |
| `session_check_unavailable` (503), `network_error`, `timeout` | nobody knows whether the session is valid                                   | show a temporary error, never the page of a visitor |
| `untrusted_origin` (403)                                      | the request comes from another site, or `trustedOrigins` lacks your address |                                                     |
| `action_required`                                             | a change was asked in a `GET`                                               | use a `POST`                                        |
| `read_only_cookies`                                           | this response cannot take cookies                                           | use an action or a route                            |
| `cookie_write_failed`                                         | `cookies.set` threw; a session just opened was closed again                 |                                                     |
| `sessions_not_supported`                                      | the gateway or auth is older than this package                              | update Baseveo                                      |
| `invalid_application` (401)                                   | the gateway does not know `applicationKey`                                  |                                                     |

No error contains the session or the application key.

The package deletes the cookie on sign-out only. After an `invalid_session`, the cookie stays: a late answer could otherwise delete a newer one. The next sign-in replaces it.

It never sends a request twice. When the answer to a write is lost, check before you send it again.

## Cookies

|                         | `https`                  | `http://localhost` |
| ----------------------- | ------------------------ | ------------------ |
| Session                 | `__Host-baseveo-session` | `baseveo-session`  |
| OAuth sign-in under way | `__Host-baseveo-oauth`   | `baseveo-oauth`    |

Both are `HttpOnly`, `SameSite=Lax`, `Path=/`, without `Domain`, and `Secure` on `https`. The session cookie takes about 75 bytes. The OAuth one takes up to 3 KB with the longest `returnTo` (2,000 characters), under the 4 KB that browsers accept. The session cookie changes only on a sign-in, a second factor and a new password. Rendering a page never has to write it, so read-only contexts such as Next.js Server Components work.

## What your application must do

- Send `privateHeaders` with every response made for a user, and turn off your framework's cache for those pages: no cache may give them to someone else.
- Change nothing in a `GET`, your own rows included: a link on another site can trigger it. The package checks the origin of the other methods for every call.
- Serve it over TLS. Keep the application key on the server: `@baseveo/ssr` refuses to load in a browser.
- Never call Baseveo with a client created outside the request.

## License

Apache-2.0
