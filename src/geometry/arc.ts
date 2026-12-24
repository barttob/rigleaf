import type { PathCommand } from '../import/path.ts';
import type { Point } from '../math/affine.ts';

export type ArcCommand = Extract<PathCommand, { type: 'A' }>;
export interface EllipseArc {
  readonly center: Point;
  /** Radii after SVG's correction for endpoints that are too far apart. */
  readonly rx: number;
  readonly ry: number;
  readonly cos: number;
  readonly sin: number;
  readonly first: number;
  /** Signed angle travelled from `first`. */
  readonly sweep: number;
}

/** SVG endpoint-to-center elliptical arc conversion. Null when SVG draws a straight line instead (zero radius) or
 * nothing at all (identical endpoints). */
export function ellipseArc(start: Point, command: ArcCommand): EllipseArc | null {
  let rx = Math.abs(command.rx), ry = Math.abs(command.ry);
  if (!rx || !ry || Math.hypot(start.x - command.x, start.y - command.y) < 1e-10) return null;
  const rotation = (command.rotation % 360) * Math.PI / 180;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const dx = (start.x - command.x) / 2, dy = (start.y - command.y) / 2;
  const x = cos * dx + sin * dy, y = -sin * dx + cos * dy;
  const scale = Math.hypot(x / rx, y / ry);
  if (scale > 1) { rx *= scale; ry *= scale; }
  const ux = x / rx, uy = y / ry, square = ux * ux + uy * uy;
  const factor = (command.largeArc === command.sweep ? -1 : 1) * Math.sqrt(Math.max(0, (1 - square) / square));
  const centerX = factor * rx * uy, centerY = -factor * ry * ux;
  const first = Math.atan2((y - centerY) / ry, (x - centerX) / rx);
  let sweep = Math.atan2((-y - centerY) / ry, (-x - centerX) / rx) - first;
  if (command.sweep && sweep < 0) sweep += 2 * Math.PI;
  if (!command.sweep && sweep > 0) sweep -= 2 * Math.PI;
  return { rx, ry, cos, sin, first, sweep, center: {
    x: cos * centerX - sin * centerY + start.x / 2 + command.x / 2, y: sin * centerX + cos * centerY + start.y / 2 + command.y / 2 } };
}
export function ellipsePoint(arc: EllipseArc, angle: number): Point {
  const x = arc.rx * Math.cos(angle), y = arc.ry * Math.sin(angle);
  return { x: arc.center.x + arc.cos * x - arc.sin * y, y: arc.center.y + arc.sin * x + arc.cos * y };
}
