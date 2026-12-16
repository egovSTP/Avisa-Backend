import base from './jest.config.js';

/**
 * End-to-end tests (T8.3): against staging through the PDI, on demand only, never in the
 * pull-request CI. They live in tests/e2e and are named *.e2e.test.ts; their environment
 * is in tests/e2e/config.ts and docs/pdi.md.
 * @type {import('jest').Config}
 */
export default {
  ...base,
  roots: ['<rootDir>/tests/e2e'],
  testMatch: ['**/*.e2e.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  testTimeout: 30_000,
  // One stream, one test person: the tests run in order.
  maxWorkers: 1,
};
