import { IDENTITY, inverse, multiply, transform, transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { blendTwoBoneIk, ikBendOf, solveTwoBoneIk } from './ik.ts';
import type { IkBend } from './ik.ts';
import { createSkeleton } from './skeleton.ts';
import type { Skeleton } from './skeleton.ts';

export type RigMode = 'setup' | 'pose';
export interface RigBone {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly length: number;
  readonly restLocal: Affine;
  /** Explicit automatic-weighting reach (artboard units) and outer falloff fraction; absent = automatic. */
  readonly influence?: BoneInfluence;
  /** Two-bone IK: in Pose this bone and its parent turn so its tip meets the target bone's joint. */
  readonly ik?: BoneIk;
}
export interface BoneIk {
  readonly targetId: string;
  readonly bend: IkBend;
  /** 0 = the bones' own rotations, 1 (when absent) = fully IK. Clips can key it. */
  readonly mix?: number;
}
export interface BoneInfluence {
  readonly range: number;
  readonly softness: number;
}
export const MAX_BONE_INFLUENCE_RANGE = 1e9;
export interface RigState {
  readonly bones: readonly RigBone[];
  readonly pose: Readonly<Record<string, Affine>>;
  /** Animated IK blend by lower bone, replacing its authored mix. Only evaluated frames carry this. */
  readonly ikMix?: Readonly<Record<string, number>>;
}
export interface RigSelection {
  readonly id: string;
  readonly part: 'bone' | 'joint' | 'tip';
}
export type BoneEdit = { readonly kind: 'delta'; readonly delta: Affine }
  | { readonly kind: 'endpoint'; readonly point: Point }
  | { readonly kind: 'local'; readonly local: Affine }
  | { readonly kind: 'length'; readonly length: number };
export interface EvaluatedRigBone {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly length: number;
  readonly world: Affine;
  readonly start: Point;
  readonly end: Point;
}

export const EMPTY_RIG: RigState = Object.freeze({ bones: Object.freeze([]), pose: Object.freeze({}) });
interface CompiledLimb {
  readonly lower: number;
  readonly target: number;
  readonly bend: IkBend;
  readonly mix: number;
}
interface CompiledRig {
  readonly byId: ReadonlyMap<string, RigBone>;
  /** IK limbs by the index of their upper bone. */
  readonly limbs: ReadonlyMap<number, CompiledLimb>;
  readonly skeleton: Skeleton;
  readonly indices: ReadonlyMap<string, number>;
  readonly children: ReadonlyMap<string, readonly string[]>;
}
const compiledRigs = new WeakMap<readonly RigBone[], CompiledRig>();

function matrix(value: Affine): Affine {
  if (value.length !== 6) throw new Error('An affine transform must contain six numbers');
  inverse(value);
  return Object.isFrozen(value) ? value : Object.freeze([...value]) as Affine;
}
function sameMatrix(a: Affine, b: Affine): boolean {
  return a.every((value, index) => value === b[index]);
}
function point(value: Point): void {
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) throw new Error('Bone points must be finite');
}
function length(value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error('Bone length must be positive and finite');
}
/** Set parent-space tip distance without changing translation, transverse scale, or shear. */
function stretchLocal(local: Affine, boneLength: number, distance: number): Affine {
  length(distance);
  const scale = distance / (boneLength * Math.hypot(local[0], local[1]));
  return [local[0] * scale, local[1] * scale, local[2], local[3], local[4], local[5]];
}
function compile(bones: readonly RigBone[]): CompiledRig {
  const cached = compiledRigs.get(bones);
  if (cached) return cached;
  const byId = new Map<string, RigBone>();
  const children = new Map<string, string[]>();
  for (const bone of bones) {
    if (!bone.id || byId.has(bone.id)) throw new Error('Bone IDs must be nonempty and unique');
    if (!bone.name.trim()) throw new Error('Bone name must not be empty');
    length(bone.length);
    if (bone.restLocal.length !== 6) throw new Error('An affine transform must contain six numbers');
    byId.set(bone.id, bone);
    children.set(bone.id, []);
  }
  for (const bone of bones) {
    if (bone.parentId !== null) {
      const siblings = children.get(bone.parentId);
      if (!siblings) throw new Error(`Unknown bone parent: ${bone.parentId}`);
      siblings.push(bone.id);
    }
  }
  // Upper bone → the lower bone that carries the IK settings.
  const drivers = new Map<string, RigBone>();
  for (const bone of bones) {
    if (!bone.ik) continue;
    if (bone.parentId === null) throw new Error(`“${bone.name}” needs a parent bone for IK`);
    if (!byId.has(bone.ik.targetId)) throw new Error(`Unknown IK target: ${bone.ik.targetId}`);
    if (bone.ik.bend !== 1 && bone.ik.bend !== -1) throw new Error('IK bend must be 1 or -1');
    if (bone.ik.mix !== undefined && !(bone.ik.mix >= 0 && bone.ik.mix <= 1)) throw new Error('IK blend must be within 0–1');
    const upper = byId.get(bone.parentId)!;
    if (upper.ik || drivers.has(upper.id)) throw new Error(`“${upper.name}” is already moved by another IK target`);
    drivers.set(upper.id, bone);
  }
  const ownAncestor = (bone: RigBone): boolean => {
    let at = bone;
    for (let i = 0; i < bones.length; i++) {
      if (at.parentId === null) return false;
      at = byId.get(at.parentId)!;
    }
    return true;
  };
  const indices = new Map<string, number>();
  const visiting = new Set<string>();
  const ordered: RigBone[] = [];
  const visit = (bone: RigBone): void => {
    if (indices.has(bone.id)) return;
    if (visiting.has(bone.id)) throw new Error(ownAncestor(bone) ? 'Bone hierarchy must not contain cycles'
      : 'An IK target cannot follow the limb it moves. Choose a bone outside that limb.');
    visiting.add(bone.id);
    if (bone.parentId !== null) visit(byId.get(bone.parentId)!);
    // A limb is solved at its upper bone, so its target must already be in place.
    const driver = drivers.get(bone.id);
    if (driver) visit(byId.get(driver.ik!.targetId)!);
    visiting.delete(bone.id);
    indices.set(bone.id, ordered.length);
    ordered.push(bone);
  };
  for (const bone of bones) visit(bone);
  const skeleton = createSkeleton(ordered.map(bone => ({
    ...bone, parent: bone.parentId === null ? null : indices.get(bone.parentId)!,
  })));
  const limbs = new Map([...drivers].map(([upper, lower]) => [indices.get(upper)!,
    { lower: indices.get(lower.id)!, target: indices.get(lower.ik!.targetId)!, bend: lower.ik!.bend, mix: lower.ik!.mix ?? 1 }]));
  const compiled = { skeleton, indices, children, byId, limbs };
  compiledRigs.set(bones, compiled);
  return compiled;
}
function boneFor(rig: RigState, id: string): RigBone {
  const bone = compile(rig.bones).byId.get(id);
  if (!bone) throw new Error(`Unknown bone: ${id}`);
  return bone;
}
export function rigLocal(rig: RigState, id: string, mode: RigMode): Affine {
  const bone = boneFor(rig, id);
  if (mode === 'setup') return bone.restLocal;
  const local = Object.hasOwn(rig.pose, id) ? rig.pose[id] : undefined;
  if (!local) throw new Error(`Missing bone pose: ${id}`);
  return local;
}
/** Pose scale of a parent relative to its rest world, per local axis. Children do not inherit it. */
function frameScale(parentWorld: Affine, parentRest: Affine): readonly [number, number] {
  return [Math.hypot(parentWorld[0], parentWorld[1]) / Math.hypot(parentRest[0], parentRest[1]),
    Math.hypot(parentWorld[2], parentWorld[3]) / Math.hypot(parentRest[2], parentRest[3])];
}
/** Child local → parent-world frame: keep the (stretched) origin, cancel the parent's pose scale. */
function toFrame(local: Affine, [sx, sy]: readonly [number, number]): Affine {
  return [local[0] / sx, local[1] / sy, local[2] / sx, local[3] / sy, local[4], local[5]];
}
function fromFrame(frame: Affine, [sx, sy]: readonly [number, number]): Affine {
  return [frame[0] * sx, frame[1] * sy, frame[2] * sx, frame[3] * sy, frame[4], frame[5]];
}
function parentScale(rig: RigState, parentId: string | null, mode: RigMode): readonly [number, number] {
  if (parentId === null || mode === 'setup') return [1, 1];
  return frameScale(worldFor(rig, parentId, mode), worldFor(rig, parentId, 'setup'));
}
export function evaluateRig(rig: RigState, mode: RigMode): readonly EvaluatedRigBone[] {
  const { skeleton, limbs } = compile(rig.bones);
  let world: readonly Affine[] = skeleton.restWorld;
  if (mode === 'pose') {
    // Stretching or scaling a posed bone moves its children's origins (they stay on the tip)
    // without stretching, shearing or resizing the children themselves.
    const posed: Affine[] = [];
    const place = (index: number): Affine => {
      const bone = skeleton.bones[index]!;
      const local = Object.hasOwn(rig.pose, bone.id) ? rig.pose[bone.id] : undefined;
      if (!local || local.length !== 6) throw new Error(`Missing or invalid bone pose: ${bone.id}`);
      const parent = bone.parent === null ? null : posed[bone.parent]!;
      return parent === null ? local
        : multiply(parent, toFrame(local, frameScale(parent, skeleton.restWorld[bone.parent!]!)));
    };
    for (let index = 0; index < skeleton.bones.length; index++) {
      // The lower bone of an IK limb was already placed with its upper bone.
      posed[index] ??= place(index);
      const limb = limbs.get(index);
      if (!limb) continue;
      const target = posed[limb.target]!, upper = posed[index]!, lower = place(limb.lower), bone = skeleton.bones[limb.lower]!;
      [posed[index], posed[limb.lower]] = blendTwoBoneIk(upper, lower,
        solveTwoBoneIk(upper, lower, bone.length, { x: target[4], y: target[5] }, limb.bend), limb.bend, rig.ikMix?.[bone.id] ?? limb.mix);
    }
    world = posed;
  }
  return skeleton.bones.map((bone, index) => {
    const localWorld = world[index]!;
    const start = transformPoint(localWorld, { x: 0, y: 0 });
    const end = transformPoint(localWorld, { x: bone.length, y: 0 });
    point(start);
    point(end);
    return {
      id: bone.id, name: bone.name,
      parentId: bone.parent === null ? null : skeleton.bones[bone.parent]!.id,
      length: bone.length, world: localWorld, start, end,
    };
  });
}
export function rigDescendants(rig: RigState, id: string): ReadonlySet<string> {
  boneFor(rig, id);
  const { children } = compile(rig.bones);
  const result = new Set<string>();
  const pending = [...children.get(id)!];
  while (pending.length) {
    const child = pending.pop()!;
    result.add(child);
    pending.push(...children.get(child)!);
  }
  return result;
}
function worldFor(rig: RigState, id: string | null, mode: RigMode): Affine {
  if (id === null) return IDENTITY;
  const compiled = compile(rig.bones);
  const index = compiled.indices.get(id);
  if (index === undefined) throw new Error(`Unknown bone: ${id}`);
  if (mode === 'setup') return compiled.skeleton.restWorld[index]!;
  return evaluateRig(rig, mode)[index]!.world;
}
function state(bones: readonly RigBone[], pose: Readonly<Record<string, Affine>>): RigState {
  const result = Object.freeze({ bones: Object.freeze(bones), pose: Object.freeze(pose) });
  // Validate both worlds before publishing a command or preview, including numeric overflow.
  evaluateRig(result, 'setup');
  evaluateRig(result, 'pose');
  return result;
}
function replaceBone(rig: RigState, id: string, replacement: RigBone, pose = rig.pose): RigState {
  return state(rig.bones.map(bone => bone.id === id ? Object.freeze(replacement) : bone), pose);
}

