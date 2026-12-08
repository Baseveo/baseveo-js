# baseveo-js

SDK client TypeScript de Baseveo, publié sur npm sous `@baseveo/baseveo-js`. Il parle au gateway d'un projet : authentification (`/auth/v1`), tables (`/rest/v1`), fichiers (`/storage/v1`) et temps réel (`/realtime/v1`).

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

Chaque appel renvoie `{ data, error }`, jamais les deux. Les erreurs du serveur ou du réseau ne lèvent pas d'exception : `error` est un `BaseveoError` avec `status` (0 sans réponse), `code` (`invalid_grant`, `permission_denied`, `network_error`…), `message`, `details` et `requestId`.

`requestId` est l'identifiant que le gateway a donné à la requête (`X-Request-Id`) ; il retrouve la requête dans les logs, à joindre à un signalement d'`internal_error`. Il est absent quand aucune réponse n'est arrivée.

`details` reprend ce que le serveur dit de plus (décision 0016 de baseveo-docs), chaque champ seulement s'il est présent : `reason` (cas précis, comme `unknown_column` ou `token_expired`), `parameter` (partie de la requête en cause), `position`, `expected` (valeurs acceptées), `suggestion`, et pour une erreur de Postgres `sqlState`, `detail`, `hint`, `table`, `column`, `constraint` et `columns`. Le serveur envoie le SQLSTATE sous le nom `code` : le SDK le renomme `sqlState`, puisque `code` y est déjà le nom de l'erreur. Les `reason` de chaque service sont listées dans son README.

```ts
const { error } = await client.from('todos').select('titel');
if (error?.details.reason === 'unknown_column') {
  console.log(`colonne inconnue, voulais-tu dire ${error.details.suggestion} ?`);
}
```

```ts
const { data, error } = await baseveo.from('todos').select();
if (error) {
  console.error(error.code, error.message);
}
```

## Authentification

```ts
await baseveo.auth.signUp({ email, password, data: { name: 'Alice' } }); // crée le compte et connecte
await baseveo.auth.signInWithPassword({ email, password });
const { data: user } = await baseveo.auth.getUser();
await baseveo.auth.updateUser({ data: { theme: 'dark', lang: null } }); // lang est retirée
await baseveo.auth.updateUser({ email: newEmail }); // confirmé par le lien envoyé à newEmail
await baseveo.auth.signOut(); // ou { scope: 'global' }, ou { scope: 'others' } qui garde celle-ci
const { data: settings } = await baseveo.auth.getSettings(); // fournisseurs, emails, confirmation

const unsubscribe = baseveo.auth.onAuthStateChange((event, session) => {
  // SIGNED_IN, SIGNED_OUT, TOKEN_REFRESHED, USER_UPDATED ou MFA_CHALLENGE_VERIFIED
});
```

`data` devient `user_metadata`, que l'utilisateur écrit lui-même ; `app_metadata` ne s'écrit qu'avec la clé `service_role`. Les deux sont limitées à 4 Kio et voyagent dans le jeton d'accès, où les politiques RLS les lisent par `baseveo.user_metadata()` et `baseveo.app_metadata()`. Seul `app_metadata` convient pour décider d'un accès. Un changement n'atteint le jeton qu'au renouvellement : appeler `refreshSession()` après `updateUser({ data })` pour que les politiques le voient. `updateUser` met à jour l'utilisateur de la session et annonce `USER_UPDATED`.

Un changement d'adresse garde l'adresse actuelle jusqu'au lien envoyé à la nouvelle, qui est montrée en attendant dans `user.new_email`. Il demande l'envoi d'emails côté serveur (`email_disabled` sinon) et répond `rate_limited` s'il suit le précédent de moins d'une minute.

### Second facteur (TOTP)

Demande `MFA_ENCRYPTION_KEY` côté serveur (`mfa_enabled` dans `getSettings()`, `mfa_disabled` sinon).

