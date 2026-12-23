import earcut from 'earcut';
import type { PathCommand } from '../import/path.ts';
import type { Point } from '../math/affine.ts';
import type { PathNode } from '../scene/types.ts';
import { assertSimpleShape, capsuleOutline, containsPoint, samplePolygon } from './contours.ts';
import { strokeOutlines } from './strokes.ts';
import type { StrokeSubpath } from './strokes.ts';

/** All quadratic topology validation is bounded by this per-path sample budget. */
export const MAX_CONTOUR_SAMPLES = 1024;
export const MAX_CONTOUR_RINGS = 64;
export const MAX_DEFORMATION_COMMANDS = 2048;
export interface SampledPart {
  /** Fill and stroke are independent SVG paint operations and may overlap. */
  readonly layer?: 'fill' | 'stroke';
  readonly fill: string;
  /** Paint opacity only: the original scene node still owns compositing opacity. */
  readonly opacity: number;
  /** One outer ring followed by holes, without duplicate closing points. */
  readonly contours: readonly (readonly Point[])[];
}
export interface SampledGeometry {
  readonly parts: readonly SampledPart[];
}
export const COARSE_SPACING_WARNING = 'Coarse deformation detail for artwork this thin; lower Deformation detail for smoother bends';

function distance(a: Point, b: Point): number { return Math.hypot(a.x - b.x, a.y - b.y); }
function midpoint(a: Point, b: Point): Point { return { x: a.x / 2 + b.x / 2, y: a.y / 2 + b.y / 2 }; }
function tangent(a: Point, b: Point): Point | undefined {
  const length = distance(a, b);
  if (!Number.isFinite(length)) throw new Error('Path dimensions exceed the finite numeric range');
  return length > 1e-10 ? { x: (b.x - a.x) / length, y: (b.y - a.y) / length } : undefined;
}
function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}
function area(ring: readonly Point[]): number {
  // Translation before cross products avoids cancellation for far-from-origin artwork.
  const origin = ring[0]!;
  let result = 0;
  for (let i = 1; i + 1 < ring.length; i++) result += cross(origin, ring[i]!, ring[i + 1]!);
  return result / 2;
}
function segmentDistance(p: Point, a: Point, b: Point): number {
  const length = distance(a, b);
  if (!length) return distance(p, a);
  const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
  const along = Math.max(0, Math.min(length, (p.x - a.x) * dx + (p.y - a.y) * dy));
  return Math.hypot(p.x - a.x - along * dx, p.y - a.y - along * dy);
}
function append(points: Point[], point: Point): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Sampled geometry exceeds the finite numeric range');
  if (points.length && distance(points[points.length - 1]!, point) < 1e-10) return;
  if (points.length >= MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
  points.push(point);
}
function aligned(dx: number, dy: number, tx: number, ty: number, minimumCosine: number): boolean {
  const tangentLength = Math.hypot(tx, ty);
  if (tangentLength < 1e-10) return true;
  const length = Math.hypot(dx, dy);
  return length > 1e-10 && (dx / length) * (tx / tangentLength) + (dy / length) * (ty / tangentLength) >= minimumCosine;
}

/** A short centerline can still sweep a large stroke. Bound normal rotation too,
 * otherwise a tiny loop/cusp with a wide butt stroke can disappear entirely. */
function strokeFlat(a: Point, b: Point, c: Point, d: Point, radius: number, tolerance: number): boolean {
  if (!(radius > 0)) return true;
  const first = distance(a, b) > 1e-10 ? b : c, last = distance(c, d) > 1e-10 ? c : b;
  const dx = d.x - a.x, dy = d.y - a.y, minimumCosine = 1 - Math.min(1, tolerance / radius);
  return aligned(dx, dy, first.x - a.x, first.y - a.y, minimumCosine)
    && aligned(dx, dy, d.x - last.x, d.y - last.y, minimumCosine);
}

