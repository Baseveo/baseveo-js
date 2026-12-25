# baseveo-js

Baseveo's TypeScript client SDK. It only talks to the gateway (`baseveo-gateway`), never directly to the services. Usage in `README.md`.

## Commands

- `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm format`
- `pnpm check`: everything, to run before handing in a change
- `pnpm test:browser`: cancellation in Chrome, against a local server; `CHROME_PATH` for another Chromium
- `pnpm test:ssr`: `@baseveo/ssr` against a running stack; variables at the top of `packages/ssr/src/stack.integration.test.ts`
- `pnpm test:integration`: against a running stack (`baseveo-infra`), variables in `README.md`
- CI (`.github/workflows/check.yml`, on every push to `main` and every pull request): `pnpm check`, `pnpm test:browser`
- End-to-end (`.github/workflows/e2e.yml`): `pnpm test:e2e` builds a disposable source stack, runs integration tests and checks Realtime and Studio in Chrome. See README for prerequisites and triggers.
- Integration (`.github/workflows/integration.yml`, by hand or from `release.yml`): `pnpm test:integration` against a stack started by the published CLI of one Baseveo version, with MFA and anonymous sign-in on; a skipped test fails it; logs and results kept as an artifact
- Release (`.github/workflows/release.yml`, on a `vX.Y.Z` tag that matches both `package.json`): checks, integration suite against the latest Baseveo release, `npm publish` of both packages with provenance through trusted publishing (OIDC), in the `npm` environment (tags `v*.*.*` only) that the trusted publisher on npmjs.com names, then the GitHub release; only the `core` team can create a `v*` tag (ruleset `release tag creation`); procedure in `README.md`
- DCO (`.github/workflows/dco.yml`, on every pull request): fails if a commit is not signed off by its own author; rules in `CONTRIBUTING.md` of `Baseveo/.github`
- Security (`.github/workflows/security.yml`, on every push to `main`, every pull request and every Monday): `pnpm audit --prod`, gitleaks on the whole history and zizmor on the workflows, through the workflow shared in `Baseveo/.github` and pinned to one of its commits; false positives of gitleaks go in `.gitleaksignore`

## Structure

- `src/http.ts`: transport (`apikey` and `Authorization` headers, JSON or file body, JSON or Blob response), `BaseveoError` and its `details`, `Result` type, `RequestOptions` (signal and timeout) and what applies them: `Transport.bounded`, `unlessInterrupted`
- `src/auth.ts`: session, token refresh, storage
- `src/rest.ts`: `QueryBuilder`, which writes `baseveo-rest`'s query syntax
- `src/storage.ts`: buckets and files; paths are escaped segment by segment and `.` or `..` refused, which the URL parser would resolve
- `src/realtime.ts`: `RealtimeClient`, one WebSocket shared by subscriptions, token sent in an `auth` message, reconnection with backoff
- `src/functions.ts`: edge functions; the contract is `functions.md` in `Baseveo/baseveo-functions`. Not to be confused with `src/rpc.ts`, which calls Postgres functions
- `src/client.ts`: `createClient`, ties auth, rest, storage, functions and realtime together
- `src/realtime-token.ts`: realtime tokens given by the server of an application, for its pages
- `src/internal.ts`: what `@baseveo/ssr` shares with the SDK, exported as `@baseveo/baseveo-js/internal`; not a public API
- `packages/ssr`: `@baseveo/ssr`, sessions for server-rendered applications (`server.ts` is its entry, `gateway-fetch.ts` adds the session and the application key to the SDK's requests); `example/` is an application that the tests use, not published. Both packages have the same version and are released together
- `src/test-support/`: fake `fetch` for tests, excluded from the build

## Rules not to break

- Server and network errors are returned in `{ data, error }`, never thrown. Only invalid `createClient` options throw (ZodError).
- Every server response and every stored session goes through a zod schema before being used.
- A request (table or file) whose token could not be refreshed fails: it never goes out anonymously instead.
- Realtime follows the same rule: if the token cannot be refreshed, the connection is closed and subscriptions fail.
- Only one refresh in flight at a time, across the tabs that share a storage key too (Web Locks), and the stored session is read again before refreshing: the server revokes the session if a refresh token is used twice.
- A refresh takes no signal and no timeout: a call only bounds its own wait for it. Its answer is dropped if the session changed meanwhile.
- Every method that calls the server takes `RequestOptions` and passes them on; a method made of several requests runs them in one `Transport.bounded`. The SDK never sends a request twice by itself.

### In `packages/ssr`

- The contract is `ssr-sessions.md` in `Baseveo/baseveo-docs`: change it first.
- A session that cannot be read or checked is an error, never a visitor. The cookie is deleted on sign-out only.
- Nothing about a visitor outlives their request: `BaseveoServer` holds settings only.
- A change needs an unsafe method and an `Origin` that equals a trusted one; only the OAuth return works in a GET, with the cookie of its attempt.
- The credential and the application key never appear in an error, a URL or a returned value.

## Conventions

- ES modules, `strict`, never `any` or `@ts-ignore`. External inputs validated with zod.
- One file per domain (`auth.ts`, `rest.ts`, `storage.ts`, then `realtime.ts`), re-exported by `index.ts`.
- Response fields keep the server's names (`access_token`, `expires_at`): no conversion. Only exception: the SQLSTATE, sent as `code`, becomes `details.sqlState`, because `code` is the error's name in `BaseveoError`.
- JSDoc on everything exported.
- Vitest tests next to the code (`*.test.ts`), Arrange-Act-Assert, without network, simulated clock. Integration tests in `*.integration.test.ts`.
