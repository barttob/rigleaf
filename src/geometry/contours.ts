import { transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { skinPoint, skinningPalette } from '../rig/skinning.ts';
import type { Influence } from '../rig/skinning.ts';
import type { Skeleton } from '../rig/skeleton.ts';

export interface ContourSample {
  readonly point: Point;
  readonly influences: readonly Influence[];
}
export interface BoundShape {
  readonly id: string;
  readonly fill: string;
  readonly contours: readonly (readonly ContourSample[])[];
  readonly artworkToSkeleton: Affine;
  readonly skeletonToWorld: Affine;
}
/** Closed rings without a duplicate endpoint. First ring is outer; remaining rings are holes. */
export interface EvaluatedShape {
  readonly id: string;
  readonly fill: string;
  readonly contours: readonly (readonly Point[])[];
}

/** Fixed rest-space sampling. Never resample a posed contour: point correspondence is the bake contract. */
export function samplePolygon(vertices: readonly Point[], spacing: number): Point[] {
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error('Contour spacing must be positive');
  if (vertices.length < 3) throw new Error('A closed contour needs at least three vertices');
  const result: Point[] = [];
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]!, b = vertices[(i+1)%vertices.length]!;
    if (![a.x,a.y,b.x,b.y].every(Number.isFinite)) throw new Error('Contour coordinates must be finite');
    const count = Math.max(1,Math.ceil(Math.hypot(b.x-a.x,b.y-a.y)/spacing));
    for (let j = 0; j < count; j++) {
      const t = j/count;
      result.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});
    }
  }
  return result;
}

/** Rest outline of a straight, round-capped stroke. General stroke expansion is NOT implemented. */
export function capsuleOutline(length: number, radius: number, arcSegments: number, spacing: number): Point[] {
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(radius) || radius <= 0
    || !Number.isInteger(arcSegments) || arcSegments < 2) throw new Error('Invalid capsule dimensions or arc quality');
  const vertices: Point[] = [{x:0,y:-radius}];
  for (let i = 0; i <= arcSegments; i++) {
    const angle = -Math.PI/2 + Math.PI*i/arcSegments;
    vertices.push({x:length+radius*Math.cos(angle),y:radius*Math.sin(angle)});
  }
  for (let i = 0; i < arcSegments; i++) {
    const angle = Math.PI/2 + Math.PI*i/arcSegments;
    vertices.push({x:radius*Math.cos(angle),y:radius*Math.sin(angle)});
  }
  return samplePolygon(vertices,spacing);
}

export function bindContours(
  id: string, fill: string, contours: readonly (readonly Point[])[],
  artworkToSkeleton: Affine, skeletonToWorld: Affine,
  influences: (skeletonPoint: Point) => readonly Influence[],
): BoundShape {
  return {id,fill,artworkToSkeleton,skeletonToWorld,contours:contours.map(contour => contour.map(point => ({
    point, influences:influences(transformPoint(artworkToSkeleton,point)),
  })))};
}

export function evaluateContours(shapes: readonly BoundShape[], skeleton: Skeleton, poseWorld: readonly Affine[]): EvaluatedShape[] {
  return shapes.map(shape => {
    const palette = skinningPalette(skeleton,poseWorld,shape.artworkToSkeleton,shape.skeletonToWorld);
    const evaluated = {id:shape.id,fill:shape.fill,contours:shape.contours.map(contour =>
      contour.map(sample => skinPoint(sample.point,sample.influences,palette)))};
    assertSimpleShape(evaluated);
    return evaluated;
  });
}