function cubic(points: Point[], a: Point, b: Point, c: Point, d: Point, tolerance: number, radius: number, depth = 0): void {
  if (Math.max(segmentDistance(b, a, d), segmentDistance(c, a, d)) <= tolerance && strokeFlat(a, b, c, d, radius, tolerance)) { append(points, d); return; }
  if (depth >= 18) throw new Error('Curve exceeds bounded subdivision depth; simplify the path');
  const ab = midpoint(a, b), bc = midpoint(b, c), cd = midpoint(c, d);
  const abc = midpoint(ab, bc), bcd = midpoint(bc, cd), center = midpoint(abc, bcd);
  cubic(points, a, ab, abc, center, tolerance, radius, depth + 1);
  cubic(points, center, bcd, cd, d, tolerance, radius, depth + 1);
}
function quadratic(points: Point[], a: Point, b: Point, c: Point, tolerance: number, radius: number, depth = 0): void {
  if (segmentDistance(b, a, c) <= tolerance && strokeFlat(a, b, b, c, radius, tolerance)) { append(points, c); return; }
  if (depth >= 18) throw new Error('Curve exceeds bounded subdivision depth; simplify the path');
  const ab = midpoint(a, b), bc = midpoint(b, c), center = midpoint(ab, bc);
  quadratic(points, a, ab, center, tolerance, radius, depth + 1);
  quadratic(points, center, bc, c, tolerance, radius, depth + 1);
}

/** SVG endpoint-to-center elliptical arc conversion (including radii correction). */
function arc(points: Point[], start: Point, command: Extract<PathCommand, { type: 'A' }>, tolerance: number, radius: number): readonly [Point, Point] | undefined {
  const end = { x: command.x, y: command.y };
  let rx = Math.abs(command.rx), ry = Math.abs(command.ry);
  if (!rx || !ry) { append(points, end); const direction = tangent(start, end); return direction ? [direction, direction] : undefined; }
  if (distance(start, end) < 1e-10) return; // SVG identical endpoints omit the arc.
  const rotation = (command.rotation % 360) * Math.PI / 180;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const dx = (start.x - end.x) / 2, dy = (start.y - end.y) / 2;
  const x = cos * dx + sin * dy, y = -sin * dx + cos * dy;
  const scale = Math.hypot(x / rx, y / ry);
  if (scale > 1) { rx *= scale; ry *= scale; }
  const ux = x / rx, uy = y / ry, square = ux * ux + uy * uy;
  const factor = (command.largeArc === command.sweep ? -1 : 1) * Math.sqrt(Math.max(0, (1 - square) / square));
  const centerX = factor * rx * uy, centerY = -factor * ry * ux;
  const cx = cos * centerX - sin * centerY + start.x / 2 + end.x / 2;
  const cy = sin * centerX + cos * centerY + start.y / 2 + end.y / 2;
  const first = Math.atan2((y - centerY) / ry, (x - centerX) / rx);
  const last = Math.atan2((-y - centerY) / ry, (-x - centerX) / rx);
  let sweep = last - first;
  if (command.sweep && sweep < 0) sweep += 2 * Math.PI;
  if (!command.sweep && sweep > 0) sweep -= 2 * Math.PI;
  // Largest radius bounds the ellipse's deviation from each circular chord.
  const step = Math.min(Math.PI / 8, 2 * Math.acos(Math.max(-1, 1 - tolerance / Math.max(rx, ry))));
  const count = Math.max(1, Math.ceil(Math.abs(sweep) / step));
  if (!Number.isFinite(count) || count > MAX_CONTOUR_SAMPLES) throw new Error('Arc exceeds the contour sample limit; increase contour spacing');
  const arcTangent = (angle: number): Point => {
    const dx = -rx * Math.sin(angle) * cos - ry * Math.cos(angle) * sin;
    const dy = -rx * Math.sin(angle) * sin + ry * Math.cos(angle) * cos;
    const length = Math.hypot(dx, dy), direction = sweep < 0 ? -1 : 1;
    return { x: direction * dx / length, y: direction * dy / length };
  };
  const ellipsePoint = (angle: number): Point => {
    const ex = rx * Math.cos(angle), ey = ry * Math.sin(angle);
    return { x: cx + cos * ex - sin * ey, y: cy + sin * ex + cos * ey };
  };
  const emit = (firstAngle: number, lastAngle: number, a: Point, b: Point, depth = 0): void => {
    if (radius > 0) {
      const firstDirection = arcTangent(firstAngle), lastDirection = arcTangent(lastAngle);
      const dx = b.x - a.x, dy = b.y - a.y, minimumCosine = 1 - Math.min(1, tolerance / radius);
      if (!aligned(dx, dy, firstDirection.x, firstDirection.y, minimumCosine)
        || !aligned(dx, dy, lastDirection.x, lastDirection.y, minimumCosine)) {
        if (depth >= 18) throw new Error('Arc exceeds bounded subdivision depth; simplify the path or reduce stroke width');
        const angle = firstAngle / 2 + lastAngle / 2, center = ellipsePoint(angle);
        emit(firstAngle, angle, a, center, depth + 1);
        emit(angle, lastAngle, center, b, depth + 1);
        return;
      }
    }
    append(points, b);
  };
  let previous = start, previousAngle = first;
  for (let i = 1; i <= count; i++) {
    const angle = first + sweep * i / count, point = i === count ? end : ellipsePoint(angle);
    emit(previousAngle, angle, previous, point);
    previous = point; previousAngle = angle;
  }
  return [arcTangent(first), arcTangent(first + sweep)];
}

