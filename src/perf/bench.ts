export interface BenchStats {
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly samples: number;
}

/**
 * Times `fn` and returns median/min/max over `samples` runs after `warmup` untimed runs.
 * Benchmarks only report numbers: they never assert on time, so they cannot flake in CI.
 */
export function bench(fn: () => unknown, samples = 30, warmup = 5): BenchStats {
  for (let index = 0; index < warmup; index += 1) {
    fn();
  }
  const timings: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now();
    fn();
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  return {
    medianMs: timings[Math.floor(timings.length / 2)],
    minMs: timings[0],
    maxMs: timings[timings.length - 1],
    samples,
  };
}

export function formatBenchTable(rows: readonly { label: string; stats: BenchStats }[]): string {
  const lines = ["| case | median ms | min ms | max ms | samples |", "|---|---|---|---|---|"];
  for (const { label, stats } of rows) {
    lines.push(
      `| ${label} | ${stats.medianMs.toFixed(3)} | ${stats.minMs.toFixed(3)} | ` +
        `${stats.maxMs.toFixed(3)} | ${stats.samples} |`,
    );
  }
  return lines.join("\n");
}

/**
 * Like `bench` for an async operation. `before` runs untimed ahead of every sample (e.g. to let
 * "another tab" write the store), so only `run` is measured.
 */
export async function benchAsync(
  run: () => Promise<unknown>,
  options: {
    readonly before?: () => void;
    readonly samples?: number;
    readonly warmup?: number;
  } = {},
): Promise<BenchStats> {
  const { before, samples = 30, warmup = 5 } = options;
  for (let index = 0; index < warmup; index += 1) {
    before?.();
    await run();
  }
  const timings: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    before?.();
    const start = performance.now();
    await run();
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  return {
    medianMs: timings[Math.floor(timings.length / 2)],
    minMs: timings[0],
    maxMs: timings[timings.length - 1],
    samples,
  };
}
