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
 * there, each side of the limb follows its own bone instead and compresses toward the line where the two sides meet. */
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
  readonly strength: number;
  /** Rest distance over which the correction fades in from the bone's axis. */
  readonly ramp: number;
  /** Half-thickness of the artwork both bones share; anything much farther out only sits beside the limb. */
  readonly thickness: number;
}
interface Skin {
  readonly boneIds: readonly string[];
  readonly parts: readonly { readonly contours: readonly (readonly { readonly point: Point; readonly influences: readonly Influence[] }[])[] }[];
}
const SHARED_WEIGHT = 0.05;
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
    const line = unit({ x: parentInward.x + childInward.x, y: parentInward.y + childInward.y });
    if (!line) continue;
    let normal: Point = { x: -line.y, y: line.x };
    if (dot(normal, parentLimb) < 0) normal = scaled(normal, -1);
    if (dot(normal, parentLimb) < 1e-6 || dot(normal, childLimb) > -1e-6) continue;
    const from = apply(a, bone.start), to = apply(b, bone.start);
    // A joint pulled off its parent opens a gap that a crease would have to bridge; let blending take over.
    const strength = 1 - Math.hypot(from.x - to.x, from.y - to.y) / (0.1 * length);
    if (strength <= 0) continue;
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
      strength, ramp: 0.02 * length, thickness });
  }
  return result;
}

/** Move a blended sample onto its side of every crease it belongs to. Samples outside the bend are returned as they are. */
export function creasePoint(point: Point, influences: readonly Influence[], palette: readonly Affine[], creases: readonly Crease[], blended: Point): Point {
  let x = blended.x, y = blended.y;
  for (const crease of creases) {
    let parentWeight = 0, childWeight = 0;
    for (const { bone, weight } of influences) { if (bone === crease.parent) parentWeight += weight; else if (bone === crease.child) childWeight += weight; }
    const pair = parentWeight + childWeight;
    if (!pair) continue;
    const offset = subtract(point, crease.origin), away = dot(offset, crease.parentSide), onParent = away >= 0;
    const height = dot(offset, crease.inward[onParent ? 0 : 1]);
    if (height <= 0 || height >= 2 * crease.thickness) continue;
    const own = onParent ? parentWeight : childWeight;
    // Weights painted against the sample's own side keep their blended position.
    const amount = crease.strength * Math.min(1, height / crease.ramp, 4 - 2 * height / crease.thickness) * Math.min(1, 2 * own / pair) * pair;
    if (!amount) continue;
    const { direction, reach, approach } = crease.limbs[onParent ? 0 : 1];
    const p = apply(palette[crease.parent]!, point), c = apply(palette[crease.child]!, point);
    let target = onParent ? p : c;
    // Distances along the bone from the meeting line: at rest, and how much of that the bend uses up. The sample on the
    // line moves by all of it and farther ones by less, so material (and its gradient) compresses instead of piling up.
    const relative = subtract(target, crease.joint), free = Math.abs(away) * approach;
    const room = reach - dot(relative, direction) + free;
    const used = Math.min(free - dot(relative, crease.normal) / dot(direction, crease.normal), room);
    if (used > 0) {
      const span = Math.min(3 * used, room);
      if (free < span) {
        const back = used * (1 - free / span) ** Math.min(2, span / used);
        target = { x: target.x + direction.x * back, y: target.y + direction.y * back };
      }
    }
    x += amount * (target.x - (parentWeight * p.x + childWeight * c.x) / pair);
    y += amount * (target.y - (parentWeight * p.y + childWeight * c.y) / pair);
  }
  return x === blended.x && y === blended.y ? blended : { x, y };
}