function resample(ring: readonly Point[], spacing: number): Point[] {
  let count = 0;
  for (let i = 0; i < ring.length; i++) count += Math.max(1, Math.ceil(distance(ring[i]!, ring[(i + 1) % ring.length]!) / spacing));
  if (!Number.isFinite(count) || count > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
  return samplePolygon(ring, spacing);
}
/** Flatten once at rest; preserve authored corners separately from curve subdivision. */
function flattenedSubpaths(commands: readonly PathCommand[], spacing: number, radius: number): StrokeSubpath[] {
  const paths: StrokeSubpath[] = [];
  let active: Point[] | undefined, corners: boolean[] = [], current: Point | undefined;
  let incoming: (Point | undefined)[] = [], outgoing: (Point | undefined)[] = [];
  let drawable = false;
  let total = 0;
  const tolerance = Math.min(0.25, spacing / 8);
  const finish = (closed: boolean) => {
    if (!active) return;
    if (!drawable) { active = undefined; return; }
    if (closed && active.length > 1) {
      if (distance(active[0]!, active[active.length - 1]!) < 1e-10) {
        incoming[0] = incoming[active.length - 1];
        active.pop(); corners.pop(); incoming.length = active.length; outgoing.length = active.length;
      } else {
        const closing = tangent(active[active.length - 1]!, active[0]!);
        outgoing[active.length - 1] = closing; incoming[0] = closing;
      }
    }
    total += active.length;
    if (total > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
    paths.push({ points: active, corners, incoming, outgoing, closed });
    if (paths.length > MAX_CONTOUR_RINGS) throw new Error(`Geometry exceeds ${MAX_CONTOUR_RINGS} subpaths`);
    active = undefined;
  };
  for (const command of commands) {
    if (command.type === 'M') {
      finish(false);
      current = { x: command.x, y: command.y };
      active = [current]; corners = [true]; incoming = []; outgoing = []; drawable = false;
    } else if (command.type === 'Z') {
      if (!current) throw new Error('Close command has no active contour');
      if (active) { current = active[0]!; drawable = true; }
      finish(true);
    } else {
      if (!current) throw new Error('Weighted paths must begin with M');
      // SVG permits drawing again after Z, from the just-closed subpath start.
      if (!active) { active = [current]; corners = [true]; incoming = []; outgoing = []; }
      drawable = true;
      const start = active[active.length - 1]!, previousLength = active.length;
      const end = { x: command.x, y: command.y };
      let firstTangent: Point | undefined, lastTangent: Point | undefined;
      if (command.type === 'L') {
        firstTangent = lastTangent = tangent(start, end);
        append(active, end);
      } else if (command.type === 'C') {
        const first = { x: command.x1, y: command.y1 }, second = { x: command.x2, y: command.y2 };
        firstTangent = tangent(start, first) ?? tangent(start, second) ?? tangent(start, end);
        lastTangent = tangent(second, end) ?? tangent(first, end) ?? tangent(start, end);
        cubic(active, start, first, second, end, tolerance, radius);
      } else if (command.type === 'Q') {
        const control = { x: command.x1, y: command.y1 };
        firstTangent = tangent(start, control) ?? tangent(start, end);
        lastTangent = tangent(control, end) ?? tangent(start, end);
        quadratic(active, start, control, end, tolerance, radius);
      } else {
        const tangents = arc(active, start, command, tolerance, radius);
        firstTangent = tangents?.[0]; lastTangent = tangents?.[1];
      }
      if (firstTangent) outgoing[previousLength - 1] = firstTangent;
      if (lastTangent) incoming[active.length - 1] = lastTangent;
      for (let i = previousLength; i < active.length; i++) corners.push(false);
      corners[active.length - 1] = true;
      current = end;
      if (total + active.length > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
    }
  }
  finish(false);
  return paths;
}

function filledRings(subpaths: readonly StrokeSubpath[], spacing: number): Point[][] {
  const rings: Point[][] = [];
  let total = 0;
  for (const { points } of subpaths) {
    let active = points;
    if (active.length > 1 && distance(active[0]!, active[active.length - 1]!) < 1e-10) active = active.slice(0, -1);
    // SVG implicitly closes open fills; collinear/zero-length subpaths have no ink.
    // Do not mistake a self-crossing ring's zero signed area for a harmless line.
    if (active.length < 3 || active.every(point => Math.abs(cross(active[0]!, active[1]!, point)) < 1e-10)) continue;
    const ring = resample(active, spacing);
    total += ring.length;
    if (total > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
    rings.push(ring);
  }
  return rings;
}

function onSegment(a: Point, b: Point, p: Point): boolean {
  return Math.abs(cross(a, b, p)) < 1e-8 && p.x >= Math.min(a.x, b.x) - 1e-8 && p.x <= Math.max(a.x, b.x) + 1e-8
    && p.y >= Math.min(a.y, b.y) - 1e-8 && p.y <= Math.max(a.y, b.y) + 1e-8;
}
function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x)
    || Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y)) return false;
  return (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0)
    || onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
}

