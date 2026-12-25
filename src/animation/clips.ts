import { transform } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { mixColor } from '../scene/color.ts';

/** Absolute parent-local TRS values. Rotation is unwrapped radians, never shortest-path. */
export interface TransformValues {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
}
export interface ArtworkValues extends TransformValues {
  readonly opacity: number;
  /** 0xRRGGBB; only on shapes whose authored fill/stroke is a solid color. */
  readonly fill?: number;
  readonly stroke?: number;
  /** Layers moved forward (positive) or back among siblings; absent means the authored order. */
  readonly order?: number;
  /** 0–1 for every shape key of the path, by shape ID. */
  readonly [shape: ShapeProperty]: number;
}
export type ShapeProperty = `shape:${string}`;
export function isShapeProperty(property: string): property is ShapeProperty { return property.startsWith('shape:'); }
export interface BoneValues extends TransformValues {
  /** Only on the lower bone of an IK limb: 0 shows the bones' rotations, 1 is fully IK. */
  readonly ikMix?: number;
}
export type ChannelProperty = keyof ArtworkValues | keyof BoneValues;
export function isTransformProperty(property: string): property is keyof TransformValues {
  return properties.includes(property);
}
export function isColorProperty(property: string): property is 'fill' | 'stroke' {
  return property === 'fill' || property === 'stroke';
}
/** Channels confined to 0–1. */
export function isUnitProperty(property: string): property is 'opacity' | 'ikMix' | ShapeProperty {
  return property === 'opacity' || property === 'ikMix' || isShapeProperty(property);
}
/** Channels with a limited range, as they start a sentence. */
export function settledName(property: string): string {
  return property === 'ikMix' ? 'IK blend' : property === 'opacity' ? 'Opacity' : isShapeProperty(property) ? 'Shape key' : 'Color';
}
/** Opacity, IK blend, shape keys and colors cannot leave their range, so their curves settle at the key instead of overshooting. */
export function isSettledProperty(property: string): property is 'opacity' | 'ikMix' | 'fill' | 'stroke' | ShapeProperty {
  return isUnitProperty(property) || isColorProperty(property);
}
export const MAX_DRAW_ORDER = 10_000;
/** Why a finite value cannot be keyed on this channel, or null. */
export function valueProblem(property: string, value: number): string | null {
  if (isUnitProperty(property)) return value < 0 || value > 1 ? `${property === 'opacity' ? 'Animation opacity' : settledName(property)} must be within 0–1` : null;
  if (isColorProperty(property)) return Number.isInteger(value) && value >= 0 && value <= 0xffffff ? null : 'Colors must be whole numbers from 0 to 16777215 (0xRRGGBB)';
  if (property === 'order') return Number.isInteger(value) && Math.abs(value) <= MAX_DRAW_ORDER ? null : `Draw order must be a whole number of layers within ±${MAX_DRAW_ORDER}`;
  return null;
}
/** Baselines are explicit, not the editor's transient Pose state. */
export interface AnimationDefaults {
  readonly bones: Readonly<Record<string, BoneValues>>;
  readonly artwork: Readonly<Record<string, ArtworkValues>>;
}
export type Easing = 'linear' | 'stepped' | {
  readonly kind: 'cubic';
  readonly x1: number; readonly y1: number;
  readonly x2: number; readonly y2: number;
};
export interface Keyframe {
  readonly time: number;
  readonly value: number;
  /** Outgoing segment easing; omitted means linear. */
  readonly easing?: Easing;
}
export type PivotProperty = 'rotation' | 'scaleX' | 'scaleY';
export type Pivots = { [K in PivotProperty]?: Point };
export function isPivotProperty(property: string): property is PivotProperty {
  return property === 'rotation' || property === 'scaleX' || property === 'scaleY';
}
export function trackPivots(tracks: readonly Track[], id: string): Pivots {
  const pivots: Pivots = {};
  for (const track of tracks) {
    if (track.target === 'artwork' && track.id === id && track.pivot && isPivotProperty(track.property)) pivots[track.property] = track.pivot;
  }
  return pivots;
}
/** Translation that holds each track's material point still instead of the local origin:
 * scale about its axis pivots first, then turn about the rotation pivot. Zero at rest.
 * Apply after sampling all channels; stage authoring subtracts it. */
