# baseforge-js

SDK client TypeScript de Baseforge. Il ne parle qu'au gateway (`baseforge-gateway`), jamais directement aux services.

## Commandes

- `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm format`
- `pnpm check` : tout, à lancer avant de rendre une modification

## Conventions

- ES modules, `strict`, jamais `any` ni `@ts-ignore`. Entrées externes validées avec zod.
- Un fichier par domaine (`client.ts`, puis `auth.ts`, `rest.ts`, `storage.ts`, `realtime.ts`), réexporté par `index.ts`.
- JSDoc sur tout ce qui est exporté.
- Tests Vitest à côté du code (`*.test.ts`), Arrange-Act-Assert, sans réseau.
