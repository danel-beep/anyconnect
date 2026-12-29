import * as fc from 'fast-check';
import { expect } from 'vitest';

/**
 * Shared settings of the fuzz suite (`test/fuzz/`): property-based tests (fast-check) over every
 * place that reads data from outside — mail, HTML, service JSON, AI arguments, webhooks, OAuth.
 *
 * In the normal run (`npm test`, CI) the seed is fixed, so a failure is reproducible and the suite
 * never goes red by chance. The long run (`npm run test:fuzz`) takes many more cases and a fresh
 * seed each time; a failure prints its seed and path, rerun with `FUZZ_SEED=<seed>` to replay it,
 * then add the input to the regression list of that file.
 */

const DEFAULT_SEED = 20_261_229;

export const FUZZ_SEED = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : DEFAULT_SEED;
/** Multiplies every property's number of runs (`npm run test:fuzz` sets 50). */
export const FUZZ_SCALE = Math.max(1, Number(process.env.FUZZ_SCALE ?? 1));

/** fast-check parameters for one property: `runs` cases in the normal run, more in the long one. */
export function fuzz(runs = 100): fc.Parameters<unknown> {
  return { seed: FUZZ_SEED, numRuns: Math.round(runs * FUZZ_SCALE), endOnFailure: true };
}

/**
 * Runs a property with the suite's seed and run count (fast-check 5 runs every property as a
 * promise, so always `await` it). The predicate fails by throwing (`expect`).
 */
export async function check<Ts extends [unknown, ...unknown[]]>(
  runs: number,
  ...args: [
    ...arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> },
    predicate: (...values: Ts) => void | Promise<void>,
  ]
): Promise<void> {
  const predicate = args.pop() as (...values: Ts) => void | Promise<void>;
  const arbitraries = args as unknown as { [K in keyof Ts]: fc.Arbitrary<Ts[K]> };
  await fc.assert(
    fc.asyncProperty(...arbitraries, (async (...values: Ts) => {
      await predicate(...values);
    }) as never),
    fuzz(runs) as fc.Parameters<Ts>,
  );
}

/**
 * Text made of the given tokens: the pieces a parser reacts to, mixed with plain characters. Far
 * better at reaching a parser's corner cases than uniform random strings.
 */
export function tokens(vocabulary: readonly string[], maxLength = 40): fc.Arbitrary<string> {
  return fc
    .array(fc.oneof(fc.constantFrom(...vocabulary), fc.string({ maxLength: 3, unit: 'grapheme' })), {
      maxLength,
    })
    .map((parts) => parts.join(''));
}

/** How long a parser may take on {@link HUGE} characters: linear code needs a few ms. */
export const TIME_BUDGET_MS = 1500;
/** Size of the inputs that catch super-linear (ReDoS-like) behavior: quadratic code takes seconds. */
export const HUGE = 200_000;

/** `unit` repeated to about `size` characters, between an optional prefix and suffix. */
export function repeatTo(unit: string, size = HUGE, prefix = '', suffix = ''): string {
  if (!unit) return prefix + suffix;
  return prefix + unit.repeat(Math.ceil(size / unit.length)) + suffix;
}

/** Fails when `run` takes longer than the budget: a parser must stay linear on hostile input. */
export function expectFast(run: () => unknown, label = 'parser', budget = TIME_BUDGET_MS): void {
  const start = performance.now();
  run();
  const took = performance.now() - start;
  expect(took, `${label} took ${Math.round(took)} ms`).toBeLessThan(budget);
}

export async function expectFastAsync(
  run: () => Promise<unknown>,
  label = 'parser',
  budget = TIME_BUDGET_MS,
): Promise<void> {
  const start = performance.now();
  await run();
  const took = performance.now() - start;
  expect(took, `${label} took ${Math.round(took)} ms`).toBeLessThan(budget);
}

/** A value nested `depth` levels deep (arrays and objects alternating), as hostile JSON can be. */
export function deeplyNested(depth: number, leaf: unknown = 'x'): unknown {
  let value: unknown = leaf;
  for (let i = 0; i < depth; i++) value = i % 2 ? [value] : { a: value };
  return value;
}

/** JSON-like values with keys that break naive code: `__proto__`, `constructor`, `prototype`. */
export const hostileKey = fc.oneof(
  fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf', ''),
  fc.string({ maxLength: 8 }),
);

export const hostileJson: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.oneof(fc.string(), fc.integer(), fc.double(), fc.boolean(), fc.constant(null)),
    fc.array(tie('value'), { maxLength: 4 }),
    fc
      .array(fc.tuple(hostileKey, tie('value')), { maxLength: 4 })
      // Through JSON.parse, as a service response arrives: `__proto__` becomes an own key.
      .map((entries) =>
        JSON.parse(
          `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v) ?? 'null'}`).join(',')}}`,
        ),
      ),
  ),
})).value;

/** Fails when anything was written to `Object.prototype` (prototype pollution). */
export function expectPrototypeClean(): void {
  const polluted = Object.getOwnPropertyNames(Object.prototype).filter((k) => !PROTOTYPE_KEYS.has(k));
  for (const key of polluted) delete (Object.prototype as Record<string, unknown>)[key];
  expect(polluted, 'Object.prototype was polluted').toEqual([]);
}

const PROTOTYPE_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype));