export function pivotOffset(pivots: Pivots, rest: TransformValues, values: TransformValues): Point {
  const c = Math.cos(values.rotation), s = Math.sin(values.rotation);
  const sx = pivots.scaleX ? pivots.scaleX.x * (rest.scaleX - values.scaleX) : 0;
  const sy = pivots.scaleY ? pivots.scaleY.y * (rest.scaleY - values.scaleY) : 0;
  let x = c*sx - s*sy, y = s*sx + c*sy;
  if (pivots.rotation) {
    const px = pivots.rotation.x * values.scaleX + sx, py = pivots.rotation.y * values.scaleY + sy;
    const dc = Math.cos(rest.rotation) - c, ds = Math.sin(rest.rotation) - s;
    x += dc*px - ds*py;
    y += ds*px + dc*py;
  }
  return { x, y };
}

export type Track = {
  readonly target: 'bone'; readonly id: string;
  readonly property: keyof BoneValues; readonly keys: readonly Keyframe[];
} | {
  readonly target: 'artwork'; readonly id: string;
  readonly property: keyof ArtworkValues; readonly keys: readonly Keyframe[];
  /** Artwork rotation and scale only. Local pivot after the fixed rest shear, before scale. */
  readonly pivot?: Point;
};
export interface AnimationClip {
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  readonly tracks: readonly Track[];
  readonly events?: readonly ClipEvent[];
}
export interface ClipEvent { readonly time: number; readonly name: string }
export const MAX_CLIP_EVENT_NAME = 160;
/** An artboard owns its own clip namespace and target baselines. */
export interface ArtboardAnimation {
  readonly artboardId: string;
  readonly defaults: AnimationDefaults;
  readonly clips: readonly AnimationClip[];
}
export interface EvaluatedClip {
  readonly time: number;
  /** Absolute local matrices, directly usable as rig pose matrices. */
  readonly bonePose: Readonly<Record<string, Affine>>;
  readonly artwork: Readonly<Record<string, { readonly transform: Affine; readonly opacity: number }>>;
}
/** Sampled absolute local values for every target, before matrices are built. */
export interface ClipValues {
  readonly time: number;
  readonly bones: Readonly<Record<string, BoneValues>>;
  readonly artwork: Readonly<Record<string, ArtworkValues>>;
}
export interface ClipEvaluator {
  readonly id: string;
  readonly name: string;
  readonly duration: number;
  sample(seconds: number, loop?: boolean, beforeKey?: boolean): ClipValues;
  evaluate(seconds: number, loop?: boolean): EvaluatedClip;
}
const properties: readonly string[] = ['x', 'y', 'rotation', 'scaleX', 'scaleY'];
function finite(value: number): void {
  if (!Number.isFinite(value)) throw new Error('Animation values and times must be finite');
}
function validValue(property: string, value: number): void {
  finite(value);
  const problem = valueProblem(property, value);
  if (problem) throw new Error(problem);
}
function copyValues<T extends TransformValues>(values: T): T {
  for (const property of properties) finite(values[property as keyof TransformValues]);
  return Object.freeze({ ...values });
}
/** Curve heights below 0 dip before moving and above 1 overshoot; elapsed time always stays within 0–1. */
export const MIN_EASING_Y = -1;
export const MAX_EASING_Y = 2;
/** The closest easing a channel supports: layers change places at a key, never in between. */
export function easingFor(property: ChannelProperty, easing: Easing): Easing {
  if (property === 'order') return 'stepped';
  if (!isSettledProperty(property) || typeof easing === 'string') return easing;
  const unit = (value: number): number => Math.max(0, Math.min(1, value));
  return { ...easing, y1: unit(easing.y1), y2: unit(easing.y2) };
}
function copyEasing(easing: Easing | undefined, property: string): Easing {
  if (property === 'order' && easing !== 'stepped') throw new Error('Draw order keys must use stepped easing');
  if (easing === undefined || easing === 'linear') return 'linear';
  if (easing === 'stepped') return easing;
  if (easing.kind !== 'cubic') throw new Error('Unknown animation easing');
  for (const value of [easing.x1, easing.y1, easing.x2, easing.y2]) finite(value);
  if ([easing.x1, easing.x2].some(value => value < 0 || value > 1)) throw new Error('Cubic easing control X must be within 0–1');
  if ([easing.y1, easing.y2].some(value => value < MIN_EASING_Y || value > MAX_EASING_Y)) {
    throw new Error(`Cubic easing control Y must be within ${MIN_EASING_Y}–${MAX_EASING_Y}`);
  }
  // Unit ordinates keep interpolation within the key range.
  if (isSettledProperty(property) && [easing.y1, easing.y2].some(value => value < 0 || value > 1)) {
    throw new Error(`${settledName(property)} easing cannot overshoot; control Y must be within 0–1`);
  }
  return Object.freeze({ ...easing });
}
function bezier(t: number, a: number, b: number): number {
  const s = 1 - t;
  return 3 * s * s * t * a + 3 * s * t * t * b + t * t * t;
}
function ease(progress: number, easing: Easing | undefined): number {
  if (easing === 'stepped') return 0;
  if (easing === undefined || easing === 'linear') return progress;
  return bezier(parameter(progress, easing), easing.y1, easing.y2);
}

