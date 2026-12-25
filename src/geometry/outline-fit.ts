import type { Point } from '../math/affine.ts';
import { ringCorners, ringTangents } from './svg.ts';

/** Points of the full outline compared per sample. Fewer let a cubic bulge unnoticed between them in a tight bend. */
const CHECKS = 4;

/** Distance from point `k` of one polyline to the part of another around the same position. */
function nearby(from: Float64Array, k: number, to: Float64Array, first: number, last: number): number {
  const x = from[2 * k]!, y = from[2 * k + 1]!;
  let best = Infinity;
  for (let i = Math.max(first, k - 2 * CHECKS); i < Math.min(last, k + 2 * CHECKS); i++) {
    const ax = to[2 * i]! - x, ay = to[2 * i + 1]! - y, dx = to[2 * i + 2]! - to[2 * i]!, dy = to[2 * i + 3]! - to[2 * i + 1]!, square = dx * dx + dy * dy;
    const along = square > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / square)) : 0;
    best = Math.min(best, Math.hypot(ax + dx * along, ay + dy * along));
  }
  return best;
}

/** One closed outline over many poses with as few cubics as the tolerance allows. */
export interface FittedRing {
  /** Per pose: start x, y, then six numbers (two handles and an end) per cubic. */
  readonly poses: readonly Float64Array[];
  /** Largest measured distance from the full outline, over all poses. */
  readonly deviation: number;
}

/** Fit the poses of one ring, drawn in full by `smoothPath`, with cubics between a shared choice of its samples.
 * Every pose gets the same topology. Handles are least-squares solutions with curve parameters taken from the rest ring,
 * so they depend linearly on the samples: blending two fitted poses equals fitting the blended outline, and the
 * tolerance also covers what a player shows between them. Corners always stay. */
