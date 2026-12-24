import type { Affine, Point } from '../math/affine.ts';

/** Which way the lower bone turns from the upper bone, in the upper bone's own frame:
 * 1 is clockwise on screen (y-down). A mirrored parent mirrors the bend with it. */
export type IkBend = 1 | -1;

/** Rotate a matrix rigidly by the turn between two directions, then place its origin. */
function turned(m: Affine, fromX: number, fromY: number, toX: number, toY: number, x: number, y: number): Affine {
  const size = Math.hypot(fromX, fromY) * Math.hypot(toX, toY);
  const c = (fromX * toX + fromY * toY) / size, s = (fromX * toY - fromY * toX) / size;
  return [c * m[0] - s * m[1], s * m[0] + c * m[1], c * m[2] - s * m[3], s * m[2] + c * m[3], x, y];
}

/** Sign of the turn from the upper to the lower bone in the upper bone's frame; 0 when practically straight. */
export function ikBendOf(upper: Affine, lower: Affine): IkBend | 0 {
  const ax = lower[4] - upper[4], ay = lower[5] - upper[5];
  const sine = (ax * lower[1] - ay * lower[0]) / (Math.hypot(ax, ay) * Math.hypot(lower[0], lower[1]));
  if (!(Math.abs(sine) > 1e-6)) return 0;
  return (sine > 0) === (upper[0] * upper[3] - upper[1] * upper[2] > 0) ? 1 : -1;
}

/** Turn two posed bones in world space so the lower bone's tip meets `goal`. Bones keep their length, scale and
 * shear, so an unreachable goal straightens or folds the limb toward it. A limb already there is returned untouched,
 * which keeps the rest pose free of rounding drift. */
export function solveTwoBoneIk(upper: Affine, lower: Affine, length: number, goal: Point, bend: IkBend): readonly [Affine, Affine] {
  const x = upper[4], y = upper[5];
  const ax = lower[4] - x, ay = lower[5] - y, bx = lower[0] * length, by = lower[1] * length;
  const a = Math.hypot(ax, ay), b = Math.hypot(bx, by), tolerance = 1e-9 * (a + b);
  const side = upper[0] * upper[3] - upper[1] * upper[2] < 0 ? -bend : bend;
  if (Math.hypot(lower[4] + bx - goal.x, lower[5] + by - goal.y) <= tolerance
    && (ax * by - ay * bx) * side >= -tolerance * (a + b)) return [upper, lower];
  let ux = goal.x - x, uy = goal.y - y;
  const distance = Math.hypot(ux, uy);
  // A goal on the shoulder has no direction; keep the one the limb already has.
  if (distance <= tolerance) { ux = ax + bx; uy = ay + by; }
  if (Math.hypot(ux, uy) <= tolerance) { ux = bx; uy = by; }
  // A lower bone starting on the shoulder leaves nothing to bend; it only aims.
  if (a <= tolerance) return [upper, turned(lower, bx, by, ux, uy, lower[4], lower[5])];
  const size = Math.hypot(ux, uy);
  ux /= size; uy /= size;
  const reach = Math.max(Math.abs(a - b), Math.min(a + b, distance));
  const c = reach <= tolerance ? 0 : Math.max(-1, Math.min(1, (a * a + reach * reach - b * b) / (2 * a * reach)));
  const s = -side * Math.sqrt(1 - c * c);
  const ex = a * (c * ux - s * uy), ey = a * (s * ux + c * uy);
  return [turned(upper, ax, ay, ex, ey, x, y),
    turned(lower, bx, by, reach * ux - ex, reach * uy - ey, x + ex, y + ey)];
}