function parameter(progress: number, easing: Exclude<Easing, string>): number {
  // Invert x, not y: parameter t is not elapsed progress. Bisection also
  // handles zero endpoint derivatives and x1 > x2 without Newton instability.
  let low = 0, high = 1;
  for (let i = 0; i < 48; i++) {
    const middle = (low + high) / 2;
    const x = bezier(middle, easing.x1, easing.x2);
    if (x === progress) return middle;
    if (x < progress) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/** Parameters strictly inside a segment where its eased value turns back. */
function turningPoints({ y1, y2 }: Exclude<Easing, string>): number[] {
  const a = 3 * (y1 - y2) + 1, b = 2 * (y2 - 2 * y1), c = y1;
  if (Math.abs(a) < 1e-12) return b === 0 ? [] : [-c / b].filter(t => t > 0 && t < 1);
  const root = b * b - 4 * a * c;
  if (root <= 0) return [];
  return [(-b - Math.sqrt(root)) / (2 * a), (-b + Math.sqrt(root)) / (2 * a)].filter(t => t > 0 && t < 1);
}

/** Control ordinates of the piece between parameters `u` and `v`, normalized to that piece. */
function pieceAxis(a: number, b: number, u: number, v: number): [number, number] {
  const blossom = (r: number, s: number, w: number): number => (r * (1 - s) * (1 - w) + s * (1 - r) * (1 - w) + w * (1 - r) * (1 - s)) * a
    + (r * s * (1 - w) + r * w * (1 - s) + s * w * (1 - r)) * b + r * s * w;
  const start = blossom(u, u, u), span = blossom(v, v, v) - start;
  return [(blossom(u, u, v) - start) / span, (blossom(u, v, v) - start) / span];
}

function splitAxis(a: number, b: number, t: number): number[] {
  const s = 1 - t, middle = s * a + t * b;
  const left = t * a, right = s * (1 - b);
  const end = bezier(t, a, b), remaining = bezier(s, 1 - b, 1 - a);
  return [left / end, (s * left + t * middle) / end,
    1 - (s * (1 - middle) + t * right) / remaining, 1 - right / remaining];
}

/** Authoring only: retiming and frame conversion can differ by roundoff.
 * Playback and decoding still honor exact times in existing files. */
export function sameKeyTime(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9;
}

/** A mirrored scale has no continuous path through zero, so it switches at its key. Draw order always does. */
export function stepSignChanges(property: ChannelProperty, keys: readonly Keyframe[]): Keyframe[] {
  if (property === 'order') return keys.map(key => key.easing === 'stepped' ? key : { ...key, easing: 'stepped' });
  if (property !== 'scaleX' && property !== 'scaleY') return [...keys];
  return keys.map((key, i) => {
    const next = keys[i + 1];
    return next && key.easing !== 'stepped' && Math.sign(key.value) === -Math.sign(next.value) ? { ...key, easing: 'stepped' } : key;
  });
}

/** Preserve the segment when recording an unchanged playback sample. */
export function insertSample(keys: readonly Keyframe[], key: Keyframe, property?: ChannelProperty): Keyframe[] {
  const color = property !== undefined && isColorProperty(property);
  const result = [...keys];
  let index = result.findIndex(item => item.time >= key.time || sameKeyTime(item.time, key.time));
  if (index < 0) index = result.length;
  const before = result[index - 1], after = result[index];
  if (after && sameKeyTime(after.time, key.time)) {
    // Replace the whole coincident cluster when editing older affected projects.
    let end = index + 1;
    while (end < result.length && sameKeyTime(result[end]!.time, key.time)) end++;
    result.splice(index, end - index, { ...key, time: after.time });
    return result;
  }
  if (before && after && before.easing && before.easing !== 'linear'
      && key.value === sample(keys, key.time, false, color)) {
    const curve = before.easing;
    if (curve === 'stepped') key = { ...key, easing: curve };
    else {
      const t = parameter((key.time - before.time) / (after.time - before.time), curve);
      const x = splitAxis(curve.x1, curve.x2, t), y = splitAxis(curve.y1, curve.y2, t);
      // A curve that stays within its keys must keep doing so in every piece.
      const free = [curve.y1, curve.y2].some(value => value < 0 || value > 1), low = free ? MIN_EASING_Y : 0, high = free ? MAX_EASING_Y : 1;
      const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
      const part = (px1: number, py1: number, px2: number, py2: number): Easing => [px1, py1, px2, py2].every(Number.isFinite)
        ? { kind: 'cubic', x1: clamp(px1, 0, 1), y1: clamp(py1, low, high), x2: clamp(px2, 0, 1), y2: clamp(py2, low, high) } : 'linear';
      const fits = x.every(value => value >= -1e-12 && value <= 1 + 1e-12) && y.every(value => value >= low - 1e-12 && value <= high + 1e-12);
      // Crossed handles can put normalized controls outside the codec's bounds, and so can a piece that ends near
      // its starting value. Halving, and cutting an overshoot where it turns, gives ordered pieces without clipping.
      const time = (u: number): number => before.time + (after.time - before.time) * bezier(u, curve.x1, curve.x2);
      const cuts = [{ u: t, time: key.time, value: key.value }];
      if (!fits) for (const u of [...(free ? turningPoints(curve) : []), 0.5]) {
        const at = time(u);
        if (![before.time, after.time, ...cuts.map(cut => cut.time)].some(other => sameKeyTime(other, at))) cuts.push({ u, time: at, value: sample(keys, at, false, color) });
      }
      if (cuts.length > 1) {
        cuts.sort((a, b) => a.u - b.u);
        const ends = [0, ...cuts.map(cut => cut.u), 1];
        const pieces = ends.slice(1).map((v, i): Easing => {
          const [px1, px2] = pieceAxis(curve.x1, curve.x2, ends[i]!, v), [py1, py2] = pieceAxis(curve.y1, curve.y2, ends[i]!, v);
          return part(px1, py1, px2, py2);
        });
        result.splice(index - 1, 1, { ...before, easing: pieces[0]! },
          ...cuts.map((cut, i) => cut.time === key.time ? { ...key, easing: pieces[i + 1]! } : { time: cut.time, value: cut.value, easing: pieces[i + 1]! }));
        return result;
      }
      result[index - 1] = { ...before, easing: part(x[0]!, y[0]!, x[1]!, y[1]!) };
      key = { ...key, easing: part(x[2]!, y[2]!, x[3]!, y[3]!) };
    }
  }
  result.splice(index, 0, key);
  return result;
}
function sample(keys: readonly Keyframe[], time: number, beforeKey = false, color = false): number {
  const first = keys[0]!, last = keys[keys.length - 1]!;
  if (time <= first.time) return first.value;
  if (time > last.time || (time === last.time && !beforeKey)) return last.value;
  let low = 0, high = keys.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >>> 1;
    const keyTime = keys[middle]!.time;
    if (keyTime < time || (keyTime === time && !beforeKey)) low = middle;
    else high = middle;
  }
  const a = keys[low]!, b = keys[high]!;
  if (time === b.time) return a.easing === 'stepped' ? a.value : b.value;
  const progress = ease((time - a.time) / (b.time - a.time), a.easing);
  return color ? mixColor(a.value, b.value, progress) : (1 - progress) * a.value + progress * b.value;
}

/** The exact per-track interpolation playback uses, for editors that draw value curves. Keys must be sorted.
 * Color tracks need their `property`, because packed colors mix per channel. */
export function sampleTrack(keys: readonly Keyframe[], time: number, beforeKey = false, property?: ChannelProperty): number {
  if (!keys.length) throw new Error('A track needs at least one key');
  return sample(keys, time, beforeKey, property !== undefined && isColorProperty(property));
}

/** Validate/copy once; seeking never mutates authored keys, defaults or prior results. */
export function compileAnimation(animation: ArtboardAnimation): readonly ClipEvaluator[] {
  if (!animation.artboardId.trim()) throw new Error('Animation needs an artboard ID');
  const bones = new Map(Object.entries(animation.defaults.bones).map(([id, value]) => {
    if (value.ikMix !== undefined) validValue('ikMix', value.ikMix);
    return [id, copyValues(value)] as const;
  }));
  const artwork = new Map(Object.entries(animation.defaults.artwork).map(([id, value]) => {
    for (const property of ['opacity', 'fill', 'stroke', 'order'] as const) if (value[property] !== undefined) validValue(property, value[property]);
    return [id, copyValues(value)] as const;
  }));
  const ids = new Set<string>();
  const names = new Set<string>();
  return Object.freeze(animation.clips.map(clip => {
    if (!clip.id.trim() || ids.has(clip.id)) throw new Error('Clip IDs must be nonempty and unique per artboard');
    if (!clip.name.trim()) throw new Error('A clip needs a name');
    if (names.has(clip.name)) throw new Error(`Another clip is already named “${clip.name}”. Choose a different name.`);
    ids.add(clip.id); names.add(clip.name);
    finite(clip.duration);
    if (clip.duration <= 0) throw new Error('Clip duration must be positive');
    const duration = clip.duration;
    let previousEvent = -1;
    for (const event of clip.events ?? []) {
      finite(event.time);
      if (event.time < 0 || event.time > duration || event.time < previousEvent) {
        throw new Error('Clip events must be in time order within the clip duration');
      }
      if (!event.name.trim() || event.name.length > MAX_CLIP_EVENT_NAME) {
        throw new Error(`Event names must contain 1–${MAX_CLIP_EVENT_NAME} characters`);
      }
      previousEvent = event.time;
    }
    const used = new Set<string>();
    const pivoted = new Set<string>();
    const tracks = clip.tracks.map(track => {
      const targets = track.target === 'bone' ? bones : artwork;
      if (!targets.has(track.id)) throw new Error(`Unknown ${track.target} animation target: ${track.id}`);
      if (track.target === 'bone' && track.property === 'ikMix') {
        if (bones.get(track.id)!.ikMix === undefined) throw new Error(`Bone ${track.id} has no IK to blend`);
      } else if (track.target === 'artwork' && isColorProperty(track.property)) {
        if (artwork.get(track.id)![track.property] === undefined) throw new Error(`Artwork ${track.id} has no solid ${track.property} color to animate`);
      } else if (track.target === 'artwork' && isShapeProperty(track.property)) {
        if (artwork.get(track.id)![track.property] === undefined) throw new Error(`Artwork ${track.id} has no shape key ${track.property.slice(6)}`);
      } else if (!isTransformProperty(track.property) && !(track.target === 'artwork' && (track.property === 'opacity' || track.property === 'order'))) {
        throw new Error('Unsupported animation property');
      }
      if ('pivot' in track) {
        if (track.target !== 'artwork' || !isPivotProperty(track.property)) throw new Error('Only artwork rotation and scale can have a pivot');
        finite(track.pivot.x); finite(track.pivot.y);
        pivoted.add(track.id);
      }
      const identity = JSON.stringify([track.target, track.id, track.property]);
      if (used.has(identity)) throw new Error('Duplicate animation property track');
      used.add(identity);
      if (!track.keys.length) throw new Error('Animation tracks need at least one key');
      const scale = track.property === 'scaleX' || track.property === 'scaleY';
      const keys = track.keys.map((key, index) => {
        finite(key.time); validValue(track.property, key.value);
        const previous = track.keys[index - 1];
        if (key.time < 0 || key.time > duration) throw new Error(`A key at ${key.time} s is outside the clip's ${duration} s duration`);
        if (previous && key.time <= previous.time) throw new Error('Key times must increase strictly within the clip duration');
        if (scale && key.value === 0) {
          throw new Error(`${track.target} ${track.id} ${track.property} at ${key.time}s must have a nonzero scale`);
        }
        if (scale && previous && previous.easing !== 'stepped' && Math.sign(previous.value) !== Math.sign(key.value)) {
          throw new Error(`${track.target} ${track.id} ${track.property} crosses zero between ${previous.time}s and ${key.time}s. Use stepped easing for a scale sign change.`);
        }
        if (scale && previous && typeof previous.easing === 'object') for (const t of turningPoints(previous.easing)) {
          const progress = bezier(t, previous.easing.y1, previous.easing.y2);
          if (Math.sign((1 - progress) * previous.value + progress * key.value) !== Math.sign(key.value)) {
            throw new Error(`${track.target} ${track.id} ${track.property} crosses zero between ${previous.time}s and ${key.time}s because its easing overshoots. Reduce the overshoot.`);
          }
        }
        return Object.freeze({ time: key.time, value: key.value, easing: copyEasing(key.easing, track.property) });
      });
      return { ...track, keys };
    });
    const pivots = [...pivoted].map(id => ({ id, points: trackPivots(tracks, id), rest: artwork.get(id)! }));
    const sampleAt = (seconds: number, loop = false, beforeKey = false): ClipValues => {
      finite(seconds);
      // Play-once includes the final key; loops use [0,duration), including
      // negative pre-roll. A repeated terminal key is authored, never inserted.
      const remainder = seconds % duration;
      const time = loop ? (remainder < 0 ? remainder + duration : remainder === 0 ? 0 : remainder)
        : Math.max(0, Math.min(duration, seconds));
      const boneValues: Record<string, { -readonly [K in keyof BoneValues]: BoneValues[K] }> = Object.create(null);
      const artValues: Record<string, { -readonly [K in keyof ArtworkValues]: ArtworkValues[K] }> = Object.create(null);
      for (const [id, value] of bones) boneValues[id] = { ...value };
      for (const [id, value] of artwork) artValues[id] = { ...value };
      for (const track of tracks) {
        const value = sample(track.keys, time, beforeKey, isColorProperty(track.property));
        if (track.target === 'bone') boneValues[track.id]![track.property] = value;
        else artValues[track.id]![track.property] = value;
      }
      for (const { id, points, rest } of pivots) {
        const v = artValues[id]!, offset = pivotOffset(points, rest, v);
        v.x += offset.x;
        v.y += offset.y;
      }
      return Object.freeze({ time, bones: boneValues, artwork: artValues });
    };
    return Object.freeze({ id: clip.id, name: clip.name, duration, sample: sampleAt,
      evaluate(seconds: number, loop = false): EvaluatedClip {
        const { time, bones: boneValues, artwork: artValues } = sampleAt(seconds, loop);
        const bonePose: Record<string, Affine> = Object.create(null);
        const art: Record<string, { transform: Affine; opacity: number }> = Object.create(null);
        for (const [id, v] of Object.entries(boneValues)) bonePose[id] = Object.freeze(transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY));
        for (const [id, v] of Object.entries(artValues)) art[id] = Object.freeze({
          transform: Object.freeze(transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY)), opacity: v.opacity,
        });
        return Object.freeze({ time, bonePose: Object.freeze(bonePose), artwork: Object.freeze(art) });
      },
    });
  }));
}