export function fitRing(poses: readonly (readonly Point[])[], rest: readonly Point[], tolerance: number): FittedRing {
  const n = rest.length, corners = ringCorners(rest), first = Math.max(0, corners.indexOf(true));
  // The full outline as points: each sample followed by points along the cubic after it, closed by the first sample.
  const outline = (ring: readonly Point[]): { points: Float64Array; tangents: readonly Point[] } => {
    const tangents = ringTangents(ring, rest), points = new Float64Array(2 * CHECKS * n + 2);
    for (let k = 0; k < n; k++) {
      const i = (first + k) % n, j = (i + 1) % n, p = ring[i]!, q = ring[j]!, t = tangents[i]!, s = tangents[j]!;
      for (let c = 0; c < CHECKS; c++) {
        const u = c / CHECKS, v = 1 - u, a = v * v * (1 + 2 * u), b = 3 * u * v * v, d = 3 * u * u * v, at = 2 * (CHECKS * k + c);
        points[at] = a * p.x + (1 - a) * q.x + b * t.x - d * s.x; points[at + 1] = a * p.y + (1 - a) * q.y + b * t.y - d * s.y;
      }
    }
    points[2 * CHECKS * n] = points[0]!; points[2 * CHECKS * n + 1] = points[1]!;
    return { points, tangents };
  };
  const drawn = new Float64Array(2 * CHECKS * n + 2), full = poses.map(outline), base = outline(rest).points, length = new Float64Array(CHECKS * n + 1);
  for (let m = 1; m <= CHECKS * n; m++) length[m] = length[m - 1]! + Math.hypot(base[2 * m]! - base[2 * m - 2]!, base[2 * m + 1]! - base[2 * m - 1]!);

  /** Handles per pose for one cubic from sample a to b, or null when some pose misses the tolerance. */
  const fit = (a: number, b: number): { handles: Float64Array; deviation: number } | null => {
    const handles = new Float64Array(4 * full.length), from = CHECKS * a, end = CHECKS * b;
    if (b === a + 1) { // The original cubic.
      const i = (first + a) % n, j = (i + 1) % n;
      full.forEach(({ points, tangents }, f) => handles.set([points[2 * from]! + tangents[i]!.x, points[2 * from + 1]! + tangents[i]!.y,
        points[2 * end]! - tangents[j]!.x, points[2 * end + 1]! - tangents[j]!.y], 4 * f));
      return { handles, deviation: 0 };
    }
    const count = end - from - 1, total = length[end]! - length[from]!;
    if (!(total > 0)) return null;
    const us = new Float64Array(count);
    let aa = 0, ab = 0, bb = 0;
    for (let k = 0; k < count; k++) {
      const u = us[k] = (length[from + k + 1]! - length[from]!) / total, v = 1 - u, p = 3 * u * v * v, q = 3 * u * u * v;
      aa += p * p; ab += p * q; bb += q * q;
    }
    const det = aa * bb - ab * ab;
    if (!(det > 1e-12)) return null;
    let deviation = 0;
    for (let f = 0; f < full.length; f++) {
      const { points } = full[f]!, x0 = points[2 * from]!, y0 = points[2 * from + 1]!, x3 = points[2 * end]!, y3 = points[2 * end + 1]!;
      let ax = 0, ay = 0, bx = 0, by = 0;
      for (let k = 0; k < count; k++) {
        const u = us[k]!, v = 1 - u, p = 3 * u * v * v, q = 3 * u * u * v, at = 2 * (from + k + 1);
        const x = points[at]! - v * v * v * x0 - u * u * u * x3, y = points[at + 1]! - v * v * v * y0 - u * u * u * y3;
        ax += p * x; ay += p * y; bx += q * x; by += q * y;
      }
      const x1 = (ax * bb - bx * ab) / det, y1 = (ay * bb - by * ab) / det, x2 = (bx * aa - ax * ab) / det, y2 = (by * aa - ay * ab) / det;
      drawn[2 * from] = x0; drawn[2 * from + 1] = y0; drawn[2 * end] = x3; drawn[2 * end + 1] = y3;
      for (let k = 0; k < count; k++) {
        const u = us[k]!, v = 1 - u, at = 2 * (from + k + 1), a0 = v * v * v, a1 = 3 * u * v * v, a2 = 3 * u * u * v, a3 = u * u * u;
        drawn[at] = a0 * x0 + a1 * x1 + a2 * x2 + a3 * x3; drawn[at + 1] = a0 * y0 + a1 * y1 + a2 * y2 + a3 * y3;
      }
      for (let k = from + 1; k < end; k++) {
        let error = Math.hypot(drawn[2 * k]! - points[2 * k]!, drawn[2 * k + 1]! - points[2 * k + 1]!);
        // The same position may only have slid along the outline, which does not show.
        if (error > tolerance) error = Math.max(nearby(drawn, k, points, from, end), nearby(points, k, drawn, from, end));
        if (!(error <= tolerance)) return null;
        if (error > deviation) deviation = error;
      }
      handles.set([x1, y1, x2, y2], 4 * f);
    }
    return { handles, deviation };
  };

  const pieces: { readonly to: number; readonly handles: Float64Array }[] = [];
  let deviation = 0;
  for (let at = 0; at < n;) {
    let limit = at + 1;
    while (limit < n && !corners[(first + limit) % n]) limit++;
    // Double the reach while it fits, then search between the last success and the first failure.
    let good = at + 1, best = fit(at, good)!, bad = limit + 1;
    for (let reach = 2; good < limit && bad > limit; reach *= 2) {
      const to = Math.min(limit, at + reach), result = fit(at, to);
      if (result) { good = to; best = result; } else bad = to;
    }
    while (bad - good > 1) {
      const middle = (good + bad) >> 1, result = middle <= limit ? fit(at, middle) : null;
      if (result) { good = middle; best = result; } else bad = middle;
    }
    pieces.push({ to: good, handles: best.handles });
    deviation = Math.max(deviation, best.deviation);
    at = good;
  }
  return { deviation, poses: full.map(({ points }, f) => {
    const numbers = new Float64Array(2 + 6 * pieces.length);
    numbers[0] = points[0]!; numbers[1] = points[1]!;
    pieces.forEach(({ to, handles }, i) => { numbers.set(handles.subarray(4 * f, 4 * f + 4), 2 + 6 * i); numbers[6 + 6 * i] = points[2 * CHECKS * to]!; numbers[7 + 6 * i] = points[2 * CHECKS * to + 1]!; });
    return numbers;
  }) };
}

/** Compact path data: relative cubics, counted from the rounded pen position so rounding never adds up. */
export function fittedPath(rings: readonly Float64Array[], digits: number): string {
  const unit = 10 ** digits;
  const list = (values: readonly number[]): string => values.map((value, i) => {
    const text = (value / unit).toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '').replace(/^(-?)0\./, '$1.');
    return i && !text.startsWith('-') ? ` ${text}` : text;
  }).join('');
  return rings.map(numbers => {
    const round = (value: number): number => Math.round(value * unit) || 0;
    let x = round(numbers[0]!), y = round(numbers[1]!), path = `M${list([x, y])}`;
    for (let i = 2; i < numbers.length; i += 6) {
      const to = Array.from(numbers.subarray(i, i + 6), round);
      path += `c${list(to.map((value, k) => value - (k % 2 ? y : x)))}`;
      x = to[4]!; y = to[5]!;
    }
    return `${path}z`;
  }).join('');
}
