import { defineConfig } from 'vitest/config';

import { ssrAliases } from './vitest.ssr.config.js';

export default defineConfig({
  resolve: { alias: ssrAliases },
  test: {
    include: ['src/**/*.test.ts', 'packages/ssr/src/**/*.test.ts'],
    // Integration tests need a running stack, browser tests Chrome; they have their own config.
    exclude: ['**/*.integration.test.ts', '**/*.browser.test.ts'],
  },
});
