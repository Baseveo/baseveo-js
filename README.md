# baseveo-js

SDK client TypeScript de Baseveo, publié sur npm sous `@baseveo/baseveo-js`. Il parle au gateway d'un projet : authentification (`/auth/v1`) et tables (`/rest/v1`).

Fait partie de Baseveo, une plateforme backend-as-a-service open source. Choix de conception : `baseveo-docs/decisions/0005-sdk-js.md`.

## Démarrer

```ts
import { createClient } from '@baseveo/baseveo-js';

const baseveo = createClient({
  url: 'http://localhost:8000',
  apiKey: '<clé anon>',
  storage: localStorage, // optionnel : garde la session entre deux chargements
});
```

La clé anon peut être livrée dans une app. La clé `service_role` contourne la RLS : uniquement côté serveur.

## Résultats et erreurs

Chaque appel renvoie `{ data, error }`, jamais les deux. Les erreurs du serveur ou du réseau ne lèvent pas d'exception : `error` est un `BaseveoError` avec `status` (0 sans réponse), `code` (`invalid_grant`, `permission_denied`, `network_error`…) et `message`.

```ts
const { data, error } = await baseveo.from('todos').select();
if (error) {
  console.error(error.code, error.message);
}
```

## Authentification

```ts
await baseveo.auth.signUp({ email, password }); // crée le compte et connecte
await baseveo.auth.signInWithPassword({ email, password });
const { data: user } = await baseveo.auth.getUser();
await baseveo.auth.signOut();

const unsubscribe = baseveo.auth.onAuthStateChange((event, session) => {
  // SIGNED_IN, SIGNED_OUT ou TOKEN_REFRESHED
});
```

Le jeton d'accès dure 15 minutes. Le SDK le renouvelle seul quand il lui reste moins de 30 secondes, avant la requête qui en a besoin, et une seule fois pour des appels simultanés. Un refresh refusé par le serveur déconnecte l'utilisateur ; une panne réseau garde la session.

Les requêtes sur les tables partent avec le jeton de l'utilisateur connecté, sinon avec la clé d'API.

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
  .insert([{ title: 'lait' }, { title: 'œufs' }])
  .select('id,title');
await baseveo.from('todos').update({ done: true }).eq('id', 4);
await baseveo.from('todos').delete().eq('id', 4);
```

Filtres : `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike` (`%` ou `*` comme joker), `is` (`null`, `true`, `false`, `'unknown'`), `in`, et `not(colonne, opérateur, valeur)`. Plusieurs filtres se combinent par ET. `update` et `delete` exigent un filtre.

Sans schéma, une ligne est un `Record<string, unknown>`. Avec un schéma zod, chaque ligne est vérifiée et typée ; une ligne qui ne correspond pas donne une erreur `invalid_response` :

```ts
const todo = z.object({ id: z.number(), title: z.string() });
const { data } = await baseveo.from('todos', todo).select('id,title'); // data: { id: number; title: string }[] | null
```

## Vérifier

```bash
pnpm install && pnpm check
```

Lance Prettier, ESLint, le type-check, les tests unitaires (Vitest, sans réseau) puis la compilation.

Tests d'intégration contre la pile de `baseveo-infra` lancée en local. Ils demandent la table `todos` de `baseveo-rest/README.md` (droits `SELECT`, `INSERT`, `UPDATE`, `DELETE` pour `authenticated`) et créent deux comptes à chaque passage :

```bash
set -a; . ../baseveo-infra/compose/.env; set +a
BASEVEO_URL=http://localhost:8000 BASEVEO_ANON_KEY="$ANON_KEY" BASEVEO_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" pnpm test:integration
```

## Pas encore fait

- Storage et realtime, en attente des services.
- Relations imbriquées, filtres `or`, upsert, comptage, appels `/rpc` : en attente de `baseveo-rest`.
- Synchronisation de la session entre onglets : deux onglets qui renouvellent en même temps réutilisent le même refresh token, et le serveur révoque alors la session.
- Une valeur de liste `in` ne peut pas contenir de guillemet double, et `like` ne peut pas chercher un `*` littéral : la syntaxe du service n'a pas d'échappement.
