import type { Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import { decomposeTransform } from './authoring.ts';
import { isTransformProperty } from './clips.ts';
import type { AnimationClip, ChannelProperty, Track } from './clips.ts';

/** A target whose rest transform was edited. `scale` resizes authored translation along with the target. `mirror`
 * reverses authored turns and gives the sign of authored X and Y movement after a flip. */
export interface RestChange {
  readonly before: Affine; readonly after: Affine; readonly scale?: number;
  readonly mirror?: { readonly x: 1 | -1; readonly y: 1 | -1 };
}

/** Keys are absolute, so a rest edit alone would throw animated channels back to the old rest. Shift them with it:
 * the motion relative to rest stays what the user authored. Clips without affected tracks are returned as they are. */
export function shiftWithRest(clips: readonly AnimationClip[], target: Track['target'], changes: ReadonlyMap<string, RestChange>): readonly AnimationClip[] {
  if (!changes.size || !clips.some(clip => clip.tracks.some(track => track.target === target && changes.has(track.id)))) return clips;
  const shifts = new Map<string, (property: ChannelProperty, value: number) => number>();
  for (const [id, { before, after, scale = 1, mirror }] of changes) {
    const from = decomposeTransform(before).values, to = decomposeTransform(after).values;
    // The same orientation by the short way; every key moves by one amount, so authored turns survive.
    const turn = Math.atan2(Math.sin(to.rotation - from.rotation), Math.cos(to.rotation - from.rotation));
    shifts.set(id, (property, value) => !isTransformProperty(property) ? value
      : property === 'rotation' ? (mirror ? to.rotation - (value - from.rotation) : value + turn)
        : property === 'x' || property === 'y' ? (to[property] === from[property] && scale === 1 && !mirror ? value
          : to[property] + (value - from[property]) * scale * (mirror?.[property] ?? 1))
          : to[property] === from[property] ? value : value * to[property] / from[property]);
  }
  return Object.freeze(clips.map(clip => {
    let changed = false;
    const tracks = clip.tracks.map(track => {
      const shift = track.target === target ? shifts.get(track.id) : undefined;
      if (!shift) return track;
      const keys = track.keys.map(key => { const value = shift(track.property, key.value); return value === key.value ? key : Object.freeze({ ...key, value }); });
      if (keys.every((key, index) => key === track.keys[index])) return track;
      changed = true;
      return Object.freeze({ ...track, keys: Object.freeze(keys) }) as Track;
    });
    return changed ? Object.freeze({ ...clip, tracks: Object.freeze(tracks) }) : clip;
  }));
}

/** Bones present in both rigs whose rest changed. */
export function boneRestChanges(before: RigState, after: RigState): Map<string, RestChange> {
  const result = new Map<string, RestChange>();
  if (before.bones === after.bones) return result;
  const old = new Map(before.bones.map(bone => [bone.id, bone.restLocal]));
  for (const bone of after.bones) {
    const previous = old.get(bone.id);
    if (previous && previous.some((value, index) => value !== bone.restLocal[index])) result.set(bone.id, { before: previous, after: bone.restLocal });
  }
  return result;
}
