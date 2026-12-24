import { parsePath, type PathCommand } from '../import/path.ts';
import { inverse, multiply, transformPoint, type Affine, type Point } from '../math/affine.ts';
import { ellipseArc, ellipsePoint } from './arc.ts';
import type { GradientCoordinate, PathNode, SvgScene } from '../scene/types.ts';
import { smoothPath } from './svg.ts';

/** A normalized, self-contained paint definition and its bind-time material frame. */
export interface MaterialGradient {
  readonly id: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stops: readonly { readonly offset: number; readonly color: string; readonly opacity: number }[];
  readonly transform: Affine;
}
export interface GradientPatch {
  readonly indices: readonly [number, number, number];
  /** Unit horizontal gradient coordinates to the evaluated coordinate system. */
  readonly transform: Affine;
  /** A constant material coordinate, including zero-length SVG gradients (1). */
  readonly constant?: number;
}

/** Exact extrema of canonical lines, quadratic/cubic Beziers and SVG elliptical arcs.
 * Stroke outlines, control-point hulls and sampling density never affect this bbox. */
export function pathGeometryBounds(commands: readonly PathCommand[]): { x: number; y: number; width: number; height: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let point: Point = { x: 0, y: 0 }, start = point;
  let drawn = false;
  const include = (p: Point) => { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); };
  for (const command of commands) {
    if (command.type === 'Z') { if (drawn) include(start); point = start; continue; }
    const end = { x: command.x, y: command.y };
    if (command.type === 'M') { point = start = end; drawn = false; continue; }
    if (command.type === 'A' && point.x === end.x && point.y === end.y) continue;
    include(point); include(end); drawn = true;
    if (command.type === 'Q' || command.type === 'C') {
      const p0 = point, p1 = { x: command.x1, y: command.y1 };
      const p2 = command.type === 'C' ? { x: command.x2, y: command.y2 } : end;
      const value = (t: number): Point => {
        const u = 1 - t;
        return command.type === 'Q'
          ? { x: u*u*p0.x+2*u*t*p1.x+t*t*end.x, y: u*u*p0.y+2*u*t*p1.y+t*t*end.y }
          : { x: u*u*u*p0.x+3*u*u*t*p1.x+3*u*t*t*p2.x+t*t*t*end.x, y: u*u*u*p0.y+3*u*u*t*p1.y+3*u*t*t*p2.y+t*t*t*end.y };
      };
      for (const axis of ['x','y'] as const) {
        if (command.type === 'Q') {
          const denominator = p0[axis] - 2*p1[axis] + end[axis];
          const t = (p0[axis] - p1[axis]) / denominator;
          if (t > 0 && t < 1) include(value(t));
        } else {
          const a = -p0[axis]+3*p1[axis]-3*p2[axis]+end[axis];
          const b = 2*(p0[axis]-2*p1[axis]+p2[axis]);
          const c = p1[axis]-p0[axis];
          if (Math.abs(a) < 1e-14 * Math.max(1, Math.abs(b), Math.abs(c))) {
            const t = -c/b; if (t > 0 && t < 1) include(value(t));
          } else {
            const discriminant = b*b-4*a*c;
            if (discriminant >= 0) {
              const root = Math.sqrt(discriminant);
              for (const t of [(-b-root)/(2*a),(-b+root)/(2*a)]) if (t > 0 && t < 1) include(value(t));
            }
          }
        }
      }
    } else if (command.type === 'A') {
      const arc = ellipseArc(point, command);
      if (arc) {
        const { rx, ry, cos: co, sin: si, first, sweep } = arc;
        const modulo = (v: number) => ((v % (2*Math.PI))+2*Math.PI) % (2*Math.PI);
        for (const t of [Math.atan2(-ry*si,rx*co),Math.atan2(ry*co,rx*si)]) {
          for (const theta of [t,t+Math.PI]) {
            const distance = command.sweep ? modulo(theta-first) : modulo(first-theta);
            if (distance <= Math.abs(sweep)+1e-12) include(ellipsePoint(arc, theta));
          }
        }
      }
    }
    point = end;
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX-minX, height: maxY-minY };
}