/** Resolve SVG winding transitions, not simply 'first ring outer'. Islands become separate parts. */
function groupRings(rings: readonly Point[][], rule: 'evenodd' | 'nonzero'): Point[][][] {
  for (const ring of rings) assertSimpleShape({ id: 'rest', fill: '', contours: [ring] });
  for (let r = 0; r < rings.length; r++) for (let s = r + 1; s < rings.length; s++) {
    const first = rings[r]!, second = rings[s]!;
    for (let i = 0; i < first.length; i++) for (let j = 0; j < second.length; j++) {
      if (intersects(first[i]!, first[(i + 1) % first.length]!, second[j]!, second[(j + 1) % second.length]!)) {
        throw new Error('Rest contours touch or intersect; simplify the filled path before binding');
      }
    }
  }
  const areas = rings.map(area);
  if (areas.some(value => !Number.isFinite(value) || Math.abs(value) < 1e-8)) throw new Error('Rest contour has invalid or zero area');
  const parents = rings.map((ring, index) => {
    let parent = -1;
    for (let candidate = 0; candidate < rings.length; candidate++) {
      if (candidate !== index && Math.abs(areas[candidate]!) > Math.abs(areas[index]!)
        && containsPoint(rings[candidate]!, ring[0]!)
        && (parent < 0 || Math.abs(areas[candidate]!) < Math.abs(areas[parent]!))) parent = candidate;
    }
    return parent;
  });
  const result: Point[][][] = [], outers = new Map<number, Point[][]>();
  const order = rings.map((_, index) => index).sort((a, b) => Math.abs(areas[b]!) - Math.abs(areas[a]!) || a - b);
  const winding: number[] = [], owner: number[] = [];
  for (const index of order) {
    const parent = parents[index]!, outside = parent < 0 ? 0 : winding[parent]!;
    const inside = rule === 'evenodd' ? 1 - outside : outside + Math.sign(areas[index]!);
    winding[index] = inside;
    const outer = outside === 0 && inside !== 0, hole = outside !== 0 && inside === 0;
    if (outer) {
      const part = [areas[index]! > 0 ? rings[index]! : [...rings[index]!].reverse()];
      result.push(part); outers.set(index, part); owner[index] = index;
    } else {
      owner[index] = parent < 0 ? -1 : owner[parent]!;
      if (hole) {
        const part = outers.get(owner[index]!);
        if (!part) throw new Error('Could not resolve filled contour nesting');
        part.push(areas[index]! < 0 ? rings[index]! : [...rings[index]!].reverse());
      }
    }
  }
  return result;
}

