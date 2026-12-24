import { animationDefaults, decomposeTransform } from './authoring.ts';
import { compileAnimation, insertSample, isPivotProperty, pivotOffset, sameKeyTime, trackPivots, type AnimationClip, type BoneValues, type PivotProperty, type Pivots, type TransformValues } from './clips.ts';
import { evaluateAnimationPreview } from './preview.ts';
import { IDENTITY, inverse, multiply, transformPoint, type Affine, type Point } from '../math/affine.ts';
import { editRigBone, evaluateRig, type BoneEdit, type RigState } from '../rig/authoring.ts';
import type { RigidBindings } from '../rig/binding.ts';
import type { WeightedBindings } from '../rig/weighted.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';

const channels = ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const;

/** Insert a local transform atomically, retaining outgoing easing on existing keys. With `previous`,
 * only channels whose value actually changed are keyed, so a rotation drag never adds X/Y/scale keys. */
export function keyTransform(clip: AnimationClip, target: 'artwork' | 'bone', id: string, time: number, values: TransformValues, previous?: TransformValues, baseline = previous): AnimationClip {
  const tracks = [...clip.tracks];
  for (const property of channels) {
    const value = values[property];
    if (previous && Math.abs(value - previous[property]) <= 1e-9 * Math.max(1, Math.abs(previous[property]))) continue;
    const index = tracks.findIndex(track => track.target === target && track.id === id && track.property === property);
    const old = index < 0 ? undefined : tracks[index];
    const easing = old?.keys.find(key => sameKeyTime(key.time, time))?.easing ?? 'linear';
    const keys = insertSample(old?.keys ?? [], { time, value, easing });
    if (!old && baseline && time > 0 && !sameKeyTime(time, 0)) keys.unshift({ time:0, value:baseline[property], easing:'linear' });
    if (old) tracks[index] = { ...old, keys };
    else tracks.push({ target, id, property, keys });
  }
  return { ...clip, tracks };
}

function artworkRest(node: SceneNode, id: string): Affine | undefined {
  if (node.id === id) return node.transform;
  if (node.kind === 'group') for (const child of node.children) {
    const rest = artworkRest(child, id);
    if (rest) return rest;
  }
  return undefined;
}

/** Attach the pivot to the rotation or scale track, never to independent translation keys. */
export function setPivot(clip: AnimationClip, id: string, property: PivotProperty, point: Point | null): AnimationClip {
  return { ...clip, tracks: clip.tracks.map(track => {
    if (track.target !== 'artwork' || track.id !== id || track.property !== property) return track;
    const { pivot, ...channel } = track;
    return point ? { ...channel, pivot: point } : channel;
  }) };
}

/** Give rotation and scale tracks that `before` lacks a center. A missing track sits at rest,
 * where every pivot offset is zero, so this never moves the artwork. */
function centerNewTracks(before: AnimationClip, clip: AnimationClip, id: string, point: Point): AnimationClip {
  let result = clip;
  for (const track of clip.tracks) {
    if (track.target !== 'artwork' || track.id !== id || !isPivotProperty(track.property)) continue;
    if (!before.tracks.some(old => old.target === 'artwork' && old.id === id && old.property === track.property)) {
      result = setPivot(result, id, track.property, point);
    }
  }
  return result;
}

export function localPivot(scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings,
  clip: AnimationClip, time: number, id: string, pivot: Point): Point {
  const rest = artworkRest(scene.root, id);
  if (!rest || id === scene.root.id) throw new Error('Select editable artwork to animate');
  const world = evaluateAnimationPreview(scene, rig, bindings, weighted, clip, time).artwork.get(id)!.world;
  return transformPoint(decomposeTransform(rest).residual, transformPoint(inverse(world), pivot));
}

/** Convert the evaluated matrix translation back to the authored X/Y channels. */
function authored(values: TransformValues, rest: TransformValues, pivots: Pivots): TransformValues {
  const offset = pivotOffset(pivots,rest,values);
  return { ...values, x: values.x - offset.x, y: values.y - offset.y };
}

const handedness = (m: Affine): number => Math.sign(m[0] * m[3] - m[1] * m[2]);