export function createRigBone(rig: RigState, id: string, parentId: string | null, start: Point, end: Point): RigState {
  point(start);
  point(end);
  if (compile(rig.bones).indices.has(id)) throw new Error(`Duplicate bone: ${id}`);
  const parentRest = worldFor(rig, parentId, 'setup');
  const parentInverse = inverse(parentRest);
  const localStart = parentId === null ? start : { x: boneFor(rig, parentId).length, y: 0 };
  const localEnd = transformPoint(parentInverse, end);
  const dx = localEnd.x - localStart.x, dy = localEnd.y - localStart.y;
  const boneLength = Math.hypot(dx, dy);
  length(boneLength);
  const restLocal = matrix(transform(localStart.x, localStart.y, Math.atan2(dy, dx)));
  const bone: RigBone = Object.freeze({ id, name: `Bone ${id.replace(/^bone-/, '')}`, parentId, length: boneLength, restLocal });
  return state([...rig.bones, bone], { ...rig.pose, [id]: restLocal });
}
export function renameRigBone(rig: RigState, id: string, name: string): RigState {
  const bone = boneFor(rig, id);
  if (!name.trim()) throw new Error('Bone name must not be empty');
  return bone.name === name ? rig : replaceBone(rig, id, { ...bone, name });
}
/** The lower bone (carrying the IK settings) of the limb this bone belongs to or is the target of. */
export function ikLimbOf(rig: RigState, id: string): RigBone | undefined {
  return rig.bones.find(bone => bone.ik && (bone.id === id || bone.parentId === id))
    ?? rig.bones.find(bone => bone.ik?.targetId === id);
}
/** How strongly IK moves the limb of this lower bone in the given pose or frame. */
export function ikMixOf(rig: RigState, lower: RigBone): number {
  return rig.ikMix?.[lower.id] ?? lower.ik?.mix ?? 1;
}
/** Free-standing IK targets only steer a limb, so automatic weights must not attach artwork to them. */
export function ikHandles(bones: readonly RigBone[]): ReadonlySet<string> {
  const parents = new Set(bones.map(bone => bone.parentId));
  const targets = new Set(bones.flatMap(bone => bone.ik ? [bone.ik.targetId] : []));
  return new Set(bones.filter(bone => bone.parentId === null && targets.has(bone.id) && !parents.has(bone.id)).map(bone => bone.id));
}
/** Add a root bone at the lower bone's tip and let it steer that bone and its parent. The current rest and pose
 * both keep their shape; the bend follows the limb's own, clockwise when it is straight. */