/** Collinear polylines have one expanded outline if they do not backtrack.
 * Reversals require general join/overlap stroke expansion. */
function straightEndpoints(commands: readonly PathCommand[]): readonly [Point, Point] | null {
  const first = commands[0], last = commands[commands.length - 1];
  if (commands.length < 2 || first?.type !== 'M' || last?.type !== 'L') return null;
  const length = distance(first, last);
  if (!(length > 1e-8) || !Number.isFinite(length)) return null;
  const dx = (last.x - first.x) / length, dy = (last.y - first.y) / length;
  let previous = 0;
  for (let i = 1; i < commands.length; i++) {
    const command = commands[i]!;
    if (command.type !== 'L') return null;
    const x = command.x - first.x, y = command.y - first.y;
    const along = x * dx + y * dy;
    if (Math.abs(x * dy - y * dx) > 1e-8 || along < previous - 1e-8 || along > length + 1e-8) return null;
    previous = along;
  }
  return [first, last];
}

function strokeRing(node: PathNode, spacing: number): Point[] {
  const endpoints = straightEndpoints(node.commands);
  if (!endpoints) throw new Error('Straight-stroke fast path requires monotonic collinear endpoints');
  const [a, b] = endpoints;
  const length = distance(a, b), radius = node.paint.strokeWidth / 2;
  if (!(length > 1e-8) || !Number.isFinite(length) || !(radius > 0) || !Number.isFinite(radius)) throw new Error('Straight stroke dimensions must be finite and positive');
  let outline: Point[];
  if (node.paint.lineCap === 'round') {
    const step = Math.min(Math.PI / 4, 2 * Math.acos(Math.max(-1, 1 - Math.min(0.25, spacing / 8) / radius)));
    const segments = Math.max(2, Math.ceil(Math.PI / step));
    if (!Number.isFinite(segments) || segments * 2 + 2 > MAX_CONTOUR_SAMPLES
      || Math.ceil((2 * length + 2 * Math.PI * radius) / spacing) + segments * 2 + 2 > MAX_CONTOUR_SAMPLES) {
      throw new Error('Stroke outline exceeds the contour sample limit; increase contour spacing');
    }
    outline = capsuleOutline(length, radius, segments, spacing);
  } else {
    const extension = node.paint.lineCap === 'square' ? radius : 0;
    outline = resample([{ x: -extension, y: -radius }, { x: length + extension, y: -radius },
      { x: length + extension, y: radius }, { x: -extension, y: radius }], spacing);
  }
  const dx = (b.x - a.x) / length, dy = (b.y - a.y) / length;
  return outline.map(point => ({ x: a.x + dx * point.x - dy * point.y, y: a.y + dy * point.x + dx * point.y }));
}

/** Local-space, fixed rest sampling. Curves use <= min(.25, spacing/8) chord error.
 * Stroke crossings are unioned at rest; dashes and clipping require source expansion. */
