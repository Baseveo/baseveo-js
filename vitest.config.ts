import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Integration tests need a running stack, browser tests Chrome; they have their own config.
    exclude: ['src/**/*.integration.test.ts', 'src/**/*.browser.test.ts'],
  },
});