```ts
const { data: enrolment } = await baseveo.auth.mfa.enroll({
  friendlyName: 'Téléphone',
  issuer: 'Mon app',
});
// enrolment.totp.qr_code : image SVG à mettre dans un <img> ; secret et uri montrés une seule fois
await baseveo.auth.mfa.challengeAndVerify({ factorId: enrolment.id, code }); // session passée en aal2
const { data: level } = await baseveo.auth.mfa.getAuthenticatorAssuranceLevel();
if (level.currentLevel === 'aal1' && level.nextLevel === 'aal2') {
  // l'utilisateur a un facteur vérifié : lui demander un code
}
await baseveo.auth.mfa.listFactors(); // { all, totp }, sans appel réseau
await baseveo.auth.mfa.unenroll({ factorId });
```

Un code juste vérifie le facteur, élève la session à `aal2` et remplace la session gardée. Un code faux répond `mfa_verification_failed`, avec la raison dans `error.details.reason` (`invalid_code`, `challenge_expired`, `too_many_attempts`…). Une fois un facteur vérifié, changer de mot de passe ou d'adresse, ajouter ou retirer un facteur demandent une session `aal2` (`insufficient_aal` sinon). Les politiques RLS lisent le niveau par `baseveo.aal()`.

### Connexion anonyme

Demande `ANONYMOUS_SIGN_IN_ENABLED=true` côté serveur (`anonymous_sign_in_disabled` sinon).

```ts
const { data } = await baseveo.auth.signInAnonymously({ data: { cart: 3 } }); // user.is_anonymous, email null
await baseveo.auth.updateUser({ email }); // le lien envoyé à cette adresse convertit le compte, même id
```

Un utilisateur anonyme a le rôle `authenticated` : les politiques le distinguent par `baseveo.is_anonymous()`. Il ne peut ni choisir de mot de passe avant d'avoir une adresse, ni ajouter de second facteur (`anonymous_user`).

### Administration

Sur un serveur seulement, avec la clé `service_role` : les autres rôles reçoivent `forbidden`. Ces appels partent avec la clé d'API, même si un utilisateur est connecté sur ce client.

```ts
const admin = createClient({ url, apiKey: serviceRoleKey }).auth.admin;
await admin.listUsers({ page: 1, perPage: 50, email: 'example.com' }); // { users, total }, ou { anonymous: true }
await admin.createUser({ email, password });
await admin.getUserById(id);
await admin.updateUserById(id, { appMetadata: { plan: 'pro' }, banDuration: '24h' });
await admin.deleteUser(id, { soft: true }); // garde la ligne, libère l'adresse
await admin.generateLink({ type: 'recovery', email }); // { action_link, email_otp, … }, sans email
await admin.inviteUserByEmail(email, { data: { team: 'ops' } });
await admin.deleteFactor({ userId: id, factorId }); // pour un utilisateur qui a perdu son téléphone
```

`updateUserById` accepte `email` (appliquée et confirmée aussitôt), `password` et `banDuration` (qui ferment toutes les sessions ; `none` lève le bannissement), `emailConfirm`, `userMetadata` et `appMetadata`. Un utilisateur banni reçoit `user_banned` à la connexion. `generateLink` demande `SITE_URL` côté serveur et prend `type` `signup` (avec `password`), `invite`, `magiclink`, `recovery` ou `email_change` (avec `newEmail`).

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

Filtres :

- comparaison : `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `isDistinct`, `is` (`null`, `true`, `false`, `'unknown'`), `in` ;
- texte : `like`, `ilike` (`%` ou `*` comme joker), `likeAnyOf`, `likeAllOf`, `ilikeAnyOf`, `ilikeAllOf`, `regexMatch`, `regexIMatch` ;
- tableaux, plages et `jsonb` : `contains`, `containedBy`, `overlaps` (un tableau devient un tableau Postgres, un objet un document JSON), `rangeGt`, `rangeGte`, `rangeLt`, `rangeLte`, `rangeAdjacent` ;
- plein texte : `textSearch(colonne, requête, { type: 'plain' | 'phrase' | 'websearch', config: 'french' })` ;
- `not(colonne, opérateur, valeur)`, et `filter(colonne, opérateur, valeur)` pour écrire un filtre tel que le service le lit (`filter('tags', 'not.cs', '{urgent}')`).

Plusieurs filtres se combinent par ET ; `or('age.lt.18,age.gt.65')` combine par OU, avec des groupes `and(…)` imbriqués. `update` et `delete` exigent un filtre. Un nom de colonne peut être un chemin JSON (`eq('data->>name', 'chat')`), aussi dans `select` et `order` ; `select('id::text,data->>age::int')` convertit.

```ts
await baseveo
  .from('articles')
  .select('id,title')
  .textSearch('body', 'chat noir', { type: 'websearch', config: 'french' });
