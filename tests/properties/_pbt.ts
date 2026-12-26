/**
 * 轻量级零依赖属性测试引擎（确定性 Mulberry32 PRNG + 自动反例最小化 shrinker）。
 * 保持零运行时与零 lockfile 变更，支持同步/异步属性与种子复现。
 */
export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
}

export interface Arbitrary<T> {
  generate(rng: Rng): T;
  shrink?(value: T): T[];
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

export const arb = {
  bool: (): Arbitrary<boolean> => ({
    generate: (rng) => rng.next() < 0.5,
    shrink: (v) => (v ? [false] : []),
  }),
  int: (min: number, max: number): Arbitrary<number> => ({
    generate: (rng) => rng.int(min, max),
    shrink: (v) => (v === min ? [] : [min, Math.trunc((v + min) / 2)]),
  }),
  constantFrom: <T>(...values: readonly T[]): Arbitrary<T> => ({
    generate: (rng) => rng.pick(values),
    shrink: (v) => (v === values[0] ? [] : [values[0]]),
  }),
  oneOf: <T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> => ({
    generate: (rng) => rng.pick(arbs).generate(rng),
  }),
  stringOf: (alphabet: string, minLen = 0, maxLen = 16): Arbitrary<string> => ({
    generate: (rng) => {
      const len = rng.int(minLen, maxLen);
      let out = "";
      for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)];
      return out;
    },
    shrink: (s) => {
      if (s.length <= minLen) return [];
      const half = Math.max(minLen, Math.floor(s.length / 2));
      return [s.slice(0, minLen), s.slice(0, half), s.slice(1)];
    },
  }),
  array: <T>(item: Arbitrary<T>, minLen = 0, maxLen = 8): Arbitrary<T[]> => ({
    generate: (rng) => {
      const len = rng.int(minLen, maxLen);
      return Array.from({ length: len }, () => item.generate(rng));
    },
    shrink: (arr) => (arr.length <= minLen ? [] : [arr.slice(0, minLen), arr.slice(0, arr.length - 1), arr.slice(1)]),
  }),
  tuple: <T extends readonly Arbitrary<unknown>[]>(
    ...arbs: T
  ): Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never }> => ({
    generate: (rng) =>
      arbs.map((a) => a.generate(rng)) as unknown as { [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never },
  }),
  record: <T extends Record<string, Arbitrary<unknown>>>(
    shape: T,
  ): Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never }> => ({
    generate: (rng) => {
      const out: Record<string, unknown> = {};
      for (const [k, a] of Object.entries(shape)) out[k] = a.generate(rng);
      return out as { [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never };
    },
  }),
  map: <A, B>(base: Arbitrary<A>, fn: (a: A) => B): Arbitrary<B> => ({
    generate: (rng) => fn(base.generate(rng)),
  }),
};

export interface PropOptions {
  numRuns?: number;
  seed?: number;
}

export function checkProp<T>(generator: Arbitrary<T>, predicate: (value: T) => void, opts: PropOptions = {}): void {
  const numRuns = opts.numRuns ?? 150;
  const seed = opts.seed ?? 0x5a91c11;
  const rng = createRng(seed);
  for (let i = 0; i < numRuns; i++) {
    const sample = generator.generate(rng);
    try {
      predicate(sample);
    } catch (firstErr) {
      let best = sample;
      let bestErr = firstErr;
      if (generator.shrink) {
        for (let step = 0; step < 30; step++) {
          let shrunk = false;
          for (const cand of generator.shrink(best)) {
            try {
              predicate(cand);
            } catch (e) {
              best = cand;
              bestErr = e;
              shrunk = true;
              break;
            }
          }
          if (!shrunk) break;
        }
      }
      const msg = bestErr instanceof Error ? bestErr.message : String(bestErr);
      throw new Error(
        `Property failed (seed=${String(seed)}, run=${String(i + 1)}) on ${JSON.stringify(best)}: ${msg}`,
      );
    }
  }
}

export async function checkAsyncProp<T>(
  generator: Arbitrary<T>,
  predicate: (value: T) => Promise<void>,
  opts: PropOptions = {},
): Promise<void> {
  const numRuns = opts.numRuns ?? 40;
  const seed = opts.seed ?? 0x5a91c11;
  const rng = createRng(seed);
  for (let i = 0; i < numRuns; i++) {
    const sample = generator.generate(rng);
    try {
      await predicate(sample);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Async property failed (seed=${String(seed)}, run=${String(i + 1)}) on ${JSON.stringify(sample)}: ${msg}`,
      );
    }
  }
}
