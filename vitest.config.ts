import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Integration tests need a running stack; they have their own config.
    exclude: ['src/**/*.integration.test.ts'],
  },
});