await baseveo
  .from('articles')
  .select()
  .contains('tags', ['chat', 'chien'])
  .ilikeAnyOf('title', ['*lait*', '*œuf*']);
```

Un autre schéma exposé par `baseveo-rest` (`DB_SCHEMAS`) se vise avec `schema` : `baseveo.schema('api').from('todos')`, `baseveo.schema('api').rpc('stats')`.

```ts
// Relations, depuis les clés étrangères : objet pour l'auteur, tableau pour les commentaires.
const { data, count } = await baseveo
  .from('posts')
  .select('title,author:users(email),comments(body)', { count: 'exact' })
  .eq('comments.approved', true)
  .order('id', { ascending: false, referencedTable: 'comments' })
  .limit(3, { referencedTable: 'comments' })
  .range(0, 19); // lignes 0 à 19 ; count : total des lignes qui passent les filtres

const { data: todo } = await baseveo.from('todos').select().eq('id', 4).single(); // objet, erreur sinon
const { data: maybe } = await baseveo.from('todos').select().eq('id', 4).maybeSingle(); // objet ou null

await baseveo
  .from('members')
  .upsert({ email: 'a@example.com', name: 'Ada' }, { onConflict: 'email' });
await baseveo.from('messages').insert({ body: 'bonjour' }, { returning: 'minimal' }); // sans relire
```

`upsert` met à jour les lignes dont la clé existe (ou les laisse avec `ignoreDuplicates: true`). `returning: 'minimal'` sur une écriture ne renvoie aucune ligne (`data` vaut `[]`) : le rôle n'a pas besoin de pouvoir lire la table. `single()` et `.maybeSingle()` sur une écriture l'annulent si elle ne touche pas exactement une ligne. Une écriture renvoie aussi les relations demandées dans `select`. `replace(ligne).eq('id', 4)` remplace une ligne entière, ou la crée : toutes les colonnes, filtrées par la clé primaire.

Sans schéma, une ligne est un `Record<string, unknown>`. Avec un schéma zod, chaque ligne est vérifiée et typée ; une ligne qui ne correspond pas donne une erreur `invalid_response` :

```ts
const todo = z.object({ id: z.number(), title: z.string() });
const { data } = await baseveo.from('todos', todo).select('id,title'); // data: { id: number; title: string }[] | null
```

## Fonctions

```ts
const { data } = await baseveo.rpc('add_todo', { title: 'lait' }); // data: unknown
const { data: total } = await baseveo.rpc('count_todos', {}, z.number()); // vérifié et typé
const { data: todo } = await baseveo.rpc(addTodoFunction, { title: 'lait' }); // définition générée
```

`rpc` appelle une fonction Postgres par `POST /rest/v1/rpc/{nom}` avec ses arguments nommés. Une fonction qui renvoie un ensemble répond un tableau, une fonction `void` répond `null`. Une définition écrite par `baseveo gen types` type les arguments et le résultat, et vérifie le résultat. Les droits sont ceux de l'utilisateur connecté : voir `baseveo-rest/README.md` pour accorder `EXECUTE`.

`{ get: true }` appelle en `GET`, arguments dans l'URL, dans une transaction en lecture seule : une fonction qui écrit échoue alors avec `method_not_allowed`. Un tableau en argument est envoyé en paramètre répété, ce qu'attend un argument `VARIADIC`.

L'appel part quand on l'attend : avant, une fonction qui renvoie des lignes accepte `select`, les filtres, `order`, la pagination, `single()` et `maybeSingle()`, et `{ count }` compte ses lignes :

```ts
const { data, count } = await baseveo
  .rpc('search_todos', { term: 'lait' }, z.array(todo), { get: true, count: 'exact' })
  .select('id,title')
  .eq('done', false)
  .order('id', { ascending: false })
  .range(0, 9);