/** Blend absolute values. Rotation follows authored turns; reflections and draw order switch at the midpoint.
 * `weight` 0 = `from`, 1 = `to`; time is `to`'s. */
export function blendClipValues(from: ClipValues, to: ClipValues, weight: number): ClipValues {
  finite(weight);
  const w = Math.max(0, Math.min(1, weight));
  // What both sides share, such as everything a layer leaves alone, must not drift by rounding.
  const lerp = (a: number, b: number): number => a === b ? a : a * (1 - w) + b * w;
  const scale = (a: number, b: number): number => lerp(Math.abs(a), Math.abs(b)) * Math.sign(w < 0.5 ? a : b);
  const trs = (a: TransformValues, b: TransformValues): TransformValues => ({ x: lerp(a.x, b.x), y: lerp(a.y, b.y),
    rotation: lerp(a.rotation, b.rotation), scaleX: scale(a.scaleX, b.scaleX), scaleY: scale(a.scaleY, b.scaleY) });
  const source = <T>(values: Readonly<Record<string, T>>, id: string): T => {
    const value = values[id];
    if (!value) throw new Error(`Cannot blend clips with different targets: ${id}`);
    return value;
  };
  const bones: Record<string, BoneValues> = Object.create(null);
  const artwork: Record<string, ArtworkValues> = Object.create(null);
  for (const [id, b] of Object.entries(to.bones)) {
    const a = source(from.bones, id);
    bones[id] = { ...trs(a, b), ...(b.ikMix === undefined ? {} : { ikMix: lerp(a.ikMix ?? b.ikMix, b.ikMix) }) };
  }
  for (const [id, b] of Object.entries(to.artwork)) {
    const a = source(from.artwork, id);
    const order = (w < 0.5 ? a : b).order;
    artwork[id] = { ...trs(a, b), opacity: lerp(a.opacity, b.opacity),
      ...(b.fill === undefined ? {} : { fill: mixColor(a.fill ?? b.fill, b.fill, w) }),
      ...(b.stroke === undefined ? {} : { stroke: mixColor(a.stroke ?? b.stroke, b.stroke, w) }),
      ...(order === undefined ? {} : { order }),
      ...Object.fromEntries(Object.keys(b).filter(isShapeProperty).map(property => [property, lerp(a[property] ?? 0, b[property]!)])) };
  }
  return Object.freeze({ time: to.time, bones, artwork });
}