export function createRigIk(rig: RigState, lowerId: string, targetId: string): RigState {
  const bone = boneFor(rig, lowerId);
  if (bone.parentId === null) throw new Error(`“${bone.name}” needs a parent bone for IK`);
  if (bone.ik) throw new Error(`“${bone.name}” already has an IK target`);
  if (compile(rig.bones).indices.has(targetId)) throw new Error(`Duplicate bone: ${targetId}`);
  const find = (mode: RigMode): readonly [EvaluatedRigBone, IkBend | 0] => {
    const bones = evaluateRig(rig, mode), lower = bones.find(candidate => candidate.id === lowerId)!;
    return [lower, ikBendOf(bones.find(candidate => candidate.id === bone.parentId)!.world, lower.world)];
  };
  const [rest, restBend] = find('setup'), [posed, posedBend] = find('pose');
  const dx = rest.end.x - rest.start.x, dy = rest.end.y - rest.start.y, angle = Math.atan2(dy, dx);
  const restLocal = matrix(transform(rest.end.x, rest.end.y, angle));
  const target: RigBone = Object.freeze({ id: targetId, name: `${bone.name} target`, parentId: null, length: Math.hypot(dx, dy) / 4, restLocal });
  const lower: RigBone = Object.freeze({ ...bone, ik: Object.freeze({ targetId, bend: restBend || posedBend || 1 }) });
  const unmoved = posed.end.x === rest.end.x && posed.end.y === rest.end.y;
  return state([...rig.bones.map(candidate => candidate.id === lowerId ? lower : candidate), target],
    { ...rig.pose, [targetId]: unmoved ? restLocal : matrix(transform(posed.end.x, posed.end.y, angle)) });
}
/** Change or remove (null) the IK of a limb's lower bone. */
export function setRigIk(rig: RigState, id: string, ik: BoneIk | null): RigState {
  const bone = boneFor(rig, id);
  if (ik ? bone.ik?.targetId === ik.targetId && bone.ik.bend === ik.bend && (bone.ik.mix ?? 1) === (ik.mix ?? 1) : !bone.ik) return rig;
  const { ik: _previous, ...rest } = bone;
  return replaceBone(rig, id, ik ? { ...rest, ik: Object.freeze({ targetId: ik.targetId, bend: ik.bend, ...((ik.mix ?? 1) === 1 ? {} : { mix: ik.mix! }) }) } : rest);
}
/** Set or clear (null) a bone's explicit influence envelope. */
export function setRigInfluence(rig: RigState, id: string, influence: BoneInfluence | null): RigState {
  const bone = boneFor(rig, id);
  if (influence && (!Number.isFinite(influence.range) || influence.range <= 0 || influence.range > MAX_BONE_INFLUENCE_RANGE
    || !Number.isFinite(influence.softness) || influence.softness < 0 || influence.softness > 1)) {
    throw new Error(`Bone range must be positive and at most ${MAX_BONE_INFLUENCE_RANGE}; softness must be between zero and one`);
  }
  if (!influence && !bone.influence) return rig;
  if (influence && bone.influence?.range === influence.range && bone.influence.softness === influence.softness) return rig;
  const { influence: _previous, ...rest } = bone;
  return replaceBone(rig, id, influence ? { ...rest, influence: Object.freeze({ range: influence.range, softness: influence.softness }) } : rest);
}
export function setRigLocal(rig: RigState, id: string, local: Affine, mode: RigMode): RigState {
  const bone = boneFor(rig, id);
  const oldLocal = rigLocal(rig, id, mode);
  const stored = matrix(local);
  if (sameMatrix(oldLocal, stored)) return rig;
  if (mode === 'pose') return state(rig.bones, { ...rig.pose, [id]: stored });
  const oldPose = rigLocal(rig, id, 'pose');
  const posed = sameMatrix(oldPose, bone.restLocal)
    ? stored : matrix(multiply(multiply(stored, inverse(bone.restLocal)), oldPose));
  return replaceBone(rig, id, { ...bone, restLocal: stored }, { ...rig.pose, [id]: posed });
}
export function setRigLength(rig: RigState, id: string, value: number): RigState {
  length(value);
  const bone = boneFor(rig, id);
  if (bone.length === value) return rig;
  const pose = { ...rig.pose };
  const bones = rig.bones.map(candidate => {
    if (candidate.id === id) return Object.freeze({ ...candidate, length: value });
    if (candidate.parentId !== id) return candidate;
    const local = candidate.restLocal;
    // Reparent round-trips leave the tip origin a few ulps off; still treat it as connected.
    const tolerance = 1e-9 * Math.max(1, bone.length);
    if (Math.abs(local[4] - bone.length) > tolerance || Math.abs(local[5]) > tolerance) return candidate;
    const restLocal = matrix([local[0], local[1], local[2], local[3], value, 0]);
    const oldPose = rigLocal(rig, candidate.id, 'pose');
    pose[candidate.id] = sameMatrix(oldPose, local)
      ? restLocal : matrix(multiply(multiply(restLocal, inverse(local)), oldPose));
    return Object.freeze({ ...candidate, restLocal });
  });
  return state(bones, pose);
}
/** Where the pose actually puts a bone, IK included, as a local matrix under `parentId`. */
export function evaluatedLocal(rig: RigState, id: string, parentId: string | null = boneFor(rig, id).parentId): Affine {
  return fromFrame(multiply(inverse(worldFor(rig, parentId, 'pose')), worldFor(rig, id, 'pose')), parentScale(rig, parentId, 'pose'));
}
export function reparentRigBone(rig: RigState, id: string, parentId: string | null): RigState {
  const bone = boneFor(rig, id);
  if (parentId === id || (parentId !== null && rigDescendants(rig, id).has(parentId))) {
    throw new Error('A bone cannot be parented to itself or its descendants (cycle)');
  }
  if (parentId !== null) boneFor(rig, parentId);
  if (bone.parentId === parentId) return rig;
  const restLocal = matrix(multiply(inverse(worldFor(rig, parentId, 'setup')), worldFor(rig, id, 'setup')));
  const poseLocal = matrix(evaluatedLocal(rig, id, parentId));
  return replaceBone(rig, id, { ...bone, parentId, restLocal }, { ...rig.pose, [id]: poseLocal });
}
/** Uniform scale of a rotation, move, uniform resize or horizontal/vertical flip; null for stretching or skewing. */
export function similarityScale(delta: Affine): number | null {
  const scale = Math.hypot(delta[0], delta[1]), near = (value: number): boolean => Math.abs(value) <= 1e-9 * scale;
  return scale > 0 && ((near(delta[0] - delta[3]) && near(delta[1] + delta[2]))
    || (near(delta[0] + delta[3]) && near(delta[1]) && near(delta[2]))) ? scale : null;
}
/** Carry a root bone and all its descendants through an artboard-space similarity, rest and pose alike. A flip
 * mirrors every bone across its own axis, so bones keep pointing along local +x without being reflected themselves. */