```

## Fichiers

```ts
const photos = baseveo.storage.from('photos');

await photos.upload('alice/chat.jpg', file); // Blob, File, ArrayBuffer, Uint8Array ou texte
await photos.upload('alice/chat.jpg', file, {
  upsert: true, // remplace le fichier existant
  cacheControl: 'max-age=86400', // servi tel quel par l'URL publique
  metadata: { auteur: 'Alice' }, // objet JSON, 4 Kio au plus
});
const { data: blob } = await photos.download('alice/chat.jpg');
const { data: info } = await photos.info('alice/chat.jpg'); // taille, type, métadonnées
const { data: files } = await photos.list({ prefix: 'alice/', limit: 50 });
await photos.move('alice/chat.jpg', 'alice/minou.jpg'); // { destinationBucket } pour changer de bucket
await photos.copy('alice/minou.jpg', 'alice/copie.jpg'); // la copie a son propre contenu
await photos.remove('alice/minou.jpg');
await photos.remove(['alice/copie.jpg', 'alice/autre.jpg']); // jusqu'à 1000

const { data: url } = baseveo.storage.from('logos').getPublicUrl('logo.svg'); // bucket public, sans clé
```

Le type envoyé est celui du `Blob`, `text/plain` pour du texte, sinon binaire ; `contentType` le remplace. Un chemin avec un segment vide, `.` ou `..` est refusé avant tout envoi (`invalid_input`). `download` sur `getPublicUrl` et `createSignedUrl` fait enregistrer le fichier par le navigateur, sous le nom donné s'il en est un.

### URL signées

```ts
// Lien de lecture valable 1 heure (7 jours au plus), pour un <img> ou un tiers, sans clé.
const { data } = await photos.createSignedUrl('alice/chat.jpg', 3600);
const { data: links } = await photos.createSignedUrls(['a.jpg', 'b.jpg'], 3600);

// Côté serveur : un lien d'envoi, valable 2 heures et une seule fois.
const { data: upload } = await photos.createSignedUploadUrl('alice/avatar.png');
// Côté client, avec le jeton reçu :
await photos.uploadToSignedUrl('alice/avatar.png', upload.token, file);
```

Créer un lien de lecture demande de pouvoir lire le fichier. Le lien vise ce contenu précis : il répond 404 dès que le fichier est remplacé ou supprimé. Un envoi signé s'exécute avec l'identité de celui qui a créé le lien : les politiques décident à l'arrivée du fichier. Un jeton faux, expiré ou déjà utilisé donne `invalid_signature`.

### Buckets

Les buckets se gèrent avec la clé `service_role`, côté serveur :

```ts
await baseveo.storage.createBucket('photos', {
  public: false,
  fileSizeLimit: 5_000_000, // octets
  allowedMimeTypes: ['image/*'],
});
await baseveo.storage.updateBucket('photos', { fileSizeLimit: null }); // null retire la limite
const { data: bucket } = await baseveo.storage.getBucket('photos');
await baseveo.storage.emptyBucket('photos'); // { deleted }
await baseveo.storage.deleteBucket('photos'); // vide seulement
```

Un fichier trop grand pour son bucket donne `file_too_large`, un type refusé `invalid_input` avec `details.reason` `content_type_not_allowed`. Qui lit et écrit quels fichiers se décide par des politiques sur `storage.objects` (voir `baseveo-storage/README.md`).

## Types générés

`baseveo gen types -o src/database.ts` (voir `baseveo-cli`) écrit un schéma zod par table et vue, et une définition par fonction : `baseveo.from('todos', todosRow)` vérifie et type les lignes, `baseveo.rpc(addTodoFunction, { title })` les arguments et le résultat.

## Temps réel

```ts
const subscription = baseveo.realtime.subscribe(
  { table: 'notes', event: 'INSERT', filter: 'owner=eq.42' }, // event : '*' par défaut
  {
    onChange: (change) => console.log(change.event, change.record, change.old_record),
    onStatus: (status) => {
      if (status.status === 'missed') reload(); // changements perdus pendant une coupure
      if (status.status === 'error') console.error(status.error.code);
    },
  },
);
subscription.unsubscribe();
```

Une seule connexion WebSocket, ouverte au premier abonnement et fermée après le dernier. Elle envoie le jeton de l'utilisateur connecté et suit connexion, renouvellement et déconnexion ; si le jeton ne peut pas être renouvelé, les abonnements échouent au lieu de continuer en anonyme. Après une coupure, le client se reconnecte, se réabonne et signale `missed`. Un schéma zod en troisième argument vérifie et type `record`.

La table doit être dans la publication `baseveo_realtime` (voir `baseveo-realtime/README.md`).

### Canaux : broadcast et présence

```ts
const room = baseveo.realtime
  .channel('room:42', { private: true, presenceKey: user.id }) // tout est facultatif
  .on('broadcast', { event: 'typing' }, ({ payload }) => showTyping(payload))
  .on('presence', { event: 'sync' }, () => render(room.presenceState()))
  .on('presence', { event: 'join' }, ({ key, entries }) => console.log(key, 'arrive', entries))
  .subscribe((status) => {
    if (status.status === 'joined') void room.track({ status: 'online' });
    if (status.status === 'closed') console.error(status.error.details.reason); // refusé ou révoqué
  });