export function samplePathGeometry(node: PathNode, spacing: number): SampledGeometry {
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error('Contour spacing must be positive and finite');
  if (node.commands.length > MAX_DEFORMATION_COMMANDS) throw new Error(`Weighted paths are limited to ${MAX_DEFORMATION_COMMANDS} commands`);
  if (node.clipPath !== null) throw new Error('Clipped artwork cannot be weighted; remove or expand the clipping first');
  for (const command of node.commands) for (const value of Object.values(command)) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Path coordinates must be finite');
  }
  const paint = node.paint;
  const hasFill = paint.fill !== null && paint.fillOpacity > 0;
  const hasStroke = paint.stroke !== null && paint.strokeOpacity > 0 && paint.strokeWidth > 0;
  if (hasStroke && paint.dashArray.length) throw new Error('Dashed strokes cannot be weighted; expand them to filled paths first');
  const parts: SampledPart[] = [];
  // Keep the established capsule topology for monotonic straight strokes.
  const straight = straightEndpoints(node.commands) !== null;
  const subpaths = !straight && (hasFill || hasStroke) ? flattenedSubpaths(node.commands, spacing, hasStroke ? paint.strokeWidth / 2 : 0) : [];
  if (hasFill && !straight) {
    const rings = filledRings(subpaths, spacing);
    for (const contours of groupRings(rings, paint.fillRule)) parts.push({ layer: 'fill', fill: paint.fill!, opacity: paint.fillOpacity, contours });
  }
  if (hasStroke) {
    const outlines = straight ? [[strokeRing(node, spacing)]] : strokeOutlines(subpaths, paint, spacing, MAX_CONTOUR_SAMPLES, MAX_CONTOUR_RINGS);
    for (const contours of outlines) parts.push({ layer: 'stroke', fill: paint.stroke!, opacity: paint.strokeOpacity, contours });
  }
  if (!parts.length) throw new Error('Selected path has no visible filled area or stroke outline');
  const count = parts.reduce((sum, part) => sum + part.contours.reduce((total, ring) => total + ring.length, 0), 0);
  if (count > MAX_CONTOUR_SAMPLES) throw new Error(`Geometry exceeds ${MAX_CONTOUR_SAMPLES} samples; increase contour spacing`);
  const rings = parts.reduce((sum, part) => sum + part.contours.length, 0);
  if (rings > MAX_CONTOUR_RINGS) throw new Error(`Geometry exceeds ${MAX_CONTOUR_RINGS} rings; simplify the path`);
  for (const part of parts) assertSimpleShape({ id: node.id, fill: part.fill, contours: part.contours });
  return { parts };
}

/** Minimum width of the convex hull: the thinnest dimension at any orientation, unlike an axis-aligned box. */
export function minimumWidth(points: readonly Point[]): number {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const chain = (input: readonly Point[]): Point[] => {
    const result: Point[] = [];
    for (const point of input) {
      while (result.length >= 2 && cross(result[result.length - 2]!, result[result.length - 1]!, point) <= 0) result.pop();
      result.push(point);
    }
    return result.slice(0, -1);
  };
  const hull = [...chain(sorted), ...chain([...sorted].reverse())];
  if (hull.length < 3) return 0;
  let width = Infinity;
  for (let index = 0; index < hull.length; index++) {
    const a = hull[index]!, b = hull[(index + 1) % hull.length]!, edge = distance(a, b);
    if (edge === 0) continue;
    let far = 0;
    for (const point of hull) far = Math.max(far, Math.abs(cross(a, b, point)) / edge);
    width = Math.min(width, far);
  }
  return width;
}

/** Compare spacing and thickness in the same (artboard) space, so rotation and scale cannot hide coarse sampling. */
export function coarseSpacingWarnings(outerRings: readonly (readonly Point[])[], spacing: number): readonly string[] {
  return outerRings.some(ring => spacing * 2 >= minimumWidth(ring)) ? [COARSE_SPACING_WARNING] : [];
}

/** Separate outer parts may become overlapping under a pose even when each ring stays
 * simple. Islands inside another part's hole remain disjoint filled regions. */
export function assertDisjointParts(parts: readonly SampledPart[]): void {
  let samples = 0, rings = 0;
  for (const part of parts) {
    rings += part.contours.length;
    for (const ring of part.contours) samples += ring.length;
  }
  if (samples > MAX_CONTOUR_SAMPLES || rings > MAX_CONTOUR_RINGS) {
    throw new Error(`Geometry exceeds the ${MAX_CONTOUR_SAMPLES}-sample or ${MAX_CONTOUR_RINGS}-ring topology validation budget`);
  }
  for (let first = 0; first < parts.length; first++) for (let second = first + 1; second < parts.length; second++) {
    if ((parts[first]!.layer ?? 'fill') !== (parts[second]!.layer ?? 'fill')) continue;
    const a = parts[first]!.contours, b = parts[second]!.contours;
    for (const ring of a) for (const other of b) {
      for (let i = 0; i < ring.length; i++) for (let j = 0; j < other.length; j++) {
        if (intersects(ring[i]!, ring[(i + 1) % ring.length]!, other[j]!, other[(j + 1) % other.length]!)) {
          throw new Error('Deformation folds or overlaps formerly disjoint filled parts; reduce the bend');
        }
      }
    }
    const pointA = a[0]![0]!, pointB = b[0]![0]!;
    if ((containsPoint(b[0]!, pointA) && !b.some((hole, index) => index > 0 && containsPoint(hole, pointA)))
      || (containsPoint(a[0]!, pointB) && !a.some((hole, index) => index > 0 && containsPoint(hole, pointB)))) {
      throw new Error('Deformation overlaps formerly disjoint filled parts; reduce the bend');
    }
  }
}

