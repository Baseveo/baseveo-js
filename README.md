# baseveo-js

SDK client TypeScript de Baseveo, publié sur npm sous `@baseveo/baseveo-js`.

```ts
import { createClient } from '@baseveo/baseveo-js';

const baseveo = createClient({ url: 'https://<projet>.baseveo.dev', apiKey: '<clé publique>' });
```

## Vérifier

```bash
pnpm install && pnpm check
```

Lance Prettier, ESLint, le type-check, Vitest puis la compilation.
