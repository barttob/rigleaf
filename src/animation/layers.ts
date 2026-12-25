import type { Point } from '../math/affine.ts';
import { sampleTrack, type AnimationClip, type ArtworkValues, type BoneValues, type ClipValues, type TransformValues } from './clips.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Values = Mutable<ArtworkValues> & Mutable<BoneValues>;
/** Copies only the targets a layer touches; everything else is shared with the values below it. */
class LayeredValues {
  private readonly below: ClipValues;
  private readonly bones: Record<string, BoneValues>;
  private readonly artwork: Record<string, ArtworkValues>;
  private readonly copied = new Set<object>();
  constructor(below: ClipValues) {
    this.below = below;
    this.bones = Object.assign(Object.create(null), below.bones);
    this.artwork = Object.assign(Object.create(null), below.artwork);
  }
  target(kind: 'bone' | 'artwork', id: string): Values {
    const all = (kind === 'bone' ? this.bones : this.artwork) as Record<string, Values>;
    let values = all[id]!;
    if (!this.copied.has(values)) { all[id] = values = { ...values }; this.copied.add(values); }
    return values;
  }
  result(): ClipValues { return Object.freeze({ time: this.below.time, bones: this.bones, artwork: this.artwork }); }
}

/** Where a local point lands under translation × rotation × scale. */
function place({ x, y, rotation, scaleX, scaleY }: TransformValues, point: Point): Point {
  const c = Math.cos(rotation), s = Math.sin(rotation), px = scaleX * point.x, py = scaleY * point.y;
  return { x: x + c * px - s * py, y: y + s * px + c * py };
}

/** `clip` at `seconds` over the values below it. Only its own channels replace anything. A pivoted channel turns or
 * scales around where the values below already put its pivot, so the layer follows their motion. */
export function layerClip(below: ClipValues, clip: AnimationClip, seconds: number): ClipValues {
  if (!clip.tracks.length) return below;
  const layered = new LayeredValues(below);
  // Positions first, then the pivoted channels in the order a clip combines them: scale, then rotation.
  const last = (property: string): number => property === 'rotation' ? 2 : property === 'scaleX' || property === 'scaleY' ? 1 : 0;
  for (const track of [...clip.tracks].sort((a, b) => last(a.property) - last(b.property))) {
    const values = layered.target(track.target, track.id), pivot = 'pivot' in track ? track.pivot : undefined;
    const held = pivot && place(values, pivot);
    values[track.property] = sampleTrack(track.keys, seconds, false, track.property);
    if (held) {
      const moved = place(values, pivot);
      values.x += held.x - moved.x; values.y += held.y - moved.y;
    }
  }
  return layered.result();
}

/** What a layer showed at one moment, for blending on from there. */
export interface LayerPose { readonly values: ClipValues; readonly clips: readonly AnimationClip[] }
export function layerPose(below: ClipValues, { values, clips }: LayerPose): ClipValues {
  const layered = new LayeredValues(below);
  for (const { tracks } of clips) for (const track of tracks) {
    const from = values[track.target === 'bone' ? 'bones' : 'artwork'][track.id] as Values, to = layered.target(track.target, track.id);
    to[track.property] = from[track.property]!;
    if ('pivot' in track && track.pivot) { to.x = from.x; to.y = from.y; }
  }
  return layered.result();
}
