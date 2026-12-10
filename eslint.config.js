import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const PRISMA_BOUNDARY_MESSAGE =
  'Only src/db may import the Prisma client. Use a repository that lives in src/db instead.';

export default defineConfig(
  { ignores: ['dist/', 'coverage/', 'docs/', 'src/db/generated/'] },

  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  // Config files (jest.config.js, eslint.config.js) are plain JS outside the TS project.
  { files: ['**/*.js'], extends: [tseslint.configs.disableTypeChecked] },

  // Prisma boundary: the database client is reachable only from src/db.
  // Covers @prisma/client and a client generated inside src/db (Prisma's custom output).
  {
    files: ['**/*.ts'],
    ignores: ['src/db/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: '@prisma/client', message: PRISMA_BOUNDARY_MESSAGE }],
          patterns: [
            {
              group: ['@prisma/client/*', '**/db/generated', '**/db/generated/**'],
              message: PRISMA_BOUNDARY_MESSAGE,
            },
          ],
        },
      ],
    },
  },

  prettier,
);