await room.send({ event: 'typing', payload: { user: user.id } });
room.unsubscribe();
```

`event: '*'` reçoit tous les broadcasts. Options : `private` (les politiques RLS de `realtime.messages` décident, voir `baseveo-realtime/README.md`), `self` (recevoir ses propres broadcasts), `ack` (`send` attend que le serveur ait distribué le message, et rend son refus), `presenceKey` (regroupe les connexions d'un même utilisateur). `track` et `untrack` attendent toujours la confirmation du serveur ; un `track` fait avant l'entrée est partagé à l'entrée, et de nouveau après chaque reconnexion. `presenceState()` donne, par clé, les entrées `{ presence_ref, payload }`. Un canal refusé ou fermé par le serveur (droits retirés après un changement d'identité) reçoit `closed` et n'est pas rejoint de nouveau ; les autres erreurs arrivent en `error` et laissent le canal ouvert. Abonnements et canaux partagent la même connexion.

## Vérifier

```bash
pnpm install && pnpm check
```

Lance Prettier, ESLint, le type-check, les tests unitaires (Vitest, sans réseau) puis la compilation.

Tests d'intégration contre la pile de `baseveo-infra` lancée en local. Ils demandent la table `todos` de `baseveo-rest/README.md` (droits `SELECT`, `INSERT`, `UPDATE`, `DELETE` pour `authenticated`), créent deux comptes à chaque passage, un bucket qu'ils suppriment à la fin, et rejoignent des canaux aux noms tirés au hasard. Les tests du second facteur et de la connexion anonyme sont sautés si la pile n'a pas `MFA_ENCRYPTION_KEY` et `ANONYMOUS_SIGN_IN_ENABLED=true` :

```bash
set -a; . ../baseveo-infra/compose/.env; set +a
BASEVEO_URL=http://localhost:8000 BASEVEO_ANON_KEY="$ANON_KEY" BASEVEO_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" pnpm test:integration
```

## Pas encore fait

- Envoi en plusieurs parties et suivi de progression pour les gros fichiers.
- Liens et codes par email (`verify`, `resend`, `recover`, `otp`) et connexion OAuth : le service les sert, le SDK ne les appelle pas encore. Une inscription qui attend la confirmation de l'adresse échoue donc dans `signUp`, faute de session.
- Synchronisation de la session entre onglets : deux onglets qui renouvellent en même temps réutilisent le même refresh token, et le serveur révoque alors la session.
- Une valeur de liste `in` ne peut pas contenir de guillemet double, et `like` ne peut pas chercher un `*` littéral : la syntaxe du service n'a pas d'échappement.

## Licence

Apache-2.0, voir `LICENSE`. Contributions signées avec `git commit -s` (DCO), voir `baseveo-docs/CONTRIBUTING.md`.
