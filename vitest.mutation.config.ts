import { defineConfig } from 'vitest/config';
import { DEFAULT_TEST_DATABASE_URL, siblingDatabaseUrl } from './test/setup/databases.js';
import base from './vitest.config.js';

/**
 * Vitest as Stryker runs it (`npm run test:mutation`, see stryker.config.mjs and docs/TESTING.md,
 * «Мутационное тестирование»). Stryker starts several test runners at once, each a Vitest of its
 * own with workers numbered from 1: without this they would all reset `manyplug_test_w1`. Each
 * runner gets its own family of databases (`manyplug_test_m2_w1`…) next to `TEST_DATABASE_URL`.
 */
const runner = process.env.STRYKER_MUTATOR_WORKER;
if (runner !== undefined) {
  const current = process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
  if (!/_m\d+$/.test(new URL(current).pathname)) {
    process.env.TEST_DATABASE_URL = siblingDatabaseUrl(current, `m${runner}`);
  }
}

const tests: string[] = JSON.parse(process.env.MUTATION_TESTS ?? '[]');
if (tests.length === 0)
  throw new Error('Run through `npm run test:mutation` (stryker.config.mjs names the tests)');

// Spread, not mergeConfig: that would add these tests to the base config's list instead of replacing it.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    // The tests of the chosen mutation groups (stryker.config.mjs, GROUPS).
    include: tests,
    // Several runners work at once: two workers each keep the machine from drowning.
    maxWorkers: 2,
  },
});
