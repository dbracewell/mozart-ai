// Scales and paths for the small SVG charts. Pure, so they are unit-tested.

export interface Scale {
  (v: number): number;
  domain: [number, number];
  range: [number, number];
  ticks: (n?: number) => number[];
}

export function linear(domain: [number, number], range: [number, number]): Scale {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const span = d1 - d0 || 1;
  const f = ((v: number) => r0 + ((v - d0) / span) * (r1 - r0)) as Scale;
  f.domain = domain;
  f.range = range;
  f.ticks = (n = 4) => niceTicks(d0, d1, n);
  return f;
}

/** Round-number ticks covering [lo, hi]: steps of 1, 2 or 5 × 10^k. */
export function niceTicks(lo: number, hi: number, n = 4): number[] {
  if (hi < lo) [lo, hi] = [hi, lo];
  if (hi === lo) return [lo];
  const raw = (hi - lo) / Math.max(1, n);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

/** The smallest nice number >= v (for a y-axis maximum). */
export function niceMax(v: number): number {
  if (v <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= v) ?? 10 * mag;
}

export interface Pt {
  x: number;
  y: number;
}

/** A step line (values hold until the next point), as a burndown is. */
export function stepPath(pts: Pt[]): string {
  if (!pts.length) return "";
  let d = `M${r(pts[0]!.x)},${r(pts[0]!.y)}`;
  for (let i = 1; i < pts.length; i++) d += ` H${r(pts[i]!.x)} V${r(pts[i]!.y)}`;
  return d;
}

export function linePath(pts: Pt[]): string {
  return pts.map((p, i) => `${i ? "L" : "M"}${r(p.x)},${r(p.y)}`).join(" ");
}

/** Bar with rounded data-end (top) and a square baseline: 4px radius, clamped to the bar size. */
export function barPath(x: number, y: number, w: number, h: number, radius = 4): string {
  if (h <= 0 || w <= 0) return "";
  const rr = Math.min(radius, w / 2, h);
  return `M${r(x)},${r(y + h)} V${r(y + rr)} Q${r(x)},${r(y)} ${r(x + rr)},${r(y)} H${r(x + w - rr)} Q${r(x + w)},${r(y)} ${r(x + w)},${r(y + rr)} V${r(y + h)} Z`;
}

/** Horizontal bar, rounded at its right (data) end. */
export function hbarPath(x: number, y: number, w: number, h: number, radius = 4): string {
  if (h <= 0 || w <= 0) return "";
  const rr = Math.min(radius, h / 2, w);
  return `M${r(x)},${r(y)} H${r(x + w - rr)} Q${r(x + w)},${r(y)} ${r(x + w)},${r(y + rr)} V${r(y + h - rr)} Q${r(x + w)},${r(y + h)} ${r(x + w - rr)},${r(y + h)} H${r(x)} Z`;
}

const r = (v: number) => Math.round(v * 10) / 10;

/** Burndown points in chart space, plus the forecast segment to zero when known. */
export function burndownGeometry(
  series: { at: string; remaining: number }[],
  forecastFinish: string | undefined,
  width: number,
  height: number,
  pad = { l: 36, r: 12, t: 10, b: 24 },
): {
  line: string;
  forecast?: string;
  x: Scale;
  y: Scale;
  points: (Pt & { at: string; remaining: number })[];
} {
  const times = series.map((p) => Date.parse(p.at));
  const end = Math.max(...times, forecastFinish ? Date.parse(forecastFinish) : -Infinity, Date.now());
  const start = times.length ? Math.min(...times) : Date.now();
  const x = linear([start, end], [pad.l, width - pad.r]);
  const y = linear([0, niceMax(Math.max(1, ...series.map((p) => p.remaining)))], [height - pad.b, pad.t]);
  const points = series.map((p) => ({ x: x(Date.parse(p.at)), y: y(p.remaining), ...p }));
  // the line holds the last value until now
  const held = points.length ? [...points, { ...points.at(-1)!, x: x(Math.min(end, Date.now())) }] : [];
  const last = points.at(-1);
  const forecast =
    last && forecastFinish && last.remaining > 0
      ? linePath([
          { x: x(Math.min(end, Date.now())), y: last.y },
          { x: x(Date.parse(forecastFinish)), y: y(0) },
        ])
      : undefined;
  return { line: stepPath(held), forecast, x, y, points };
}