export function captureMaterialGradient(fill: string, node: PathNode, artworkWorld: Affine, scene?: SvgScene): MaterialGradient | undefined {
  const match = /^url\(#([^\s)]+)\)$/.exec(fill);
  if (!match) return undefined;
  const definition = scene?.linearGradients?.find(gradient => gradient.id === match[1]);
  if (!definition || !scene) throw new Error('Weighted gradients require a known normalized scene gradient');
  const bbox = pathGeometryBounds(node.commands);
  const object = definition.units === 'objectBoundingBox';
  const coordinate = (value: GradientCoordinate, axis: 'x' | 'y') => value.unit === 'number' ? value.value
    : value.value / 100 * (object ? 1 : axis === 'x' ? scene.viewBox.width : scene.viewBox.height);
  const frame: Affine = object ? [bbox.width,0,0,bbox.height,bbox.x,bbox.y] : [1,0,0,1,0,0];
  return Object.freeze({ id: definition.id, x1: coordinate(definition.x1,'x'), y1: coordinate(definition.y1,'y'),
    x2: coordinate(definition.x2,'x'), y2: coordinate(definition.y2,'y'), stops: Object.freeze(definition.stops.map(stop => Object.freeze({ ...stop }))),
    transform: Object.freeze(multiply(artworkWorld,multiply(frame,definition.transform))) });
}

/** Advect the material scalar at fixed vertices, then solve its affine plane on each
 * CURRENT valid triangle. This allows newly concave poses and collinear rest vertices;
 * it does not stretch a posed bbox or leave a world-space shader under the bend. */
export function gradientPatches(gradient: MaterialGradient, rest: readonly (readonly Point[])[], posed: readonly (readonly Point[])[], triangles: readonly number[]): readonly GradientPatch[] {
  const dx = gradient.x2-gradient.x1, dy = gradient.y2-gradient.y1, length2 = dx*dx+dy*dy;
  let toGradient: Affine;
  if (gradient.transform[0]*gradient.transform[3]-gradient.transform[1]*gradient.transform[2] === 0) return [];
  try { toGradient = inverse(gradient.transform); } catch { throw new Error('Material gradient frame is singular or exceeds the finite numeric range'); }
  const scalars = rest.flatMap(ring => ring.map(point => {
    if (!length2) return 1;
    const p = transformPoint(toGradient,point);
    return ((p.x-gradient.x1)*dx+(p.y-gradient.y1)*dy)/length2;
  }));
  const vertices = posed.flat(), patches: GradientPatch[] = [];
  for (let i=0;i<triangles.length;i+=3) {
    const indices = [triangles[i]!,triangles[i+1]!,triangles[i+2]!] as const;
    const [p,q,r] = indices.map(index => vertices[index]!) as [Point,Point,Point];
    const [s,t,u] = indices.map(index => scalars[index]!) as [number,number,number];
    const ex=q.x-p.x, ey=q.y-p.y, fx=r.x-p.x, fy=r.y-p.y, determinant=ex*fy-ey*fx;
    const a=((t-s)*fy-(u-s)*ey)/determinant, b=(ex*(u-s)-fx*(t-s))/determinant;
    const norm2=a*a+b*b;
    if (!Number.isFinite(norm2) || !determinant) throw new Error('Material gradient triangle is degenerate');
    if (!norm2) { patches.push({indices,transform:[1,0,0,1,0,0],constant:s}); continue; }
    // Origin p - s*(a,b)/norm2 avoids cancellation for translated artwork.
    const transform: Affine = [a/norm2,b/norm2,-b,a,p.x-s*a/norm2,p.y-s*b/norm2];
    if (!transform.every(Number.isFinite)) throw new Error('Material gradient triangle exceeds the finite numeric range');
    patches.push({ indices, transform });
  }
  return patches;
}

/** Boundary patches use the very same cubics as the final contour. Internal edges
 * remain straight and shared, so native crisp-edge painting partitions the shape
 * without overlapping translucent triangle strokes or double-composited seams. */
export function gradientTrianglePaths(contours: readonly (readonly Point[])[], rest: readonly (readonly Point[])[], patches: readonly GradientPatch[]): readonly string[] {
  const vertices = contours.flat();
  // Match smoothPath's vertex precision on BOTH sides of every shared edge.
  // Mixing full-precision diagonals with rounded cubic endpoints leaves tiny gaps.
  const coordinates = vertices.map(point => `${Number(point.x.toFixed(6))} ${Number(point.y.toFixed(6))}`);
  const boundaries = new Map<string, string>();
  const locations = new Map<number, { ring: readonly Point[]; offset: number; local: number }>();
  const commands = parsePath(smoothPath(contours, rest));
  let commandIndex = 0, offset = 0;
  for (const ring of contours) {
    commandIndex++; // M
    for (let i = 0; i < ring.length; i++) {
      locations.set(offset+i, { ring, offset, local: i });
      const command = commands[commandIndex++]!;
      if (command.type !== 'C') throw new Error('Smooth material boundary must contain cubic segments');
      const a = offset+i, b = offset+(i+1)%ring.length;
      boundaries.set(`${a}:${b}`, `C${command.x1} ${command.y1} ${command.x2} ${command.y2} ${command.x} ${command.y}`);
      boundaries.set(`${b}:${a}`, `C${command.x2} ${command.y2} ${command.x1} ${command.y1} ${coordinates[a]!}`);
    }
    commandIndex++; // Z
    offset += ring.length;
  }
  return patches.map(patch => {
    let data = `M${coordinates[patch.indices[0]]!}`;
    for (let i = 0; i < 3; i++) {
      const a = patch.indices[i]!, b = patch.indices[(i+1)%3]!, end = vertices[b]!;
      let edge = boundaries.get(`${a}:${b}`);
      if (!edge) {
        // Earcut can omit collinear contour vertices. Reuse the entire matching
        // cubic boundary chain rather than replacing it with an uncurved chord.
        const from = locations.get(a)!, to = locations.get(b)!;
        if (from.ring === to.ring) {
          for (const direction of [1,-1]) {
            let current = from.local, candidate = '', valid = true;
            const first = vertices[a]!, dx = end.x-first.x, dy = end.y-first.y, length2 = dx*dx+dy*dy;
            while (current !== to.local) {
              const next = (current+direction+from.ring.length)%from.ring.length;
              if (next !== to.local) {
                const point = from.ring[next]!, px = point.x-first.x, py = point.y-first.y;
                if (Math.abs(dx*py-dy*px) > 1e-9*Math.max(1,length2) || px*dx+py*dy < 0 || px*dx+py*dy > length2) { valid = false; break; }
              }
              candidate += ' ' + boundaries.get(`${from.offset+current}:${from.offset+next}`)!;
              current = next;
            }
            if (valid) { edge = candidate; break; }
          }
        }
      }
      data += ' ' + (edge ?? `L${coordinates[b]!}`);
    }
    return data + ' Z';
  });
}
