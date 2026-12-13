// List prices (USD per million tokens) for estimating Claude Code cost while a run is going: Claude
// Code reports cost only in its final `result` record (docs/spikes/phase-0-report.md, H1). The
// estimate is replaced by the reported total when the run ends.
// Source: Claude API model table, cached 2026-11-03. Cache writes use the 5-minute rate (1.25x input).

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const p = (input: number, output: number, cacheRead: number): Price => ({
  input,
  output,
  cacheRead,
  cacheWrite: input * 1.25,
});

/** Matched in order against the model id or alias (e.g. "opus", "claude-sonnet-5-5"). */
const TABLE: [RegExp, Price][] = [
  [/fable-5-2|mythos-5-2/, p(8, 40, 0.2)],
  [/fable|mythos/, p(10, 50, 1)],
  [/opus-5-5/, p(4, 20, 0.2)],
  [/opus-(5|4)/, p(5, 25, 0.5)],
  [/sonnet-5/, p(2, 10, 0.1)],
  [/sonnet-4/, p(3, 15, 0.3)],
  [/haiku-5/, p(0.1, 0.5, 0.01)],
  [/haiku-4/, p(1, 5, 0.1)],
  // Bare aliases resolve to the current generation.
  [/^opus$/, p(4, 20, 0.2)],
  [/^sonnet$/, p(2, 10, 0.1)],
  [/^haiku$/, p(0.1, 0.5, 0.01)],
];

/** Unknown models are priced as the current Opus, so the budget errs on the safe side. */
export const FALLBACK_PRICE = p(4, 20, 0.2);

export function priceFor(model: string | undefined): Price {
  if (!model) return FALLBACK_PRICE;
  const m = model.toLowerCase();
  return TABLE.find(([re]) => re.test(m))?.[1] ?? FALLBACK_PRICE;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function estimateCost(model: string | undefined, t: TokenCounts): number {
  const pr = priceFor(model);
  return (
    (t.input * pr.input + t.output * pr.output + t.cacheRead * pr.cacheRead + t.cacheWrite * pr.cacheWrite) /
    1e6
  );
}
