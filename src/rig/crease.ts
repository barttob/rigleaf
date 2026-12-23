import type { Affine, Point } from '../math/affine.ts';
import type { EvaluatedRigBone } from './authoring.ts';
import type { Influence } from './skinning.ts';

interface Limb {
  /** Posed direction away from the joint, how far along it the bend may reach, and how fast rest samples approach the
   * rest meeting line along the bone, in posed units per rest unit of distance to that line. */
  readonly direction: Point;
  readonly reach: number;
  readonly approach: number;
}
/** One bent parent→child joint. Blended skinning pulls the inside of a bend toward the joint and leaves a notch;
 * there, each side of the limb follows its own bone instead and compresses toward the point where their edges cross. */
export interface Crease {
  readonly parent: number;
  readonly child: number;
  readonly origin: Point;
  /** Rest directions: across each bone toward the inside of this bend, and from the joint into the parent. */
  readonly inward: readonly [parent: Point, child: Point];
  readonly parentSide: Point;
  /** Posed joint, normal of the meeting line pointing to the parent's side, and each limb. */
  readonly joint: Point;
  readonly normal: Point;
  readonly limbs: readonly [parent: Limb, child: Limb];
  /** 0 for a joint on its parent's tip, 1 once it is clearly pulled off. A detached joint creases only where the edges
   * still cross; anywhere else blending bridges the gap. */
  readonly detached: number;
  /** 1 for an ordinary bend, falling to 0 where the inside changes sides: the limbs folded flat onto each other, or
   * turned half a circle from how they were drawn. */
  readonly open: number;
  /** Rest distance over which the correction fades in from the bone's axis. */
  readonly ramp: number;
  /** Rest length of the shorter bone. Skin about as far out as that is a body around the joint, not a limb along it. */
  readonly length: number;
  /** Half-thickness of the artwork both bones share; anything much farther out only sits beside the limb. */
  readonly thickness: number;
}
interface Sample { readonly point: Point; readonly influences: readonly Influence[] }
interface Skin {
  readonly boneIds: readonly string[];
  readonly parts: readonly { readonly contours: readonly (readonly Sample[])[] }[];
}
const SHARED_WEIGHT = 0.05;
/** Sine of half the angle left to such a side change below which a crease fades. */
const FLAT_FOLD = 0.08;
const thicknesses = new WeakMap<Skin, Map<number, number>>();
function sharedThickness(skin: Skin, parent: number, child: number, origin: Point, side: Point, across: readonly [Point, Point]): number {
  let known = thicknesses.get(skin);
  if (!known) thicknesses.set(skin, known = new Map());
  const cached = known.get(child);
  if (cached !== undefined) return cached;
  let thickness = 0;
  for (const part of skin.parts) for (const ring of part.contours) for (const { point, influences } of ring) {
    if (!influences.some(({ bone, weight }) => bone === parent && weight >= SHARED_WEIGHT) || !influences.some(({ bone, weight }) => bone === child && weight >= SHARED_WEIGHT)) continue;
    const offset = subtract(point, origin);
    thickness = Math.max(thickness, Math.abs(dot(offset, across[dot(offset, side) >= 0 ? 0 : 1])));
  }
  known.set(child, thickness);
  return thickness;
}

const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;
const subtract = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const scaled = (a: Point, by: number): Point => ({ x: a.x * by, y: a.y * by });
function unit(a: Point): Point | null {
  const length = Math.hypot(a.x, a.y);
  return length > 1e-9 ? { x: a.x / length, y: a.y / length } : null;
}
const turn = (m: Affine, v: Point): Point | null => unit({ x: m[0] * v.x + m[2] * v.y, y: m[1] * v.x + m[3] * v.y });
const apply = (m: Affine, p: Point): Point => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] });

