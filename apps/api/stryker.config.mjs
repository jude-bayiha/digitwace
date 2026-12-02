export default {
  mutator: { excludedMutations: ['StringLiteral'] },
  mutate: ['src/input.ts'],
  ignorePatterns: ['**', '!src/input.ts', '!src/errors.ts', '!test/input.test.cjs', '!tsconfig*.json', '!package.json'],
  testRunner: 'command',
  commandRunner: { command: 'tsc -p tsconfig.mutation.json && node --test test/input.test.cjs' },
  coverageAnalysis: 'off',
  concurrency: 4,
  reporters: ['clear-text', 'progress', 'html', 'json'],
  thresholds: { high: 100, low: 100, break: 100 },
};