/** `turn` is the gesture's unwrapped local angle; matrices alone lose whole turns and direction. */
function localValues(local: Affine, rest: Affine, previous: Affine, rotation: number, turn: number, preserveEndpoint = false): TransformValues {
  const residual = decomposeTransform(rest).residual;
  const next = multiply(local, inverse(residual));
  const decomposition = decomposeTransform(next);
  if (!preserveEndpoint && Math.abs(decomposition.residual[2]) > 1e-8) throw new Error('This world-space transform introduces shear. Use local animation channels for this transformed parent.');
  const before = decomposeTransform(multiply(previous, inverse(residual))).values.rotation;
  let delta = decomposition.values.rotation - before;
  delta -= Math.round((delta - turn) / (Math.PI * 2)) * Math.PI * 2;
  return { ...decomposition.values, rotation: rotation + delta };
}

function rotationAt(clip: AnimationClip, target: 'artwork' | 'bone', id: string, time: number, fallback: number): number {
  // Evaluate the scalar with the same absolute-time evaluator; a rotation-only matrix preserves
  // the authored unwrapped value only modulo a turn, so use a translated scalar carrier.
  const track = clip.tracks.find(track => track.target === target && track.id === id && track.property === 'rotation');
  if (!track) return fallback;
  const carrier: AnimationClip = { ...clip, tracks: [{ target: 'bone', id: 'value', property: 'x', keys: track.keys }] };
  return compileAnimation({ artboardId: 'scalar', defaults: { artwork: {}, bones: { value: { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } } }, clips: [carrier] })[0]!.evaluate(time).bonePose.value![4];
}

/** Convert a cumulative artboard gesture back into absolute rest-based local clip channels.
 * `center` is the shared gesture center; `turn` is its unwrapped artboard angle in radians. */
export function stageArtworkKeys(scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, clip: AnimationClip, time: number, ids: readonly string[], delta: Affine, center?: Point | null, turn = 0): AnimationClip {
  if (!turn && delta.every((value, index) => value === IDENTITY[index])) return clip;
  const frame = evaluateAnimationPreview(scene, rig, bindings, weighted, clip, time);
  const defaults = animationDefaults(scene, rig);
  const nodes = new Map<string, SceneNode>();
  const parents = new Map<string, string | null>();
  const visit = (node: SceneNode, parent: string | null): void => { nodes.set(node.id, node); parents.set(node.id, parent); if (node.kind === 'group') node.children.forEach(child => visit(child, node.id)); };
  visit(scene.root, null);
  const sample = compileAnimation({ artboardId: scene.root.id, defaults, clips: [clip] })[0]!.evaluate(time);
  let result = clip;
  for (const id of ids) {
    let parent = parents.get(id);
    while (parent && !ids.includes(parent)) parent = parents.get(parent);
    if (parent) continue;
    const node = nodes.get(id);
    if (!node || id === scene.root.id) throw new Error('Select editable artwork to animate');
    const local = multiply(sample.artwork[id]!.transform, decomposeTransform(node.transform).residual);
    const world = frame.artwork.get(id)!.world;
    const transport = multiply(world, inverse(local));
    const desired = multiply(multiply(inverse(transport), delta), world);
    const rotation = rotationAt(clip, 'artwork', id, time, defaults.artwork[id]!.rotation);
    const rest = defaults.artwork[id]!;
    // Handles turn and scale around the selection center. Store that anchor on new
    // tracks, so every selected layer orbits it between keys without position tracks.
    const point = center ? transformPoint(decomposeTransform(node.transform).residual, transformPoint(inverse(world),center)) : null;
    const pivots: Pivots = { ...(point ? { rotation: point, scaleX: point, scaleY: point } : {}) };
    for (const track of clip.tracks) {
      if (track.target === 'artwork' && track.id === id && isPivotProperty(track.property)) delete pivots[track.property];
    }
    Object.assign(pivots, trackPivots(clip.tracks,id));
    const next = keyTransform(result, 'artwork', id, time,
      authored(localValues(desired, node.transform, local, rotation, turn * handedness(transport)),rest,pivots),
      authored(localValues(local, node.transform, local, rotation, 0, true),rest,pivots));
    result = point ? centerNewTracks(clip,next,id,point) : next;
  }
  return result;
}