/** Joints that currently bend artwork. `palette` holds rest→pose matrices in `boneIds` order. */
export function bentJoints(skin: Skin, palette: readonly Affine[], rest: readonly EvaluatedRigBone[]): readonly Crease[] {
  const indices = new Map(skin.boneIds.map((id, index) => [id, index])), bones = new Map(rest.map(bone => [bone.id, bone]));
  const result: Crease[] = [];
  for (const bone of rest) {
    const owner = bone.parentId === null ? undefined : bones.get(bone.parentId);
    const child = indices.get(bone.id), parent = owner && indices.get(owner.id);
    if (!owner || child === undefined || parent === undefined) continue;
    const shaft = subtract(owner.start, owner.end), limb = subtract(bone.end, bone.start), length = Math.min(Math.hypot(shaft.x, shaft.y), Math.hypot(limb.x, limb.y));
    // A child that starts away from its parent's tip has no shared joint to crease.
    if (Math.hypot(bone.start.x - owner.end.x, bone.start.y - owner.end.y) > 0.02 * length) continue;
    const toParent = unit(shaft), toChild = unit(limb), apart = toParent && toChild && unit(subtract(toChild, toParent));
    if (!apart) continue;
    const a = palette[parent]!, b = palette[child]!;
    const parentLimb = turn(a, toParent), childLimb = turn(b, toChild);
    let inward: Point = { x: -apart.y, y: apart.x }, parentInward = turn(a, inward), childInward = turn(b, inward);
    if (!parentLimb || !childLimb || !parentInward || !childInward) continue;
    const closing = dot(subtract(childInward, parentInward), parentLimb);
    if (Math.abs(closing) < 1e-12) continue;
    if (closing < 0) { inward = scaled(inward, -1); parentInward = scaled(parentInward, -1); childInward = scaled(childInward, -1); }
    const both = { x: parentInward.x + childInward.x, y: parentInward.y + childInward.y }, line = unit(both);
    if (!line) continue;
    let normal: Point = { x: -line.y, y: line.x };
    if (dot(normal, parentLimb) < 0) normal = scaled(normal, -1);
    if (dot(normal, parentLimb) < 1e-6 || dot(normal, childLimb) > -1e-6) continue;
    const from = apply(a, bone.start), to = apply(b, bone.start);
    const detached = Math.min(1, Math.hypot(from.x - to.x, from.y - to.y) / (0.02 * length));
    const across = (along: Point): Point => {
      const side: Point = { x: -along.y, y: along.x };
      return dot(side, inward) < 0 ? scaled(side, -1) : side;
    };
    const restNormal = scaled(apart, -1), sides = [across(toParent), across(toChild)] as const;
    const thickness = sharedThickness(skin, parent, child, bone.start, restNormal, sides);
    if (!thickness) continue;
    const posedLimb = (matrix: Affine, end: Point, along: Point, direction: Point): Limb => {
      const p = apply(matrix, end), q = apply(matrix, bone.start), size = Math.hypot(p.x - q.x, p.y - q.y);
      return { direction, reach: 0.9 * size, approach: size / Math.hypot(end.x - bone.start.x, end.y - bone.start.y) / Math.abs(dot(along, restNormal)) };
    };
    result.push({ parent, child, origin: bone.start, inward: sides, parentSide: restNormal, joint: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, normal,
      limbs: [posedLimb(a, owner.start, toParent, parentLimb), posedLimb(b, bone.end, toChild, childLimb)],
      detached, open: Math.min(1, Math.hypot(both.x, both.y) / (2 * FLAT_FOLD), dot(normal, parentLimb) / FLAT_FOLD, -dot(normal, childLimb) / FLAT_FOLD), ramp: 0.02 * length, length, thickness });
  }
  return result;
}

/** Below this share of its own side's bone, a sample belongs to the other side and keeps its blended position. */
const MINOR_SHARE = 0.25;
/** How far a sample `free` units from the corner moves when the bend uses up `used` units of an edge with `room` units.
 * The sample at the corner moves by all of it and farther ones by less, so material (and its gradient) compresses
 * instead of piling up. */
function compress(free: number, used: number, room: number): number {
  const span = Math.max(used, Math.min(3 * used, room));
  return used > 0 && free < span ? used * (1 - free / span) ** Math.min(2, span / used) : 0;
}
/** One side of a contour from the rest meeting line outward, carried rigidly by its own bone. `run` is the whole side;
 * `samples` the part within reach of the bend. */
interface Edge { readonly run: readonly number[]; readonly samples: readonly number[]; readonly points: readonly Point[]; readonly along: readonly number[] }
/** Share of the limb's half-thickness over which crossings fade: wider thins the outline early, narrower flicks. */
const END_FADE = 0.25;
function edgeDistance(p: Point, edge: Edge): number {
  let nearest = Infinity;
  for (let i = 1; i < edge.points.length; i++) {
    const a = edge.points[i - 1]!, b = edge.points[i]!, x = b.x - a.x, y = b.y - a.y, size = x * x + y * y;
    const t = size ? Math.max(0, Math.min(1, ((p.x - a.x) * x + (p.y - a.y) * y) / size)) : 0;
    nearest = Math.min(nearest, (p.x - a.x - t * x) ** 2 + (p.y - a.y - t * y) ** 2);
  }
  return Math.sqrt(nearest);
}
/** Where two edges cross, as distances along each, and how far to trust it (0–1). Bending makes crossings appear and
 * vanish only in pairs of opposite direction, or while an end of one edge lies on the other. Summing them by direction
 * and fading with the distance of those ends therefore changes gradually, even where the edges run almost parallel. */
