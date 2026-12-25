import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

function source(path: string): string {
  return fileURLToPath(new URL(path, import.meta.url));
}

/** The sources of the SDK for `@baseveo/ssr`, as `packages/ssr/tsconfig.json` says. */
export const ssrAliases = [
  { find: /^@baseveo\/baseveo-js\/internal$/, replacement: source('src/internal.ts') },
  { find: /^@baseveo\/baseveo-js$/, replacement: source('src/index.ts') },
  { find: /^@baseveo\/ssr$/, replacement: source('packages/ssr/src/index.ts') },
];

export default defineConfig({
  resolve: { alias: ssrAliases },
  test: { include: ['packages/ssr/src/**/*.integration.test.ts'] },
});
