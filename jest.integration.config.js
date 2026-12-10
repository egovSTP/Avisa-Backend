import base from './jest.config.js';

/**
 * Integration tests: real PostgreSQL (Testcontainers) and Mailpit, never mocks.
 * They live in tests/integration and are named *.int.test.ts.
 * @type {import('jest').Config}
 */
export default {
  ...base,
  roots: ['<rootDir>/tests/integration'],
  testMatch: ['**/*.int.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  testTimeout: 60_000,
};