export function stageBoneKeys(scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, clip: AnimationClip, time: number, id: string, edit: BoneEdit, turn = 0): AnimationClip {
  const frame = evaluateAnimationPreview(scene, rig, bindings, weighted, clip, time);
  const posed = editRigBone(frame.rig, id, 'pose', edit);
  if (posed === frame.rig && !turn) return clip;
  const bone = rig.bones.find(bone => bone.id === id)!;
  const parent = turn && bone.parentId !== null ? evaluateRig(frame.rig, 'pose').find(item => item.id === bone.parentId) : undefined;
  const localTurn = turn * (parent ? handedness(parent.world) : 1);
  const rotation = rotationAt(clip, 'bone', id, time, decomposeTransform(bone.restLocal).values.rotation);
  // Endpoint posing authors QR scale/rotation while retaining the fixed rest residual.
  // The residual's first column is identity, so the tip remains exactly reachable.
  return keyTransform(clip, 'bone', id, time, localValues(posed.pose[id]!, bone.restLocal, frame.rig.pose[id]!, rotation, localTurn, edit.kind === 'endpoint'),
    localValues(frame.rig.pose[id]!, bone.restLocal, frame.rig.pose[id]!, rotation, 0, true));
}

/** Sample scalars directly: matrices lose authored turns and the choice of reflected axis.
 * `centers` (from localPivot) anchor rotation and scale tracks created by this capture. */
/** Record a whole-skeleton pose with only the keys it needs. Animated channels are always keyed, so they hold the pose;
 * other channels join only when the pose moves them off rest, keeping rest at the neighbouring poses. */
export function keyPose(rig: RigState, clip: AnimationClip, time: number, pose: Readonly<Record<string, BoneValues>>): AnimationClip {
  const tracks = [...clip.tracks];
  const times = clip.tracks.flatMap(track => track.target === 'bone' ? track.keys.map(key => key.time) : []);
  const before = times.filter(other => other < time && !sameKeyTime(other, time)), after = times.filter(other => other > time && !sameKeyTime(other, time));
  const previous = before.length ? Math.max(...before) : time > 0 && !sameKeyTime(time, 0) ? 0 : null;
  const next = after.length ? Math.min(...after) : null;
  let keyed = false;
  const add = (id: string, property: keyof BoneValues, value: number, rest: number): void => {
    keyed = true;
    tracks.push({ target: 'bone', id, property, keys: [
      ...(previous === null ? [] : [{ time: previous, value: rest, easing: 'linear' as const }]),
      { time, value, easing: 'linear' },
      ...(next === null ? [] : [{ time: next, value: rest, easing: 'linear' as const }]),
    ] });
  };
  for (const bone of rig.bones) {
    const rest: BoneValues = decomposeTransform(bone.restLocal).values, values = pose[bone.id]!, blend = bone.ik?.mix ?? 1;
    // Poses made outside a clip carry no blend of their own; they were shown with the limb's setting.
    const recorded: (readonly [keyof BoneValues, number, number])[] = channels.map(property => [property, values[property], rest[property]]);
    if (bone.ik) recorded.push(['ikMix', values.ikMix ?? blend, blend]);
    for (const [property, value, still] of recorded) {
      const index = tracks.findIndex(track => track.target === 'bone' && track.id === bone.id && track.property === property);
      const old = tracks[index];
      if (old) {
        const easing = old.keys.find(key => sameKeyTime(key.time, time))?.easing ?? 'linear';
        tracks[index] = { ...old, keys: insertSample(old.keys, { time, value, easing }) };
        keyed = true;
      } else if (Math.abs(value - still) > 1e-9 * Math.max(1, Math.abs(still))) add(bone.id, property, value, still);
    }
  }
  // A rest pose still needs a key, or later poses would blend straight through this moment.
  const root = rig.bones[0];
  if (!keyed && root) { const rest = decomposeTransform(root.restLocal).values.rotation; add(root.id, 'rotation', rest, rest); }
  return { ...clip, tracks };
}

export function captureTransformKeys(scene: SvgScene, rig: RigState, clip: AnimationClip, time: number, targets: readonly { target: 'artwork' | 'bone'; id: string }[], centers?: ReadonlyMap<string, Point>): AnimationClip {
  const defaults = animationDefaults(scene, rig);
  const sample = compileAnimation({ artboardId: scene.root.id, defaults, clips: [clip] })[0]!.sample(time);
  let result = clip;
  for (const { target, id } of targets) {
    const values = target === 'bone' ? sample.bones[id]!
      : authored(sample.artwork[id]!,defaults.artwork[id]!,trackPivots(clip.tracks,id));
    result = keyTransform(result, target, id, time, values);
    const center = target === 'artwork' ? centers?.get(id) : undefined;
    if (center) result = centerNewTracks(clip,result,id,center);
  }
  return result;
}
