import globals from 'globals';
import js from '@eslint/js';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: globals.node,
    },
    plugins: {
      'simple-import-sort': simpleImportSort,
    },
    rules: {
      'simple-import-sort/imports': 'error',
      'simple-import-sort/exports': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports' },
      ],
    },
  },
  {
    // Backend code never imports frontend packages (see README, Rules for packages).
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@jrposada/client-*', 'react', 'react-native'],
              message:
                'Backend code never imports frontend packages (see README, Rules for packages).',
            },
          ],
        },
      ],
    },
  },
  {
    // An allowlist, so it also covers the frontend packages above.
    files: ['src/migrations/files/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex:
                '^(?!mongoose$)(?!@jrposada/server-migrations/migration$)(?!\\./(?!.*\\.\\.)).*',
              message:
                "A migration imports only @jrposada/server-migrations/migration, the driver's types and its own folder: anything else can change after it was applied.",
            },
            {
              regex: '^mongoose$',
              allowTypeImports: true,
              message:
                "A migration imports only the driver's types from mongoose: models change after it was applied.",
            },
          ],
        },
      ],
    },
  },
];