function cross(a: Point, b: Point, c: Point): number {
  return (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
}
function onSegment(a: Point,b: Point,p: Point): boolean {
  return Math.abs(cross(a,b,p)) < 1e-8 && p.x >= Math.min(a.x,b.x)-1e-8 && p.x <= Math.max(a.x,b.x)+1e-8
    && p.y >= Math.min(a.y,b.y)-1e-8 && p.y <= Math.max(a.y,b.y)+1e-8;
}
function intersects(a: Point,b: Point,c: Point,d: Point): boolean {
  return (cross(a,b,c)*cross(a,b,d) < 0 && cross(c,d,a)*cross(c,d,b) < 0)
    || onSegment(a,b,c) || onSegment(a,b,d) || onSegment(c,d,a) || onSegment(c,d,b);
}
/** Whether segment a–b meets a ring. As edge `own` of that same ring it skips itself, its neighbours and every pair an
 * earlier edge already checked; -1 checks the whole ring. */
export function crossesRing(a: Point,b: Point,ring: readonly Point[],own = -1): boolean {
  const n = ring.length, left = Math.min(a.x,b.x)-1e-8, right = Math.max(a.x,b.x)+1e-8, top = Math.min(a.y,b.y)-1e-8, bottom = Math.max(a.y,b.y)+1e-8;
  const last = own === 0 ? n-1 : n;
  for (let j = own < 0 ? 0 : own+2;j < last;j++) {
    const c = ring[j]!, d = ring[j+1 === n ? 0 : j+1]!;
    if ((c.x < left && d.x < left) || (c.x > right && d.x > right) || (c.y < top && d.y < top) || (c.y > bottom && d.y > bottom)) continue;
    if (intersects(a,b,c,d)) return true;
  }
  return false;
}
const MAX_LOOP_CUTS = 64;
/** Cut the loops a folded ring makes where it crosses itself, and drop repeated points. `kept` lists the surviving
 * vertices in order, `loops` the pieces cut away, and `loopArea` their total: what a viewer sees as holes or twists. */
export function untangleRing(ring: readonly Point[]): { readonly kept: readonly number[]; readonly loops: readonly (readonly number[])[]; readonly loopArea: number } {
  const loops: (readonly number[])[] = [];
  let kept: number[] = [], loopArea = 0;
  const same = (a: number, b: number) => Math.hypot(ring[a]!.x-ring[b]!.x,ring[a]!.y-ring[b]!.y) < 1e-6;
  const distinct = (indices: readonly number[]) => {
    const result: number[] = [];
    for (const index of indices) if (!result.length || !same(result[result.length-1]!,index)) result.push(index);
    while (result.length > 1 && same(result[0]!,result[result.length-1]!)) result.pop();
    return result;
  };
  /** Area of a closed run of vertices joined through the crossing point. */
  const area = (points: readonly number[],through: Point) => {
    let sum = 0, previous = through;
    for (const index of points) { const p = ring[index]!; sum += (previous.x-through.x)*(p.y-through.y)-(p.x-through.x)*(previous.y-through.y); previous = p; }
    return Math.abs(sum)/2;
  };
  kept = distinct(ring.map((_,index) => index));
  for (let cuts = 0;cuts < MAX_LOOP_CUTS;cuts++) {
    const n = kept.length;
    let next: number[] | null = null;
    for (let i = 0;i < n-2 && !next;i++) {
      const a = ring[kept[i]!]!, b = ring[kept[i+1]!]!;
      const left = Math.min(a.x,b.x)-1e-8, right = Math.max(a.x,b.x)+1e-8, top = Math.min(a.y,b.y)-1e-8, bottom = Math.max(a.y,b.y)+1e-8;
      for (let j = i+2;j < n;j++) {
        if (i === 0 && j === n-1) continue;
        const c = ring[kept[j]!]!, d = ring[kept[(j+1)%n]!]!;
        if ((c.x < left && d.x < left) || (c.x > right && d.x > right) || (c.y < top && d.y < top) || (c.y > bottom && d.y > bottom)) continue;
        if (!intersects(a,b,c,d)) continue;
        const from = cross(c,d,a), to = cross(c,d,b), t = from === to ? 1 : Math.max(0,Math.min(1,from/(from-to)));
        const through = {x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};
        const loop = kept.slice(i+1,j+1), rest = [...kept.slice(j+1),...kept.slice(0,i+1)];
        const loopSize = area(loop,through), restSize = area(rest,through), cutLoop = loopSize <= restSize;
        loopArea += Math.min(loopSize,restSize);
        next = distinct(cutLoop ? [...kept.slice(0,i+1),...kept.slice(j+1)] : loop);
        loops.push(distinct(cutLoop ? loop : rest));
        break;
      }
    }
    if (!next) break;
    kept = next;
    if (kept.length < 3) break;
  }
  return {kept,loops,loopArea};
}
export function containsPoint(contour: readonly Point[], p: Point): boolean {
  let inside = false;
  for (let i = 0,j = contour.length-1;i < contour.length;j = i++) {
    const a = contour[i]!, b = contour[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x) inside = !inside;
  }
  return inside;
}

/** Pick a scanline interior with clearance from edges; vertex averages can lie outside concave rings. */
export function interiorPoint(contour: readonly Point[]): Point {
  let low = Infinity, high = -Infinity;
  for (const p of contour) { low = Math.min(low,p.y); high = Math.max(high,p.y); }
  let best: Point | undefined, clearance = -1;
  for (let scan = 1;scan < 10;scan++) {
    const y = low+(high-low)*scan/10;
    const crossings: number[] = [];
    for (let i = 0;i < contour.length;i++) {
      const a = contour[i]!,b = contour[(i+1)%contour.length]!;
      if ((a.y > y) !== (b.y > y)) crossings.push(a.x+(b.x-a.x)*(y-a.y)/(b.y-a.y));
    }
    crossings.sort((a,b) => a-b);
    for (let i = 0;i+1 < crossings.length;i += 2) {
      const point = {x:(crossings[i]!+crossings[i+1]!)/2,y};
      let distance = Infinity;
      for (let edge = 0;edge < contour.length;edge++) {
        const a = contour[edge]!,b = contour[(edge+1)%contour.length]!;
        const dx = b.x-a.x,dy = b.y-a.y;
        const t = Math.max(0,Math.min(1,((point.x-a.x)*dx+(point.y-a.y)*dy)/(dx*dx+dy*dy)));
        distance = Math.min(distance,(point.x-a.x-t*dx)**2+(point.y-a.y-t*dy)**2);
      }
      if (distance > clearance) { best = point; clearance = distance; }
    }
  }
  if (!best || clearance <= 0) throw new Error('Contour has no measurable interior');
  return best;
}

/** Earcut assumes simple disjoint rings. Fail visibly on folds instead of corrupting the bake.
 * Quadratic validation is acceptable for these small feasibility fixtures, not a production mesh pipeline. */
export function assertSimpleShape(shape: EvaluatedShape): void {
  if (!shape.contours.length) throw new Error('Shape needs an outer contour');
  for (let r = 0;r < shape.contours.length;r++) {
    const ring = shape.contours[r]!;
    if (ring.length < 3 || ring.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) throw new Error('Invalid contour');
    let area = 0;
    for (let i = 0;i < ring.length;i++) {
      const a = ring[i]!, b = ring[(i+1)%ring.length]!;
      area += a.x*b.y-b.x*a.y;
      if (Math.hypot(a.x-b.x,a.y-b.y) < 1e-8) throw new Error('Contour has a zero-length edge');
      for (let s = r;s < shape.contours.length;s++) {
        if (crossesRing(a,b,shape.contours[s]!,s === r ? i : -1)) throw new Error('Deformation folds or intersects contours; reduce the bend or revise weights');
      }
    }
    if (Math.abs(area) < 1e-8) throw new Error('Contour has zero area');
    if (r > 0) {
      if (!containsPoint(shape.contours[0]!,ring[0]!)) throw new Error('Hole escaped the outer contour');
      for (let s = 1;s < r;s++) {
        const other = shape.contours[s]!;
        if (containsPoint(other,ring[0]!) || containsPoint(ring,other[0]!)) throw new Error('Nested holes are outside this prototype support');
      }
    }
  }
}