export function transformRigTree(rig: RigState, rootId: string, delta: Affine): RigState {
  const scale = similarityScale(delta);
  if (scale === null) throw new Error('Bones cannot be stretched or skewed with artwork');
  if (boneFor(rig, rootId).parentId !== null) throw new Error('Only a whole skeleton can move with artwork');
  if (sameMatrix(delta, IDENTITY)) return rig;
  const tree = new Set([rootId, ...rigDescendants(rig, rootId)]);
  const side = delta[0] * delta[3] - delta[1] * delta[2] < 0 ? -1 : 1;
  const carry = (id: string, local: Affine): Affine => {
    if (id !== rootId) return matrix([local[0], local[1] * side, local[2] * side, local[3], local[4] * scale, local[5] * scale * side]);
    const world = multiply(delta, local);
    return matrix([world[0] / scale, world[1] / scale, world[2] / scale * side, world[3] / scale * side, world[4], world[5]]);
  };
  const pose = { ...rig.pose };
  const bones = rig.bones.map(bone => {
    if (!tree.has(bone.id)) return bone;
    pose[bone.id] = carry(bone.id, rigLocal(rig, bone.id, 'pose'));
    return Object.freeze({ ...bone, length: bone.length * scale, restLocal: carry(bone.id, bone.restLocal),
      ...(bone.influence ? { influence: Object.freeze({ ...bone.influence, range: Math.min(MAX_BONE_INFLUENCE_RANGE, bone.influence.range * scale) }) } : {}),
      ...(bone.ik && side < 0 ? { ik: Object.freeze({ ...bone.ik, bend: bone.ik.bend === 1 ? -1 as const : 1 as const }) } : {}) });
  });
  return state(bones, pose);
}
/** Independent copies of whole skeletons: fresh IDs and names, same placement, pose and influence.
 * IK survives when its target is copied too. */