function crossing(a: Edge, b: Edge, thickness: number): { readonly at: readonly [number, number]; readonly trust: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const { x, y } of b.points) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const endA = a.along.at(-1)!, endB = b.along.at(-1)!;
  let sum = 0, sumA = 0, sumB = 0;
  for (let i = 1; i < a.points.length; i++) {
    const p = a.points[i - 1]!, end = a.points[i]!, size = a.along[i]! - a.along[i - 1]!;
    if (size < 1e-9 || Math.max(p.x, end.x) < minX || Math.min(p.x, end.x) > maxX || Math.max(p.y, end.y) < minY || Math.min(p.y, end.y) > maxY) continue;
    const rx = end.x - p.x, ry = end.y - p.y;
    for (let j = 1; j < b.points.length; j++) {
      const q = b.points[j - 1]!, to = b.points[j]!, sx = to.x - q.x, sy = to.y - q.y, width = b.along[j]! - b.along[j - 1]!, area = rx * sy - ry * sx;
      // Parallel pieces, and the empty piece of a sample exactly on the corner, have no direction to cross.
      if (width < 1e-9 || Math.abs(area) <= 1e-9 * size * width) continue;
      const gx = q.x - p.x, gy = q.y - p.y, t = (gx * sy - gy * sx) / area, u = (gx * ry - gy * rx) / area;
      if (t < 0 || t >= 1 || u < 0 || u >= 1) continue; // Half open: a crossing on a shared vertex counts once.
      const atA = a.along[i - 1]! + t * size, atB = b.along[j - 1]! + u * width;
      const facing = Math.sign(area);
      sum += facing; sumA += facing * atA; sumB += facing * atB;
    }
  }
  if (!sum) return { at: [0, 0], trust: 0 };
  const startA = a.points[0]!, startB = b.points[0]!, corner = Math.hypot(startA.x - startB.x, startA.y - startB.y);
  const starts = Math.min(edgeDistance(startA, b), edgeDistance(startB, a)), ends = Math.min(edgeDistance(a.points.at(-1)!, b), edgeDistance(b.points.at(-1)!, a));
  return { at: [Math.max(0, Math.min(endA, sumA / sum)), Math.max(0, Math.min(endB, sumB / sum))],
    trust: Math.min(1, ends / (END_FADE * thickness)) * Math.min(1, corner ? 4 * starts / corner : 0) };
}
/** Slide an edge's samples along its own shape so that it ends `used` units out. */
function shorten(edge: Edge, used: number, targets: (Point | null)[]): void {
  const total = edge.along.at(-1)!;
  let segment = 1;
  edge.samples.forEach((sample, index) => {
    const free = edge.along[index + 1]!, at = Math.min(total, free + compress(free, used, total));
    while (segment < edge.along.length - 1 && edge.along[segment]! < at) segment++;
    const start = edge.along[segment - 1]!, size = edge.along[segment]! - start, t = size ? (at - start) / size : 0;
    const a = edge.points[segment - 1]!, b = edge.points[segment]!;
    targets[sample] = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
  });
}

/** Move a contour's blended samples onto their side of every crease. `automatic` gives the unpainted influences of
 * hand-painted samples: painting moves a sample away from the corner by as much as it would anywhere else. */
