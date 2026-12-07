# baseveo-js

SDK client TypeScript de Baseveo. Il ne parle qu'au gateway (`baseveo-gateway`), jamais directement aux services. Usage dans `README.md`.

## Commandes

- `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm format`
- `pnpm check` : tout, à lancer avant de rendre une modification
- `pnpm test:integration` : contre une pile lancée (`baseveo-infra`), variables dans `README.md`
- CI (`.github/workflows/check.yml`, à chaque push sur `main` et pull request) : `pnpm check` ; `pnpm test:integration` n'y tourne pas, faute de pile lancée

## Structure

- `src/http.ts` : transport (en-têtes `apikey` et `Authorization`, corps JSON ou fichier, réponse JSON ou Blob), `BaseveoError` et ses `details` (décision 0016), type `Result`
- `src/auth.ts` : session, renouvellement du jeton, stockage
- `src/rest.ts` : `QueryBuilder`, qui écrit la syntaxe de requête de `baseveo-rest`
- `src/storage.ts` : buckets et fichiers ; les chemins sont échappés segment par segment et `.` ou `..` refusés, que le parseur d'URL résoudrait
- `src/realtime.ts` : `RealtimeClient`, une WebSocket partagée par les abonnements, jeton envoyé dans un message `auth`, reconnexion avec backoff
- `src/client.ts` : `createClient`, relie auth, rest, storage et realtime
- `src/test-support/` : faux `fetch` des tests, exclu de la compilation

## Règles à ne pas casser

- Les erreurs du serveur et du réseau sont renvoyées dans `{ data, error }`, jamais levées. Seules les options invalides de `createClient` lèvent (ZodError).
- Toute réponse du serveur et toute session stockée passent par un schéma zod avant d'être utilisées.
- Une requête (table ou fichier) dont le jeton n'a pas pu être renouvelé échoue : elle ne part jamais en anonyme à la place.
- Le temps réel suit la même règle : si le jeton ne peut pas être renouvelé, la connexion est fermée et les abonnements échouent.
- Un seul refresh en vol à la fois : le serveur révoque la session si un refresh token sert deux fois.

## Conventions

- ES modules, `strict`, jamais `any` ni `@ts-ignore`. Entrées externes validées avec zod.
- Un fichier par domaine (`auth.ts`, `rest.ts`, `storage.ts`, puis `realtime.ts`), réexporté par `index.ts`.
- Les champs des réponses gardent les noms du serveur (`access_token`, `expires_at`) : pas de conversion. Seule exception : le SQLSTATE, envoyé sous `code`, devient `details.sqlState`, car `code` est le nom de l'erreur dans `BaseveoError`.
- JSDoc sur tout ce qui est exporté.
- Tests Vitest à côté du code (`*.test.ts`), Arrange-Act-Assert, sans réseau, horloge simulée. Tests d'intégration dans `*.integration.test.ts`.
