import { inverse } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';
import { easingFor, insertSample, sameKeyTime, stepSignChanges } from './clips.ts';
import type { AnimationClip, AnimationDefaults, ArtworkValues, Keyframe, TransformValues } from './clips.ts';

export interface KeyReference {
  readonly track: number;
  readonly time: number;
}

/** Anchor the earliest key exactly at the requested time, not old + (new - old). */
export function movedTime(time: number, first: number, destination: number, duration: number): number {
  const moved = destination + (time - first);
  return sameKeyTime(moved,duration) ? duration : moved;
}

export function sortMovedKeys(keys: Keyframe[]): Keyframe[] {
  keys.sort((a,b) => a.time - b.time);
  for (let i = 1; i < keys.length; i++) {
    if (sameKeyTime(keys[i-1]!.time,keys[i]!.time)) throw new Error('Key times overlap. Choose a free frame.');
  }
  return keys;
}

/** Shared by direct insertion and a numeric override inside an atomic transform. */
export function keyChannel(scene: SvgScene, rig: RigState, clip: AnimationClip, target: 'artwork' | 'bone',
  id: string, property: keyof ArtworkValues, key: Keyframe): AnimationClip {
  if (key.easing) key = { ...key, easing: easingFor(property, key.easing) };
  const tracks = [...clip.tracks];
  const index = tracks.findIndex(track => track.target === target && track.id === id && track.property === property);
  const old = tracks[index];
  if (old) tracks[index] = { ...old, keys: stepSignChanges(property, insertSample(old.keys, key)) };
  else {
    if (target === 'bone' && property === 'opacity') throw new Error('Bones do not have animation opacity');
    const keys = [key];
    if (!sameKeyTime(key.time,0)) {
      const defaults = animationDefaults(scene,rig);
      const rest = (target === 'bone' ? defaults.bones : defaults.artwork)[id] as ArtworkValues;
      if (rest[property] !== key.value) keys.unshift({time:0,value:rest[property]});
    }
    tracks.push(property === 'opacity' ? {target:'artwork', id, property, keys} : {target,id,property,keys:stepSignChanges(property,keys)});
  }
  return { ...clip, tracks };
}

/** QR decomposition: local = translation * rotation * scale * residual shear. */
export function decomposeTransform(matrix: Affine): { values: TransformValues; residual: Affine } {
  inverse(matrix);
  const [a, b, c, d, x, y] = matrix;
  const scaleX = Math.hypot(a, b);
  const rotation = Math.atan2(b, a);
  const scaleY = (a * d - b * c) / scaleX;
  const shear = ((a / scaleX) * c + (b / scaleX) * d) / scaleX;
  if (![scaleX, scaleY, shear].every(Number.isFinite) || scaleX === 0 || scaleY === 0) {
    throw new Error('Animation transform decomposition exceeds numeric range');
  }
  return Object.freeze({
    values: Object.freeze({ x, y, rotation, scaleX, scaleY }),
    residual: Object.freeze([1, 0, shear, 1, 0, 0] as const),
  });
}

/** Authoring baselines always come from rest data, never the transient Pose. */
export function animationDefaults(scene: SvgScene, rig: RigState): AnimationDefaults {
  const bones: Record<string, TransformValues> = Object.create(null);
  for (const bone of rig.bones) bones[bone.id] = decomposeTransform(bone.restLocal).values;
  const artwork: Record<string, ArtworkValues> = Object.create(null);
  const visit = (node: SceneNode): void => {
    artwork[node.id] = Object.freeze({ ...decomposeTransform(node.transform).values, opacity: node.opacity });
    if (node.kind === 'group') for (const child of node.children) visit(child);
  };
  visit(scene.root);
  return Object.freeze({ bones: Object.freeze(bones), artwork: Object.freeze(artwork) });
}
