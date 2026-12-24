import { inverse } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import { solidColor } from '../scene/color.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';
import { easingFor, isColorProperty, insertSample, isShapeProperty, sameKeyTime, stepSignChanges } from './clips.ts';
import type { AnimationClip, AnimationDefaults, ArtworkValues, BoneValues, ChannelProperty, Keyframe, Track, TransformValues } from './clips.ts';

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
  id: string, property: ChannelProperty, key: Keyframe): AnimationClip {
  if (key.easing) key = { ...key, easing: easingFor(property, key.easing) };
  const artworkOnly = isColorProperty(property) || isShapeProperty(property) || property === 'order' || property === 'opacity';
  const tracks = [...clip.tracks];
  const index = tracks.findIndex(track => track.target === target && track.id === id && track.property === property);
  const old = tracks[index];
  if (old) tracks[index] = { ...old, keys: stepSignChanges(property, insertSample(old.keys, key, property)) } as Track;
  else {
    if (target === 'bone' && artworkOnly) throw new Error(property === 'opacity' ? 'Bones do not have animation opacity' : 'Only artwork has colors, shape keys and draw order');
    if (target === 'artwork' && property === 'ikMix') throw new Error('Artwork has no IK to blend');
    const keys = [key];
    if (!sameKeyTime(key.time,0)) {
      const defaults = animationDefaults(scene,rig);
      const rest = ((target === 'bone' ? defaults.bones : defaults.artwork)[id] as Partial<Record<ChannelProperty, number>>)[property]
        ?? (property === 'order' ? 0 : undefined);
      if (rest === undefined) throw new Error(property === 'ikMix' ? 'This bone has no IK to blend' : isShapeProperty(property) ? 'This layer does not have that shape key' : `This layer has no solid ${property} color to animate`);
      if (rest !== key.value) keys.unshift({time:0,value:rest});
    }
    tracks.push(artworkOnly ? {target:'artwork', id, property, keys:stepSignChanges(property,keys)} : property === 'ikMix' ? {target:'bone', id, property, keys}
      : {target,id,property,keys:stepSignChanges(property,keys)});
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
  const bones: Record<string, BoneValues> = Object.create(null);
  for (const bone of rig.bones) {
    const { values } = decomposeTransform(bone.restLocal);
    bones[bone.id] = bone.ik ? Object.freeze({ ...values, ikMix: bone.ik.mix ?? 1 }) : values;
  }
  const artwork: Record<string, ArtworkValues> = Object.create(null);
  const visit = (node: SceneNode): void => {
    const fill = node.kind === 'path' ? solidColor(node.paint.fill) : null, stroke = node.kind === 'path' ? solidColor(node.paint.stroke) : null;
    artwork[node.id] = Object.freeze({ ...decomposeTransform(node.transform).values, opacity: node.opacity,
      ...(fill ? { fill: fill.rgb } : {}), ...(stroke ? { stroke: stroke.rgb } : {}),
      ...(node.kind === 'path' ? Object.fromEntries((node.shapes ?? []).map(shape => [`shape:${shape.id}`, 0])) : {}) });
    if (node.kind === 'group') for (const child of node.children) visit(child);
  };
  visit(scene.root);
  return Object.freeze({ bones: Object.freeze(bones), artwork: Object.freeze(artwork) });
}
