# baseveo-js

Baseveo's TypeScript client SDK, `@baseveo/baseveo-js`. It talks to a project's gateway: authentication (`/auth/v1`), tables (`/rest/v1`), files (`/storage/v1`) and realtime (`/realtime/v1`).

For an application that renders pages on its own server, such as Next.js, Nuxt, SvelteKit or TanStack Start, this repository also holds [`@baseveo/ssr`](packages/ssr/README.md), which keeps sessions in a protected cookie.

Part of [Baseveo](https://github.com/Baseveo), an open source backend-as-a-service platform.

## Getting started

```bash
npm install @baseveo/baseveo-js
```

```ts
import { createClient } from '@baseveo/baseveo-js';

const baseveo = createClient({
  url: 'http://localhost:8000',
  apiKey: '<anon key>',
  storage: localStorage, // optional: keeps the session between page loads
});
```

The anon key can ship in an app. The `service_role` key bypasses RLS: server side only.

## Versions

The SDK has its own version number, separate from Baseveo's. SDK 0.x follows Baseveo's 0.x versions, where a minor version can break compatibility: SDK 0.1 needs Baseveo v0.11.0 or later. SDK 1.x will work with Baseveo 1.x: it only calls `/v1` routes, which stay compatible within a major version of Baseveo. A method that uses a feature added in a later Baseveo minor version says which version it needs. Each [release](https://github.com/Baseveo/baseveo-js/releases) names the Baseveo version its integration suite passed against.

Each package is published from a tag by GitHub Actions, with [npm provenance](https://docs.npmjs.com/generating-provenance-statements): `npm audit signatures` checks that it was built from this repository. Pre-releases (`1.1.0-rc.1`) go to the `next` dist-tag; `npm install` keeps taking `latest`.

## Results and errors

Each call returns `{ data, error }`, never both. Server or network errors do not throw: `error` is a `BaseveoError` with `status` (0 without a response), `code` (`invalid_grant`, `permission_denied`, `network_error`, `timeout`…), `message`, `details` and `requestId`.

`requestId` is the ID the gateway gave the request (`X-Request-Id`); it finds the request in the logs, to attach to an `internal_error` report. It is absent when no response arrived.

`details` carries whatever more the server says, each field only if present: `reason` (precise case, such as `unknown_column` or `token_expired`), `parameter` (part of the request involved), `position`, `expected` (accepted values), `suggestion`, and for a Postgres error `sqlState`, `detail`, `hint`, `table`, `column`, `constraint` and `columns`. The server sends the SQLSTATE under the name `code`: the SDK renames it `sqlState`, since `code` is already the error's name there. Each service's `reason` values are listed in its README.

```ts
const { error } = await client.from('todos').select('titel');
if (error?.details.reason === 'unknown_column') {
  console.log(`unknown column, did you mean ${error.details.suggestion}?`);
}
```

```ts
const { data, error } = await baseveo.from('todos').select();
if (error) {
  console.error(error.code, error.message);
}
```

## Cancelling and timeouts

Every method that calls the server takes `signal` and `timeout` (milliseconds): in its options object, or as a last argument when it has none. Queries and function calls take `abortSignal(signal)` and `timeout(ms)`.

```ts
const controller = new AbortController();
searchBox.addEventListener('input', () => controller.abort(), { once: true });
const { data, error } = await baseveo
  .from('todos')
  .select()
  .abortSignal(controller.signal)
  .timeout(5000);
if (error?.code === 'aborted') return; // cancelled: nothing to show

await baseveo.auth.signInWithPassword({ email, password }, { timeout: 10_000 });
await baseveo.storage.from('photos').download('alice/cat.jpg', { signal: controller.signal });
```

| `error.code`    | What happened                                                                 |
| --------------- | ----------------------------------------------------------------------------- |
| `aborted`       | the signal cancelled the call                                                 |
| `timeout`       | no complete answer in time, or a signal made by `AbortSignal.timeout` expired |
| `network_error` | the connection failed                                                         |

The timeout covers the whole call, from the renewal of the session to the end of the answer's body. There is none by default; `createClient` sets one for every call that has none of its own:

```ts
const baseveo = createClient({
  url,
  apiKey,
  timeout: 10_000,
  transferTimeout: 5 * 60_000, // upload, uploadToSignedUrl and download, never bounded by `timeout`
});
await baseveo.rpc('close_month', { month: 12 }).timeout(Infinity); // no limit for this one
```

These three errors have `status` 0 and say nothing about what the server did: a write already sent may have been applied. The SDK never sends it again by itself. Read the state back, or make the write safe to repeat, with an id chosen by the application:

```ts
const todo = { id: crypto.randomUUID(), title: 'milk' };
const save = () =>
  baseveo.from('todos').upsert(todo, { onConflict: 'id', ignoreDuplicates: true }).timeout(5000);

let { error } = await save();
if (error?.status === 0) {
  ({ error } = await save()); // adds nothing if the first one was applied
}
```

An answer that arrives after the call has ended is ignored: a sign-in that timed out opens no session here, though the server may have opened one. The renewal of the session is shared by all calls, so cancelling a call only stops its own wait: the renewal goes on, without a timeout. `signOut` drops the local session even when cancelled. A `fetch` given to `createClient` receives the signal in its `init` and should obey it, to free the connection.

## Authentication

```ts
await baseveo.auth.signUp({ email, password, data: { name: 'Alice' } }); // creates the account and signs in, or null until confirmed
await baseveo.auth.signInWithPassword({ email, password });
const { data: user } = await baseveo.auth.getUser();
await baseveo.auth.updateUser({ data: { theme: 'dark', lang: null } }); // lang is removed
await baseveo.auth.updateUser({ email: newEmail, currentPassword }); // confirmed by the links sent to both addresses
await baseveo.auth.signOut(); // or { scope: 'global' }, or { scope: 'others' } which keeps this one
const { data: settings } = await baseveo.auth.getSettings(); // providers, emails, confirmation

const unsubscribe = baseveo.auth.onAuthStateChange((event, session) => {
  // SIGNED_IN, SIGNED_OUT, TOKEN_REFRESHED, USER_UPDATED or MFA_CHALLENGE_VERIFIED
});
```

`data` becomes `user_metadata`, which the user writes themselves; `app_metadata` can only be written with the `service_role` key. Both are limited to 4 KiB and travel in the access token, where RLS policies read them through `baseveo.user_metadata()` and `baseveo.app_metadata()`. Only `app_metadata` is suitable for access decisions. A change only reaches the token on refresh: call `refreshSession()` after `updateUser({ data })` so policies see it. `updateUser` updates the session's user and announces `USER_UPDATED`.

Changing the `password` or the `email` needs a fresh proof, however recent the sign-in, or `updateUser` fails with `reauthentication_needed`. Send the user's `currentPassword`; or, for a user without a password, call `reauthenticate()`, which emails a six-digit code to their address, and send it as `nonce` from the same session within 5 minutes. A second factor verified in this session less than 5 minutes ago counts too, as does the password reset or invitation link that opened the session. A wrong password or code fails with `reauthentication_not_valid`.

```ts
await baseveo.auth.updateUser({ password: newPassword, currentPassword });
// or, without a password:
await baseveo.auth.reauthenticate();
await baseveo.auth.updateUser({ password: newPassword, nonce: codeFromTheEmail });
```

By default an address change is confirmed by both addresses, each with its own link or code. For the first one, `verifyOtp` answers `data: null` and opens no session; the second one opens the session as usual.

### Email links and codes

```ts
await baseveo.auth.signInWithOtp({ email }); // or { email, createUser: false }, or { email, data }
await baseveo.auth.resetPasswordForEmail(email, { redirectTo: 'https://app.example/reset' });
await baseveo.auth.resend({ email }); // the sign-up confirmation, again

// On the page the link opens (SITE_URL, or redirectTo), with ?type=…&token=… in its URL:
const params = new URLSearchParams(location.search);
await baseveo.auth.verifyOtp({
  type: params.get('type') as EmailLinkType,
  token: params.get('token') ?? '',
});
history.replaceState(null, '', location.pathname); // the token must not stay in the URL

// Or with the 6-digit code of the same email, typed by the user:
await baseveo.auth.verifyOtp({ type: 'magiclink', email, code: '123456' });
```

Each email carries a link and a 6-digit code, usable once between them. `type` is `signup`, `recovery`, `magiclink`, `email_change` or `invite`. `verifyOtp` signs the user in and announces `SIGNED_IN`; after `recovery`, the application asks for the new password and sends it with `updateUser({ password })`. When the server requires address confirmation, `signUp` returns `data: null` and the session only comes from `verifyOtp` with type `signup`, whether or not the address already had an account. `signInWithOtp`, `resetPasswordForEmail` and `resend` answer the same whether or not the address has an account, and `email_disabled` when the server has no SMTP. A refused link or code gives `invalid_link`, with `details.reason` `link_used`, `link_expired`, `unknown_link` or `invalid_code`.

`signUp`, `signInWithOtp`, `resetPasswordForEmail`, `resend`, `updateUser` (second argument, for an address change), `admin.inviteUserByEmail` and `admin.generateLink` take a `redirectTo` option: the link then opens that page instead of the server's `SITE_URL`. As for OAuth, its origin must be `SITE_URL`'s or one of `ADDITIONAL_REDIRECT_URLS`, otherwise the request fails with `invalid_redirect`. Unlike OAuth, it must be an http or https address: a mobile application gives a universal link or an app link, since `myapp://` is refused (`details.reason` `redirect_not_web`).

### OAuth

```ts
// Sends the browser to GitHub; it comes back to redirectTo with ?code=…
await baseveo.auth.signInWithOAuth({
  provider: 'github',
  redirectTo: 'https://app.example/callback',
});

// On the redirectTo page:
const params = new URLSearchParams(location.search);
const code = params.get('code');
if (code !== null) {
  await baseveo.auth.exchangeCodeForSession(code);
  history.replaceState(null, '', location.pathname); // the code must not stay in the URL
}
```

The SDK uses PKCE: `signInWithOAuth` keeps a secret verifier in `storage` under `<storageKey>-code-verifier`, and `exchangeCodeForSession` sends it with the code, then forgets it. The page that comes back must therefore use the same `storage` and `storageKey`; without a `storage`, only the same client can finish the sign-in, for example after a popup opened with `skipBrowserRedirect: true`, which returns the address without leaving the page. The code works once and for 5 minutes. `redirectTo` must have the origin of the server's `SITE_URL` or of one of its `ADDITIONAL_REDIRECT_URLS`; it defaults to `SITE_URL`. `getSettings()` lists the configured providers. A sign-in refused at the provider comes back with `?error=access_denied`, an unverified address at the provider with `?error=email_not_verified`. Web Crypto is required, which browsers only give to https and localhost pages (`crypto_unavailable` otherwise).

An email change keeps the current address until the link sent to the new one is used; meanwhile the new one is shown in `user.new_email`. It requires email sending on the server side (`email_disabled` otherwise) and answers `rate_limited` if it follows the previous one by less than a minute.

### Second factor (TOTP)

Requires `MFA_ENCRYPTION_KEY` on the server side (`mfa_enabled` in `getSettings()`, `mfa_disabled` otherwise).

```ts
const { data: enrolment } = await baseveo.auth.mfa.enroll({
  friendlyName: 'Phone',
  issuer: 'My app',
});
// enrolment.totp.qr_code: SVG image to put in an <img>; secret and uri shown only once
await baseveo.auth.mfa.challengeAndVerify({ factorId: enrolment.id, code }); // session raised to aal2
const { data: level } = await baseveo.auth.mfa.getAuthenticatorAssuranceLevel();
if (level.currentLevel === 'aal1' && level.nextLevel === 'aal2') {
  // the user has a verified factor: ask them for a code
}
await baseveo.auth.mfa.listFactors(); // { all, totp }, without a network call
await baseveo.auth.mfa.unenroll({ factorId });
```

A correct code verifies the factor, raises the session to `aal2` and replaces the stored session. A wrong code answers `mfa_verification_failed`, with the reason in `error.details.reason` (`invalid_code`, `challenge_expired`, `too_many_attempts`…). Once a factor is verified, changing the password or the address, adding or removing a factor require an `aal2` session (`insufficient_aal` otherwise). RLS policies read the level through `baseveo.aal()`.

Recovery codes let a user who lost their device reach `aal2` without the app:

```ts
const { data } = await baseveo.auth.mfa.generateRecoveryCodes(); // aal2 session and a verified factor
// data.codes: ten one-time codes such as 7k2mq-x9df4, shown only once
await baseveo.auth.mfa.verifyRecoveryCode({ code }); // after a password sign-in: session raised to aal2
await baseveo.auth.mfa.getRecoveryCodesStatus(); // { remaining, created_at }
```

Generating codes again replaces the previous ones; each code works once. After `verifyRecoveryCode`, the user can remove the lost factor and enroll a new one. Removing the last verified factor removes the codes.

### Anonymous sign-in

Requires `ANONYMOUS_SIGN_IN_ENABLED=true` on the server side (`anonymous_sign_in_disabled` otherwise).

```ts
const { data } = await baseveo.auth.signInAnonymously({ data: { cart: 3 } }); // user.is_anonymous, email null
await baseveo.auth.updateUser({ email }); // the link sent to this address converts the account, same id
```

An anonymous user has the `authenticated` role: policies tell them apart through `baseveo.is_anonymous()`. They can neither choose a password before having an address, nor add a second factor (`anonymous_user`).

### Administration

On a server only, with the `service_role` key: other roles receive `forbidden`. These calls go out with the API key, even if a user is signed in on this client.

```ts
const admin = createClient({ url, apiKey: serviceRoleKey }).auth.admin;
await admin.listUsers({ page: 1, perPage: 50, email: 'example.com' }); // { users, total }, or { anonymous: true }
await admin.createUser({ email, password });
await admin.getUserById(id);
await admin.updateUserById(id, { appMetadata: { plan: 'pro' }, banDuration: '24h' });
await admin.deleteUser(id, { soft: true }); // keeps the row, frees the address
await admin.generateLink({ type: 'recovery', email }); // { action_link, email_otp, … }, without an email
await admin.inviteUserByEmail(email, { data: { team: 'ops' } });
await admin.deleteFactor({ userId: id, factorId }); // for a user who lost their phone
```

`updateUserById` accepts `email` (applied and confirmed immediately), `password` and `banDuration` (which close all sessions; `none` lifts the ban), `emailConfirm`, `userMetadata` and `appMetadata`. A banned user receives `user_banned` on sign-in. `generateLink` requires `SITE_URL` on the server side and takes `type` `signup` (with `password`), `invite`, `magiclink`, `recovery` or `email_change` (with `newEmail`).

The access token lasts 15 minutes. The SDK refreshes it on its own when less than 30 seconds remain, before the request that needs it, and only once for simultaneous calls. Tabs that share the same `storage` and `storageKey` refresh one at a time, through the Web Locks API: a tab whose session another tab has already renewed takes the new one instead of sending a spent refresh token, which would make the server revoke the session, and a tab whose session another tab has ended signs out (`SIGNED_OUT`). Another tab only notices these changes at its next refresh. A refresh refused by the server signs the user out; a network failure keeps the session.

Table requests go out with the signed-in user's token, otherwise with the API key.

## Tables

```ts
await baseveo
  .from('todos')
  .select('id,title')
  .eq('done', false)
  .order('id', { ascending: false })
  .limit(20);
await baseveo
  .from('todos')
  .insert([{ title: 'milk' }, { title: 'eggs' }])
  .select('id,title');
await baseveo.from('todos').update({ done: true }).eq('id', 4);
await baseveo.from('todos').delete().eq('id', 4);
```

Filters:

- comparison: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `isDistinct`, `is` (`null`, `true`, `false`, `'unknown'`), `in`;
- text: `like`, `ilike` (`*` is the only wildcard, `\*` a literal star and `\\` a backslash; `escapeLike(text)` escapes a term to search for as it is), `likeAnyOf`, `likeAllOf`, `ilikeAnyOf`, `ilikeAllOf`, `regexMatch`, `regexIMatch`;
- arrays, ranges and `jsonb`: `contains`, `containedBy`, `overlaps` (an array becomes a Postgres array, an object a JSON document), `rangeGt`, `rangeGte`, `rangeLt`, `rangeLte`, `rangeAdjacent`;
- full text: `textSearch(column, query, { type: 'plain' | 'phrase' | 'websearch', config: 'english' })`;
- `not(column, operator, value)`, and `filter(column, operator, value)` to write a filter as the service reads it (`filter('tags', 'not.cs', '{urgent}')`).

Several filters combine with AND; `or('age.lt.18,age.gt.65')` combines with OR, with nested `and(…)` groups; a value with a comma or a parenthesis goes in double quotes, where `\"` is a quote and `\\` a backslash. `update` and `delete` require a filter. A column name can be a JSON path (`eq('data->>name', 'cat')`), also in `select` and `order`; `select('id::text,data->>age::int')` casts.

```ts
await baseveo
  .from('articles')
  .select('id,title')
  .textSearch('body', 'black cat', { type: 'websearch', config: 'english' });
await baseveo
  .from('articles')
  .select()
  .contains('tags', ['cat', 'dog'])
  .ilikeAnyOf('title', ['*milk*', '*egg*']);
await baseveo
  .from('articles')
  .select()
  .ilike('title', `*${escapeLike(searchTerm)}*`); // import { escapeLike } from '@baseveo/baseveo-js'
```

Another schema exposed by `baseveo-rest` (`DB_SCHEMAS`) is targeted with `schema`: `baseveo.schema('api').from('todos')`, `baseveo.schema('api').rpc('stats')`.

```ts
// Relations, from foreign keys: an object for the author, an array for the comments.
const { data, count } = await baseveo
  .from('posts')
  .select('title,author:users(email),comments(body)', { count: 'exact' })
  .eq('comments.approved', true)
  .order('id', { ascending: false, referencedTable: 'comments' })
  .limit(3, { referencedTable: 'comments' })
  .range(0, 19); // rows 0 to 19; count: total rows that pass the filters

const { data: todo } = await baseveo.from('todos').select().eq('id', 4).single(); // object, error otherwise
const { data: maybe } = await baseveo.from('todos').select().eq('id', 4).maybeSingle(); // object or null

await baseveo
  .from('members')
  .upsert({ email: 'a@example.com', name: 'Ada' }, { onConflict: 'email' });
await baseveo.from('messages').insert({ body: 'hello' }, { returning: 'minimal' }); // without reading back
```

`upsert` updates the rows whose key exists (or leaves them with `ignoreDuplicates: true`). `returning: 'minimal'` on a write returns no rows (`data` is `[]`): the role does not need to be able to read the table. `single()` and `.maybeSingle()` on a write roll it back if it does not touch exactly one row. A write also returns the relations requested in `select`. `replace(row).eq('id', 4)` replaces a whole row, or creates it: every column, filtered by the primary key.

Without a schema, a row is a `Record<string, unknown>`. With a zod schema, each row is checked and typed; a row that does not match gives an `invalid_response` error:

```ts
const todo = z.object({ id: z.string(), title: z.string() }); // id is a bigint: see Numbers
const { data } = await baseveo.from('todos', todo).select('id,title'); // data: { id: string; title: string }[] | null
```

## Postgres functions

```ts
const { data } = await baseveo.rpc('add_todo', { title: 'milk' }); // data: unknown
const { data: total } = await baseveo.rpc('count_todos', {}, z.string()); // checked and typed: count() is a bigint
const { data: todo } = await baseveo.rpc(addTodoFunction, { title: 'milk' }); // generated definition
```

`rpc` calls a Postgres function through `POST /rest/v1/rpc/{name}` with its named arguments. A function that returns a set answers an array, a `void` function answers `null`. A definition written by `baseveo gen types` types the arguments and the result, and checks the result. Permissions are those of the signed-in user: see `baseveo-rest/README.md` to grant `EXECUTE`.

`{ get: true }` calls with `GET`, arguments in the URL, in a read-only transaction: a function that writes then fails with `method_not_allowed`. An array argument is sent as a repeated parameter, which is what a `VARIADIC` argument expects.

The call goes out when awaited: before that, a function that returns rows accepts `select`, filters, `order`, pagination, `single()` and `maybeSingle()`, and `{ count }` counts its rows:

```ts
const { data, count } = await baseveo
  .rpc('search_todos', { term: 'milk' }, z.array(todo), { get: true, count: 'exact' })
  .select('id,title')
  .eq('done', false)
  .order('id', { ascending: false })
  .range(0, 9);
```

## Edge functions

An edge function is TypeScript that runs on the project's server, with its secrets: a payment, an email. `baseveo functions` of the CLI deploys them, and the [contract](https://github.com/Baseveo/baseveo-functions/blob/main/functions.md) says what they can do. Needs Baseveo v0.14 or later.

```ts
const { data, error } = await baseveo.functions.invoke('send-invite', { body: { to: 'bob' } });
const { data: total } = await baseveo.functions.invoke('total', z.object({ total: z.number() })); // checked and typed
```

- The call carries the session of the signed-in user, renewed if needed. If it cannot be renewed, the call fails: it never goes out without its user. The SDK never sends a call twice.
- `method` is `POST` by default. `path`, `query` and `headers` complete the request. In a browser, the project must allow your own headers in `CORS_ALLOWED_HEADERS`.
- A string, a `Blob`, a form or bytes are sent as they are, any other `body` as JSON.
- The answer is read after its `Content-Type`: decoded JSON, a string for text, a `Blob` for anything else, `null` when it is empty.
- The project stops a call after 150 seconds at most. With a default `timeout`, give long functions their own.

When the function answers with an error status, `error` is a `FunctionError`, whose `body` is the answer. Any other error comes from the platform:

```ts
if (error instanceof FunctionError) {
  console.log(error.status, error.body); // what the function answered
} else if (error?.code === 'function_busy') {
  // The function did not start: the call can be made again.
}
```

After `function_timeout`, `function_crashed`, `network_error` or `timeout`, the function may have done part of its work.

`stream` returns the `Response` as soon as it starts, for server-sent events or a long text. `timeout` covers the wait for that start; `signal` also stops the reading, and the function:

```ts
const { data: response } = await baseveo.functions.stream('chat', { body: { question }, signal });
for await (const part of response?.body?.pipeThrough(new TextDecoderStream()) ?? []) {
  show(part);
}
```

`enqueue` asks for a call that nobody waits for. It runs at most once, as the user who asked, and only that user sees what became of it:

```ts
const { data: call } = await baseveo.functions.enqueue('report', { body: { month: 3 } });
const { data: state } = await baseveo.functions.execution(call.id); // status: queued, running, succeeded or failed
```

With the service role key, on a server, `runAt` takes a date up to 30 days ahead.

Inside a function, `accessToken` makes a client that acts as the caller, whose rights and row-level security apply:

```ts
const caller = createClient({
  url: Deno.env.get('BASEVEO_URL')!,
  apiKey: Deno.env.get('BASEVEO_ANON_KEY')!,
  accessToken: request.headers.get('Authorization')?.replace('Bearer ', ''),
});
```

Create it for each call: a global variable stays for the next one, which may be another user's.

## Files

```ts
const photos = baseveo.storage.from('photos');

await photos.upload('alice/cat.jpg', file); // Blob, File, ArrayBuffer, Uint8Array or text
await photos.upload('alice/cat.jpg', file, {
  upsert: true, // replaces the existing file
  cacheControl: 'max-age=86400', // served as is by the public URL
  metadata: { author: 'Alice' }, // JSON object, 4 KiB at most
});
const { data: blob } = await photos.download('alice/cat.jpg');
const { data: info } = await photos.info('alice/cat.jpg'); // size, type, metadata
const { data: files } = await photos.list({ prefix: 'alice/', limit: 50 });
await photos.move('alice/cat.jpg', 'alice/kitty.jpg'); // { destinationBucket } to change buckets
await photos.copy('alice/kitty.jpg', 'alice/copy.jpg'); // the copy has its own content
await photos.remove('alice/kitty.jpg');
await photos.remove(['alice/copy.jpg', 'alice/other.jpg']); // up to 1000

const { data: url } = baseveo.storage.from('logos').getPublicUrl('logo.svg'); // public bucket, no key
```

### Searching and sorting files

`listPage` searches in a folder, sorts, and reads page by page:

```ts
let after: string | null = null;
do {
  const { data: page, error } = await photos.listPage({
    prefix: 'alice/',
    search: 'été', // in the rest of the path
    sort: 'size', // or name (default), created_at, updated_at
    order: 'desc',
    limit: 50, // 100 by default, 1000 at most
    after,
  });
  if (error) break;
  show(page.objects);
  after = page.next_after; // null on the last page
} while (after !== null);
```

The search is literal (`%` and `*` are ordinary characters); case does not count, accents do. Keep the same `prefix`, `search`, `sort` and `order` from one page to the next, or `after` is refused (`invalid_input`, `details.reason` `invalid_cursor`). A file whose size or date changes meanwhile may appear twice or not at all when sorting by it. There is no total. A server whose storage service does not have these pages yet gives `invalid_response`.

`list` stays as it was: an array by name, with `offset`.

### Uploads and paths

The type sent is the `Blob`'s, `text/plain` for text, binary otherwise; `contentType` overrides it. A path with an empty, `.` or `..` segment is refused before anything is sent (`invalid_input`). `download` on `getPublicUrl` and `createSignedUrl` makes the browser save the file, under the given name if there is one.

### Signed URLs

```ts
// Download link valid for 1 hour (7 days at most), for an <img> or a third party, without a key.
const { data } = await photos.createSignedUrl('alice/cat.jpg', 3600);
const { data: links } = await photos.createSignedUrls(['a.jpg', 'b.jpg'], 3600);

// Server side: an upload link, valid for 2 hours and only once.
const { data: upload } = await photos.createSignedUploadUrl('alice/avatar.png');
// Client side, with the token received:
await photos.uploadToSignedUrl('alice/avatar.png', upload.token, file);
```

Creating a download link requires being able to read the file. The link targets this exact content: it answers 404 as soon as the file is replaced or deleted. A signed upload runs with the identity of whoever created the link: policies decide when the file arrives. A wrong, expired or already used token gives `invalid_signature`.

### Buckets

Buckets are managed with the `service_role` key, server side:

```ts
await baseveo.storage.createBucket('photos', {
  public: false,
  fileSizeLimit: 5_000_000, // bytes
  allowedMimeTypes: ['image/*'],
});
await baseveo.storage.updateBucket('photos', { fileSizeLimit: null }); // null removes the limit
const { data: bucket } = await baseveo.storage.getBucket('photos');
await baseveo.storage.emptyBucket('photos'); // { deleted }
await baseveo.storage.deleteBucket('photos'); // empty only
```

A file too large for its bucket gives `file_too_large`, a refused type `invalid_input` with `details.reason` `content_type_not_allowed`. Who reads and writes which files is decided by policies on `storage.objects` (see `baseveo-storage/README.md`).

## Generated types

`baseveo gen types -o src/database.ts` (see `baseveo-cli`) writes a zod schema per table and view, and a definition per function: `baseveo.from('todos', todosRow)` checks and types the rows, `baseveo.rpc(addTodoFunction, { title })` the arguments and the result.

## Numbers

`numeric` (`decimal`) and `bigint` values arrive as strings holding every digit, from the rest API and from Realtime, with or without a schema: a JavaScript number would round an amount in a sum, and a `bigint` key beyond 2^53 (`9007199254740993` becomes `9007199254740992`). `smallint`, `integer`, `real` and `double precision` stay numbers, `null` stays `null`, and `json` and `jsonb` arrive as they are stored. `baseveo gen types` types these columns, arguments and results as strings; see [Numbers](https://github.com/Baseveo/baseveo-rest#numbers) in baseveo-rest for the rule.

Send them as strings too: `.eq('id', '9223372036854775807')`, `.insert({ amount: '19.90' })`, `rpc(refundFunction, { amount: '19.90' })`. When a schema gives the column or argument as a string, a call that holds an integer beyond 2^53 there fails with `unsafe_integer` and sends nothing, since that number has already lost digits. Without a schema, values go out as they are, unchecked.

Convert explicitly, with the precision the code needs:

```ts
const id = BigInt(payment.id); // a JavaScript bigint, exact
const shown = Number(payment.amount).toFixed(2); // a number: fine to display, rounded beyond 15 digits
const total = new Decimal(payment.amount).times(3).toFixed(2); // exact, with a decimal library such as decimal.js
```

Sums and totals are simplest in SQL, in a view or a function that returns them as `numeric`.

Code written when these values were JSON numbers breaks in three ways. A schema with `z.number()` for such a column now gives `invalid_response`: run `baseveo gen types` again, or write `z.string()`. Arithmetic and comparisons on the raw values (`payment.amount + 1`, `todo.id === 4`) now concatenate or compare strings: convert first. And a function that returns a `bigint`, such as one returning `count(*)`, answers a string.

## Realtime

```ts
const subscription = baseveo.realtime.subscribe(
  { table: 'notes', event: 'INSERT', filter: 'owner=eq.42' }, // event: '*' by default
  {
    onChange: (change) => console.log(change.event, change.record, change.old_record),
    onStatus: (status) => {
      if (status.status === 'missed') reload(); // changes lost during a disconnection
      if (status.status === 'error') console.error(status.error.code);
    },
  },
);
subscription.unsubscribe();
```

A single WebSocket connection, opened on the first subscription and closed after the last one. It sends the signed-in user's token and follows sign-in, refresh and sign-out; if the token cannot be refreshed, subscriptions fail instead of continuing anonymously. After a disconnection, the client reconnects, resubscribes and reports `missed`. A zod schema as the third argument checks and types `record`.

The table must be in the `baseveo_realtime` publication (see `baseveo-realtime/README.md`).

### In the pages of a server-rendered application

With [`@baseveo/ssr`](packages/ssr/README.md), the page holds no session: its application's server gives it tokens that only realtime accepts. Name the route that does:

```ts
const baseveo = createClient({ url, apiKey: anonKey, realtimeTokenUrl: '/realtime-token' });
```

The client calls it with `POST` when it connects, and again before the token expires. When the server cannot answer, it asks again after 1 second, then up to 30. When the server refuses, as for an ended session, subscriptions fail with that error. When it answers `null`, for a visitor who is not signed in, they run with the `anon` role.

### Outside a browser

On a server (Node.js, Deno, Bun), realtime needs an `openSocket` that sets the headers it is given: they carry the API key. A browser's `WebSocket` cannot set headers, so there the key goes in the URL, which is fine for the anon key, the only one a browser should hold. Outside a browser the key may be the `service_role` key, and URLs end up in the access logs of proxies and CDNs, so the SDK never puts it there: without `openSocket`, subscriptions fail with `websocket_headers_required` and channels close with it, before any connection is made. With the [`ws`](https://github.com/websockets/ws) package:

```ts
import WebSocket from 'ws';
import { createClient, type OpenSocket } from '@baseveo/baseveo-js';

const openSocket: OpenSocket = (url, handlers, headers) => {
  const socket = new WebSocket(url, { headers });
  socket.on('open', () => handlers.open());
  socket.on('message', (data, isBinary) => {
    if (!isBinary) handlers.message(data.toString());
  });
  socket.on('close', () => handlers.close());
  return { send: (data) => socket.send(data), close: () => socket.close() };
};

const baseveo = createClient({ url, apiKey: serviceRoleKey, openSocket });
```

The gateway refuses the `service_role` key in the URL anyway, with `key_not_allowed_in_query`.

### Channels: broadcast and presence

```ts
const room = baseveo.realtime
  .channel('room:42', { private: true, presenceKey: user.id }) // everything is optional
  .on('broadcast', { event: 'typing' }, ({ payload }) => showTyping(payload))
  .on('presence', { event: 'sync' }, () => render(room.presenceState()))
  .on('presence', { event: 'join' }, ({ key, entries }) => console.log(key, 'joined', entries))
  .subscribe((status) => {
    if (status.status === 'joined') void room.track({ status: 'online' });
    if (status.status === 'closed') console.error(status.error.details.reason); // refused or revoked
  });

await room.send({ event: 'typing', payload: { user: user.id } });
room.unsubscribe();
```

`event: '*'` receives every broadcast. Options: `private` (the RLS policies of `realtime.messages` decide, see `baseveo-realtime/README.md`), `self` (receive one's own broadcasts), `ack` (`send` waits until the server has distributed the message, and returns its refusal), `presenceKey` (groups the connections of the same user). `track` and `untrack` always wait for the server's confirmation; a `track` made before joining is shared on join, and again after each reconnection. `presenceState()` gives, per key, the `{ presence_ref, payload }` entries. A channel refused or closed by the server (rights removed after an identity change) receives `closed` and is not rejoined; other errors arrive as `error` and leave the channel open. Subscriptions and channels share the same connection.

## Checking

```bash
pnpm install && pnpm check
```

Runs Prettier, ESLint, the type check, the unit tests (Vitest, without network) then the build.

```bash
pnpm test:browser
```

Builds the SDK, then checks in headless Chrome, against a local server that never finishes its answers, that cancelling a call closes its connection. `CHROME_PATH` names another browser than the installed Google Chrome.

Integration tests against the `baseveo-infra` stack running locally. They require the `todos` table from `baseveo-rest/README.md` (`SELECT`, `INSERT`, `UPDATE`, `DELETE` privileges for `authenticated`), create test accounts on each run, a bucket they delete at the end, and join channels with random names. The second factor and anonymous sign-in tests are skipped if the stack does not have `MFA_ENCRYPTION_KEY` and `ANONYMOUS_SIGN_IN_ENABLED=true`:

```bash
set -a; . ../baseveo-infra/compose/.env; set +a
BASEVEO_URL=http://localhost:8000 BASEVEO_ANON_KEY="$ANON_KEY" BASEVEO_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" pnpm test:integration
```

`pnpm test:ssr` runs the tests of `@baseveo/ssr` against such a stack, with two applications in `SSR_APPLICATION_KEYS`; the variables are listed in `packages/ssr/src/stack.integration.test.ts`.

The `integration` workflow runs the same suites in CI against published artifacts only: the CLI of one Baseveo release, checked against its `SHA256SUMS`, starts the images of that version with second factors, anonymous sign-in and the edge functions of `.github/e2e/functions` turned on, and creates the `todos` table with a migration (`.github/integration/todos.sql`). A skipped test fails the run, since every feature is turned on. The stack's logs and the test results are kept as the run's artifact for 30 days. It runs before every SDK release and is started by hand for a Baseveo release candidate (Actions, integration, Run workflow, with the version such as `v1.0.0-rc.1`).

### End-to-end tests from source

Run `pnpm test:e2e` in this checkout after `pnpm install`. The parent directory must also contain `baseveo-cli`, `baseveo-studio`, and the six service repositories (gateway, auth, rest, realtime, storage and meta). With `baseveo-functions` too, on a machine that `baseveo doctor` accepts, it also deploys the [edge functions](#edge-functions) of `.github/e2e/functions` and tests them. To use another source directory, run `pnpm test:e2e /path/to/sources`. Install Go as specified in the CLI's `go.mod`, Docker with Compose, OpenSSL and Google Chrome. Leave loopback ports 54400–54402 free.

It also installs both packed packages in an empty project, compiles the example application of `@baseveo/ssr` there, and uses it over HTTP.

The script builds the CLI and starts a disposable project with `start --source`. It applies the todos migration, adds the table to the Realtime publication and runs the integration suite with MFA and anonymous sign-in enabled. Skipped tests fail the run. An additional test checks that Bob receives only his own insert over WebSocket, then opens Studio in headless Chrome with Playwright, checks the Meta catalog request and reads both users' rows in the table editor. On exit the script removes the project's containers, volumes, local images and temporary files.

The `e2e` workflow tests the SDK checkout against the other repositories' `main` revisions on SDK pushes to `main`, pull requests, nightly at 03:37 UTC and on manual runs. The same workflow runs on pull requests in each of the other eight repositories, using the proposed merge for the caller. The job summary records the source revisions. The release workflow continues to test published artifacts separately.

## Releasing

The SDK and `@baseveo/ssr` have the same version and are published together, from one tag. `@baseveo/ssr` depends on exactly that version of the SDK.

1. Set `version` in `package.json` and in `packages/ssr/package.json` to the new version (`1.2.0`, or `1.2.0-rc.1` for a pre-release) in a pull request, and merge it.
2. A member of the `core` team, the only one allowed to create a `v*` tag, tags the merge commit after checking it:
   - it is on `main`: `git fetch origin && git merge-base --is-ancestor <sha> origin/main`. This proves nothing else, since `core` can push to `main` without a pull request;
   - it was merged through a pull request: `gh api repos/Baseveo/baseveo-js/commits/<sha>/pulls` lists it;
   - its checks on `main` passed: `gh api repos/Baseveo/baseveo-js/commits/<sha>/check-runs --jq '.check_runs[] | [.name, .conclusion]'`.

   From 1.0, first obtain the [signed SDK qualification](https://github.com/Baseveo/.github/blob/main/RELEASE-QUALIFICATION.md) for the exact archive, source revision and platform integration target. Then `git tag -a v1.2.0 -m v1.2.0 <sha> && git push origin v1.2.0`. GitHub's release form can create the tag too, on `main` while `<sha>` is its last commit: the workflow then fills in the notes.

3. `release.yml` checks that the tag matches both `package.json`, runs `pnpm check` and the integration suite against the latest Baseveo release (from 1.0, the one named by the qualification), then waits for the approval of the `npm` environment, publishes the packed archives to npm, the SDK first, and creates the GitHub release. A published version never changes: if something is wrong, release the next one. If only one package was published, run the failed job again: it publishes what is missing.

npm accepts a trusted publisher only for a package that exists. The first version of a new package therefore needs a granular token limited to the `@baseveo` scope, saved as the secret `NPM_TOKEN` of the `npm` environment. Once it is published, set its trusted publisher on npmjs.com (repository `baseveo/baseveo-js`, workflow `release.yml`, environment `npm`), then delete the secret and revoke the token.

## Planned work

What is planned, and the known gaps, are described in the [issues of this repository](https://github.com/Baseveo/baseveo-js/issues). This README describes only what exists.

## License

Apache-2.0, see `LICENSE`. Contributions are signed off with `git commit -s` (DCO), see [CONTRIBUTING.md](https://github.com/Baseveo/.github/blob/main/CONTRIBUTING.md).