export interface RigCopy {
  readonly ids: ReadonlyMap<string, string>;
  readonly bones: readonly RigBone[];
  readonly pose: RigState['pose'];
}
export function copyRigTrees(rig: RigState, rootIds: readonly string[], freshId: () => string, freshName: (name: string) => string): RigCopy {
  const chosen = new Set(rootIds.flatMap(id => [id, ...rigDescendants(rig, id)]));
  const sources = rig.bones.filter(bone => chosen.has(bone.id));
  const ids = new Map(sources.map(bone => [bone.id, freshId()]));
  return { ids,
    bones: sources.map(({ ik, ...bone }) => {
      const targetId = ik && ids.get(ik.targetId);
      return Object.freeze({ ...bone, id: ids.get(bone.id)!, name: freshName(bone.name),
        parentId: bone.parentId === null ? null : ids.get(bone.parentId)!, ...(targetId ? { ik: Object.freeze({ ...ik, targetId }) } : {}) });
    }),
    pose: Object.fromEntries(sources.map(bone => [ids.get(bone.id)!, rigLocal(rig, bone.id, 'pose')])) };
}
export function addRigCopy(rig: RigState, copy: RigCopy): RigState {
  return copy.bones.length ? state([...rig.bones, ...copy.bones], { ...rig.pose, ...copy.pose }) : rig;
}

