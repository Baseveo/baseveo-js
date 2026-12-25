import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  // The e2e consumer is compiled by .github/e2e/run.sh against the packed SDK and a schema that
  // only exists there, so its imports do not resolve here.
  { ignores: ['**/dist', 'coverage', '.github/e2e/consumer', '.github/e2e/functions'] },
  {
    files: ['**/*.{js,ts}'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // With the sources of the SDK, not its build: example/tsconfig.json is for the packed packages.
    files: ['packages/ssr/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: false, project: 'packages/ssr/tsconfig.json' },
    },
  },
  {
    // Config files are plain JavaScript outside the TypeScript project.
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
