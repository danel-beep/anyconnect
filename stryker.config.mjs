// Mutation testing of the security-critical modules (`npm run test:mutation`): Stryker changes the
// code one small edit at a time (a `<` becomes `<=`, a condition `true`, a call removed) and runs the
// tests that cover it; a mutant no test notices ("survived") is a check nobody tests.
// Not part of CI: a full run takes hours. See docs/TESTING.md, «Мутационное тестирование».
//
//   npm run test:mutation                          every group, one after another (long)
//   MUTATION_GROUP=crypto npm run test:mutation    one group
//   MUTATION_GROUP=crypto npm run test:mutation -- --mutate src/lib/crypto.ts:120-180   a few lines

/**
 * What is mutated, and the tests that guard it. Modules such as `crypto.ts` are imported by almost
 * every test, so letting Vitest pick the tests that import them would run the whole suite for each
 * mutant; each group names the tests that are meant to catch its mistakes instead. A new module
 * that decides who may do what (or keeps a secret) goes into a group, with its tests.
 */
export const GROUPS = {
  crypto: {
    mutate: ['src/lib/crypto.ts'],
    tests: ['crypto', 'vault', 'vaults', 'account-ciphers', 'account-encryption', 'key-rotation.e2e'],
  },
  executor: {
    mutate: [
      'src/hub/executor.ts',
      'src/hub/stages/{risk,exposure,automation,confirm-floor,limits,quota,switch}.ts',
      'src/ops/switches.ts',
    ],
    tests: [
      'executor',
      'hub-stage-edges',
      'hub-executor.e2e',
      'exposure.e2e',
      'triggers-units',
      'untrusted',
      'kill-switches.e2e',
    ],
  },
  catalog: {
    mutate: ['src/hub/catalog.ts'],
    tests: ['catalog', 'client-limits', 'teams-units', 'tool-search', 'executor', 'hub-stage-edges'],
  },
  security: {
    mutate: [
      'src/security/{stages,policy,policy-service,confirmations,pending-calls,standing-approvals,members,personas,apps,clients}.ts',
    ],
    tests: [
      'policy',
      'security-stages',
      'teams-units',
      'untrusted',
      'confirm-preview',
      'standing-approvals',
      'security.e2e',
      'confirm-outcomes.e2e',
      'hub-executor.e2e',
      'exposure.e2e',
      'oauth-client-compat',
      'api',
    ],
  },
  tokens: {
    mutate: [
      'src/core/{principal,vault-scope,api-tokens,oauth-tokens,teams,leaked-tokens}.ts',
      'src/oauth/{server,redirect,clients}.ts',
    ],
    tests: [
      'oauth-units',
      'oauth-client-edges',
      'oauth-client-compat',
      'oauth-token-edges.e2e',
      'mcp-oauth.e2e',
      'api-security',
      'tenant-isolation.e2e',
      'teams-units',
      'teams.e2e',
      'team-journey.e2e',
      'e2e/token-refresh.e2e',
      'kill-switches.e2e',
    ],
  },
};

const group = process.env.MUTATION_GROUP;
if (group !== undefined && !(group in GROUPS)) {
  throw new Error(`MUTATION_GROUP must be one of: ${Object.keys(GROUPS).join(', ')}`);
}
const chosen = group ? [GROUPS[group]] : Object.values(GROUPS);
// Read by vitest.mutation.config.ts in every test runner Stryker starts (they inherit the env): the
// tests to run, and the name its databases carry, so runs of different groups can go side by side.
process.env.MUTATION_RUN = group ?? 'all';
process.env.MUTATION_TESTS = JSON.stringify(chosen.flatMap((g) => g.tests.map((t) => `test/${t}.test.ts`)));

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: { configFile: 'vitest.mutation.config.ts', related: false },
  checkers: [],
  coverageAnalysis: 'perTest',
  mutate: chosen.flatMap((g) => g.mutate),
  ignorePatterns: ['dist', 'coverage', 'reports', 'visual-failures'],
  concurrency: 3,
  timeoutMS: 60_000,
  dryRunTimeoutMinutes: 20,
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: `reports/mutation/${group ?? 'all'}.html` },
  jsonReporter: { fileName: `reports/mutation/${group ?? 'all'}.json` },
  // A survived mutant is a finding to read, not a failed build.
  thresholds: { high: 90, low: 75, break: null },
  // Re-runs only mutants whose code or tests changed since the last run of the same group.
  incremental: true,
  incrementalFile: `reports/mutation/${group ?? 'all'}.incremental.json`,
  cleanTempDir: 'always',
};
