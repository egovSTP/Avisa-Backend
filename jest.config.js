/**
 * Unit tests: fast, no database, no network.
 * Jest runs in native ESM mode (see README, "Module system"), so the test
 * script starts Node with --experimental-vm-modules.
 * @type {import('jest').Config}
 */
export default {
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/tests', '<rootDir>/tools'],
  testMatch: ['**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/integration/', '\\.e2e\\.test\\.ts$'],
  extensionsToTreatAsEsm: ['.ts'],
  // Source files import siblings as './x.js' (NodeNext); map them back to the .ts file.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: { '^.+\\.ts$': ['ts-jest', { useESM: true }] },
  clearMocks: true,
  // Coverage (npm run test:coverage, and in CI): application code only.
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.test.ts', '!src/db/generated/**'],
  coverageReporters: ['text-summary', 'lcov', 'json-summary'],
};
