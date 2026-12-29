import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

/**
 * The long fuzz run (`npm run test:fuzz`, see docs/TESTING.md «Фаззинг»): the suite in
 * `test/fuzz/` with 50× the cases and a fresh seed each run. A failure prints the seed and the
 * smallest input fast-check found; `FUZZ_SEED=<seed> npm run test:fuzz` replays it, and the input
 * goes into that file's regression tests. `FUZZ_SCALE` changes the multiplier.
 */
const seed = process.env.FUZZ_SEED ?? String(Math.floor(Math.random() * 2 ** 31));
const scale = process.env.FUZZ_SCALE ?? '50';
console.log(`fuzz: seed ${seed}, ${scale}× the cases (replay: FUZZ_SEED=${seed} npm run test:fuzz)`);

// Spread, not mergeConfig: that would add to the base config's list of tests instead of replacing it.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['test/fuzz/**/*.test.ts'],
    env: { FUZZ_SEED: seed, FUZZ_SCALE: scale },
    // A long run is measured in minutes per property.
    testTimeout: 0,
    hookTimeout: 120_000,
  },
});