const MAX_FLIP_PASSES = 12;
/** Swap shared edges until triangles are as even as their vertices allow (Delaunay). Earcut's long slivers would
 * stretch colors sampled at one end of a limb across the other. Coverage and outline edges do not change. */
export function evenTriangles(vertices: readonly Point[], source: readonly number[]): readonly number[] {
  const triangles = [...source], count = vertices.length;
  const cross = (a: Point, b: Point, c: Point) => (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
  for (let pass = 0; pass < MAX_FLIP_PASSES; pass++) {
    const edges = new Map<number, number>(), touched = new Set<number>();
    let flipped = false;
    for (let slot = 0; slot < triangles.length; slot++) {
      const triangle = slot-slot%3, a = triangles[slot]!, b = triangles[triangle+(slot+1)%3]!;
      const key = a < b ? a*count+b : b*count+a, other = edges.get(key);
      if (other === undefined) { edges.set(key, slot); continue; }
      const neighbor = other-other%3;
      if (touched.has(triangle) || touched.has(neighbor) || neighbor === triangle) continue;
      const c = triangles[triangle+(slot+2)%3]!, d = triangles[neighbor+(other+2)%3]!;
      const A = vertices[a]!, B = vertices[b]!, C = vertices[c]!, D = vertices[d]!;
      // The swapped diagonal must cross the shared edge well inside it, or a triangle would flatten or turn over.
      const c1 = cross(C, D, A), c2 = cross(C, D, B), d1 = cross(A, B, C), d2 = cross(A, B, D), limit = 1e-6*((A.x-B.x)**2+(A.y-B.y)**2+(C.x-D.x)**2+(C.y-D.y)**2);
      if (c1*c2 >= 0 || d1*d2 >= 0 || Math.min(Math.abs(c1), Math.abs(c2), Math.abs(d1), Math.abs(d2)) <= limit) continue;
      const angle = (p: Point) => Math.atan2(Math.abs(cross(p, A, B)), (A.x-p.x)*(B.x-p.x)+(A.y-p.y)*(B.y-p.y));
      if (angle(C)+angle(D) <= Math.PI+1e-9) continue;
      triangles.splice(triangle, 3, c, d, b); triangles.splice(neighbor, 3, d, c, a);
      touched.add(triangle); touched.add(neighbor);
      flipped = true;
    }
    if (!flipped) break;
  }
  return triangles;
}

/** Indices address the concatenated rings. Only call after simple-ring validation. */
export function triangulateContours(contours: readonly (readonly Point[])[]): readonly number[] {
  const coordinates: number[] = [], holes: number[] = [];
  for (let ring = 0; ring < contours.length; ring++) {
    if (ring) holes.push(coordinates.length / 2);
    for (const point of contours[ring]!) coordinates.push(point.x, point.y);
  }
  const triangles = earcut(coordinates, holes, 2);
  // Earcut can emit flat ears along resampled straight edges after a pose. A
  // triangle whose height is below 1e-9 of its longest edge covers no visible
  // area but defines an ill-conditioned paint plane, so it is dropped.
  let count = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i]! * 2, b = triangles[i + 1]! * 2, c = triangles[i + 2]! * 2;
    const ex = coordinates[b]! - coordinates[a]!, ey = coordinates[b + 1]! - coordinates[a + 1]!;
    const fx = coordinates[c]! - coordinates[a]!, fy = coordinates[c + 1]! - coordinates[a + 1]!;
    const gx = fx - ex, gy = fy - ey;
    const longest = Math.max(ex * ex + ey * ey, fx * fx + fy * fy, gx * gx + gy * gy);
    if (Math.abs(ex * fy - ey * fx) <= 1e-9 * longest) continue;
    triangles[count++] = triangles[i]!;
    triangles[count++] = triangles[i + 1]!;
    triangles[count++] = triangles[i + 2]!;
  }
  triangles.length = count;
  if (!triangles.length) throw new Error('Contour geometry could not be triangulated');
  return Object.freeze(triangles);
}