export function deleteRigBone(rig: RigState, id: string): RigState {
  const removed = new Set([id, ...rigDescendants(rig, id)]);
  const pose = { ...rig.pose };
  for (const removedId of removed) delete pose[removedId];
  return state(rig.bones.filter(bone => !removed.has(bone.id)).map(bone => {
    if (!bone.ik || !removed.has(bone.ik.targetId)) return bone;
    const { ik: _lost, ...rest } = bone;
    return Object.freeze(rest);
  }), pose);
}
export function resetRigPose(rig: RigState): RigState {
  if (rig.bones.every(bone => sameMatrix(bone.restLocal, rigLocal(rig, bone.id, 'pose')))) return rig;
  return state(rig.bones, Object.fromEntries(rig.bones.map(bone => [bone.id, bone.restLocal])));
}
export function editRigBone(rig: RigState, id: string, mode: RigMode, edit: BoneEdit): RigState {
  if (edit.kind === 'local') return setRigLocal(rig, id, edit.local, mode);
  if (edit.kind === 'length') {
    if (mode === 'setup') return setRigLength(rig, id, edit.length);
    return setRigLocal(rig, id, stretchLocal(rigLocal(rig, id, mode), boneFor(rig, id).length, edit.length), mode);
  }
  const bone = boneFor(rig, id);
  const scale = parentScale(rig, bone.parentId, mode);
  const local = rigLocal(rig, id, mode);
  const frame = toFrame(local, scale);
  const parent = worldFor(rig, bone.parentId, mode);
  if (edit.kind === 'delta') {
    matrix(edit.delta);
    if (sameMatrix(edit.delta, IDENTITY)) return rig;
    return setRigLocal(rig, id, fromFrame(multiply(multiply(multiply(inverse(parent), edit.delta), parent), frame), scale), mode);
  }
  point(edit.point);
  const world = multiply(parent, frame);
  const oldEndpoint = transformPoint(world, { x: bone.length, y: 0 });
  if (edit.point.x === oldEndpoint.x && edit.point.y === oldEndpoint.y) return rig;
  const endpoint = transformPoint(inverse(parent), edit.point);
  // The joint follows parent stretch, but aim in the unscaled axes so rotation preserves width.
  const dx = (endpoint.x - local[4]) * scale[0], dy = (endpoint.y - local[5]) * scale[1];
  const distance = Math.hypot(dx, dy);
  length(distance);
  const rotation = Math.atan2(dy, dx) - Math.atan2(local[1], local[0]);
  const rotated = multiply(transform(0, 0, rotation), [local[0], local[1], local[2], local[3], 0, 0]);
  const rotatedLocal: Affine = [rotated[0], rotated[1], rotated[2], rotated[3], local[4], local[5]];
  // Child origins remain in this bone's local frame, so connected children inherit its stretched tip.
  if (mode === 'pose') return setRigLocal(rig, id, stretchLocal(rotatedLocal, bone.length, distance), mode);
  const next = setRigLocal(rig, id, rotatedLocal, mode);
  return setRigLength(next, id, distance / Math.hypot(local[0], local[1]));
}
