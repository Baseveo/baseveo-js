# baseforge-js

SDK client TypeScript de Baseforge, publié sur npm sous `@baseforge/baseforge-js`.

```ts
import { createClient } from '@baseforge/baseforge-js';

const baseforge = createClient({ url: 'https://<projet>.baseforge.dev', apiKey: '<clé publique>' });
```

## Vérifier

```bash
pnpm install && pnpm check
```

Lance Prettier, ESLint, le type-check, Vitest puis la compilation.