export function creaseRing(ring: readonly Sample[], palette: readonly Affine[], creases: readonly Crease[], blended: readonly Point[],
  automatic?: (vertex: number) => readonly Influence[] | undefined): readonly Point[] {
  const n = ring.length, result = [...blended];
  const shares = (influences: readonly Influence[], crease: Crease) => {
    let parent = 0, child = 0;
    for (const { bone, weight } of influences) { if (bone === crease.parent) parent += weight; else if (bone === crease.child) child += weight; }
    return { parent, child };
  };
  for (const crease of creases) {
    const side = new Int8Array(n), away = new Float64Array(n), height = new Float64Array(n), strength = new Float64Array(n).fill(1 - crease.detached);
    const targets: (Point | null)[] = Array.from({ length: n }, () => null);
    const parentMatrix = palette[crease.parent]!, childMatrix = palette[crease.child]!;
    let touched = false;
    for (let i = 0; i < n; i++) {
      const { point, influences } = ring[i]!;
      if (!influences.some(({ bone }) => bone === crease.parent || bone === crease.child)) continue;
      const offset = subtract(point, crease.origin);
      away[i] = dot(offset, crease.parentSide);
      const onParent = away[i]! >= -1e-6 * crease.ramp; // Rounding must not decide the side of a sample on the line.
      height[i] = dot(offset, crease.inward[onParent ? 0 : 1]);
      if (height[i]! <= 0 || height[i]! >= 2 * crease.thickness) continue;
      side[i] = onParent ? 1 : -1;
      targets[i] = apply(onParent ? parentMatrix : childMatrix, point);
      touched = true;
    }
    if (!touched) continue;
    const own = [...targets];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (!side[i] || !side[j] || side[i] === side[j]) continue;
      const a = ring[i]!.point, b = ring[j]!.point, t = Math.max(0, Math.min(1, away[i]! / (away[i]! - away[j]!))), corner = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
      const edge = (start: number, step: number): Edge => {
        const kind = side[start]!, points = [apply(kind > 0 ? parentMatrix : childMatrix, corner)], along = [0], samples: number[] = [], run: number[] = [];
        const { reach } = crease.limbs[kind > 0 ? 0 : 1];
        let within = true;
        for (let k = start; side[k] === kind && run.length < n; k = (k + step + n) % n) {
          run.push(k);
          if (!within) continue;
          const { parent, child } = shares(ring[k]!.influences, crease);
          const point = own[k]!, last = points.at(-1)!, distance = along.at(-1)! + Math.hypot(point.x - last.x, point.y - last.y);
          if (parent + child < 0.5) { within = false; continue; } // Another joint has taken over.
          if (distance > reach) {
            // End between samples, so the usable length never jumps from one sample to the next.
            const left = reach - along.at(-1)!, t = left / (distance - along.at(-1)!);
            points.push({ x: last.x + t * (point.x - last.x), y: last.y + t * (point.y - last.y) }); along.push(reach);
            within = false;
            continue;
          }
          points.push(point); along.push(distance); samples.push(k);
        }
        return { run, samples, points, along };
      };
      const first = edge(i, -1), second = edge(j, 1), { at: meet, trust } = crossing(first, second, crease.thickness);
      if (trust) {
        shorten(first, meet[0], targets); shorten(second, meet[1], targets);
        const settled = 1 - crease.detached * (1 - trust * Math.min(1, 4 * Math.min(...meet) / crease.thickness));
        for (const k of [...first.run, ...second.run]) strength[k] = settled;
      }
      // Folded past the end of a limb: the edges never cross, so stop at the line halfway between the bones.
      if (trust < 1) for (const k of [...first.samples, ...second.samples]) {
        const { direction, reach, approach } = crease.limbs[side[k]! > 0 ? 0 : 1], target = own[k]!, crossed = targets[k]!;
        const relative = subtract(target, crease.joint), free = Math.abs(away[k]!) * approach, room = reach - dot(relative, direction) + free;
        const back = compress(free, Math.min(free - dot(relative, crease.normal) / dot(direction, crease.normal), room), room);
        targets[k] = { x: trust * crossed.x + (1 - trust) * (target.x + direction.x * back), y: trust * crossed.y + (1 - trust) * (target.y + direction.y * back) };
      }
    }
    for (let i = 0; i < n; i++) {
      const target = targets[i];
      if (!target) continue;
      const { point, influences } = ring[i]!, now = shares(influences, crease), pair = now.parent + now.child;
      const share = (side[i]! > 0 ? now.parent : now.child) / pair;
      const unpainted = automatic?.(i), before = unpainted && shares(unpainted, crease), beforePair = before ? before.parent + before.child : 0;
      const usual = before && beforePair ? (side[i]! > 0 ? before.parent : before.child) / beforePair : 0;
      // Painting against the sample's own side pulls it off the corner, starting from the first painted percent.
      const from = share < usual ? usual : share;
      // Where the joint holds only a minority of a sample, the sample belongs to another part of the body.
      const amount = crease.open * strength[i]! * Math.max(0, Math.min(1, 4 * pair - 2, 3 - height[i]! / (0.3 * crease.length))) * Math.min(1, height[i]! / crease.ramp, 4 - 2 * height[i]! / crease.thickness) * pair * Math.min(1, share / MINOR_SHARE, from ? share / from : 0);
      if (!amount) continue;
      const mine = own[i]!, other = apply(side[i]! > 0 ? childMatrix : parentMatrix, point), at = result[i]!;
      result[i] = { x: at.x + amount * (target.x - from * mine.x - (1 - from) * other.x), y: at.y + amount * (target.y - from * mine.y - (1 - from) * other.y) };
    }
  }
  return result;
}
