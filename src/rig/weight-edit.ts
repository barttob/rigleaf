import { inverse } from '../math/affine.ts';
import type { Point } from '../math/affine.ts';
import type { ContourSample } from '../geometry/contours.ts';
import { evaluateRig, ikHandles } from './authoring.ts';
import type { EvaluatedRigBone, RigState } from './authoring.ts';
import type { Influence } from './skinning.ts';
import { MAX_WEIGHTED_BONES, normalizeWeights } from './weighted.ts';
import type { WeightedBinding, WeightedEvaluation, WeightedPart } from './weighted.ts';

export interface WeightVertex {
  readonly part: number;
  readonly contour: number;
  readonly vertex: number;
}
export interface WeightBrush {
  readonly operation: 'add' | 'subtract' | 'smooth';
  readonly radius: number;
  readonly strength: number;
  /** Blend each vertex a stroke changes with its painted ring neighbours (add/subtract only). */
  readonly autoSmooth?: boolean;
}
export const MIN_WEIGHT_BRUSH_RADIUS = 0.05;
export const MAX_WEIGHT_BRUSH_RADIUS = 8192;
export const MAX_WEIGHT_STROKE_POINTS = 4096;

function validateWeight(weight: number): void {
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) throw new Error('Weight must be between zero and one');
}

/** Scaled coordinates keep finite extreme inputs from overflowing segment arithmetic. */
function segmentDistance(point: Point, start: Point, end: Point): number {
  const scale = Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(start.x), Math.abs(start.y),
    Math.abs(end.x), Math.abs(end.y), 1);
  const x = point.x / scale - start.x / scale, y = point.y / scale - start.y / scale;
  const dx = end.x / scale - start.x / scale, dy = end.y / scale - start.y / scale;
  const length = Math.hypot(dx, dy);
  const ux = length ? dx / length : 0, uy = length ? dy / length : 0;
  const projection = Math.max(0, Math.min(length, x * ux + y * uy));
  return Math.hypot(x - projection * ux, y - projection * uy) * scale;
}

function scalar(sample: ContourSample, bone: number): number {
  return sample.influences.find(influence => influence.bone === bone)?.weight ?? 0;
}

/** Copy only changed samples, rings and parts. Palette slots never move during an edit. */
function editWeights(
  binding: WeightedBinding, rig: RigState, boneId: string,
  target: (sample: ContourSample, part: number, contour: number, vertex: number, bone: number) => number,
  forced: ReadonlySet<string> = new Set(),
): WeightedBinding {
  const bones = evaluateRig(rig, 'setup');
  if (bones.length > MAX_WEIGHTED_BONES) throw new Error(`Weight editing supports at most ${MAX_WEIGHTED_BONES} bones`);
  const selected = bones.find(bone => bone.id === boneId);
  if (!selected) throw new Error(`Unknown bone: ${boneId}`);
  let boneIds = binding.boneIds, inverseBinds = binding.inverseBinds;
  const originalIndex = boneIds.indexOf(boneId);
  const ensureBone = (bone: EvaluatedRigBone): number => {
    const index = boneIds.indexOf(bone.id);
    if (index >= 0) return index;
    if (boneIds.length >= MAX_WEIGHTED_BONES) throw new Error(`Weight editing supports at most ${MAX_WEIGHTED_BONES} bones`);
    boneIds = Object.freeze([...boneIds, bone.id]);
    inverseBinds = Object.freeze([...inverseBinds, Object.freeze(inverse(bone.world))]);
    return boneIds.length - 1;
  };
  const handles = ikHandles(rig.bones);
  const fallback = (point: Point): number | undefined => {
    let nearest: EvaluatedRigBone | undefined, distance = Infinity;
    for (const bone of bones) {
      if (bone.id === boneId || handles.has(bone.id)) continue;
      const candidate = segmentDistance(point, bone.start, bone.end);
      if (!nearest || candidate < distance || (candidate === distance && bone.id < nearest.id)) {
        nearest = bone;
        distance = candidate;
      }
    }
    return nearest ? ensureBone(nearest) : undefined;
  };
  let parts: WeightedPart[] | undefined;
  // Explicitly targeted vertices count as hand-corrected even when their value already matched.
  const manual = new Set([...(binding.manual ?? []), ...forced]);
  for (let p = 0; p < binding.parts.length; p++) {
    const part = binding.parts[p]!;
    let contours: (readonly ContourSample[])[] | undefined;
    for (let c = 0; c < part.contours.length; c++) {
      const ring = part.contours[c]!;
      let samples: ContourSample[] | undefined;
      for (let v = 0; v < ring.length; v++) {
        const sample = ring[v]!, weight = target(sample, p, c, v, originalIndex);
        if (weight === scalar(sample, originalIndex)) continue;
        const bone = ensureBone(selected);
        let others = sample.influences.filter(influence => influence.bone !== bone)
          .sort((a, b) => b.weight - a.weight || a.bone - b.bone).slice(0, weight > 0 ? 3 : 4);
        if (!others.length && weight < 1) {
          const other = fallback(sample.point);
          if (other !== undefined) others = [{ bone: other, weight: 1 }];
        }
        let influences: readonly Influence[];
        if (!others.length || weight === 1) {
          influences = Object.freeze([Object.freeze({ bone, weight: 1 })]);
        } else {
          const normalized = normalizeWeights(others, boneIds.length, others[0]!.bone);
          const result = normalized.map(influence => Object.freeze({ bone: influence.bone, weight: influence.weight * (1 - weight) }));
          if (weight > 0) result.push(Object.freeze({ bone, weight }));
          result.sort((a, b) => b.weight - a.weight || a.bone - b.bone);
          influences = Object.freeze(result);
        }
        if (sample.influences.length === influences.length && sample.influences.every((influence, index) =>
          influence.bone === influences[index]!.bone && influence.weight === influences[index]!.weight)) continue;
        samples ??= ring.slice();
        samples[v] = Object.freeze({ point: sample.point, influences });
        manual.add(`${p}:${c}:${v}`);
      }
      if (samples) {
        contours ??= part.contours.slice();
        contours[c] = Object.freeze(samples);
      }
    }
    if (contours) {
      parts ??= binding.parts.slice();
      parts[p] = Object.freeze({ ...part, contours: Object.freeze(contours) });
    }
  }
  // A no-op edit stays a no-op: targeted vertices are only recorded alongside a real change.
  return parts ? Object.freeze({ ...binding, boneIds, inverseBinds, parts: Object.freeze(parts), manual: Object.freeze([...manual].sort()) }) : binding;
}

/** Set the selected bone's absolute scalar; reserve it before pruning the other influences. */
export function setWeightedVertexWeight(
  binding: WeightedBinding, rig: RigState, boneId: string, vertices: readonly WeightVertex[], weight: number,
): WeightedBinding {
  validateWeight(weight);
  const selected = new Set<string>();
  for (const { part, contour, vertex } of vertices) {
    if (![part, contour, vertex].every(index => Number.isInteger(index) && index >= 0)
      || !binding.parts[part]?.contours[contour]?.[vertex]) throw new Error('Unknown weighted vertex');
    selected.add(`${part}:${contour}:${vertex}`);
  }
  return editWeights(binding, rig, boneId, (sample, p, c, v, bone) =>
    selected.has(`${p}:${c}:${v}`) ? weight : scalar(sample, bone), selected);
}

/** Dab spacing as a fraction of the radius; total dabs per stroke are capped to bound preview cost. */
const DAB_SPACING = 0.25;
const MAX_WEIGHT_DABS = 4096;
/** Fraction of the way each changed vertex moves toward its painted neighbour average. */
const AUTO_SMOOTH = 0.5;

/** Resample the polyline at fixed arc length, so dab placement depends on path geometry, not event density. */
function strokeDabs(points: readonly Point[], radius: number): Point[] {
  if (!points.length) return [];
  let total = 0;
  for (let index = 1; index < points.length; index++) {
    total += Math.hypot(points[index]!.x - points[index - 1]!.x, points[index]!.y - points[index - 1]!.y);
  }
  // Overflowing extreme input degrades to its own vertices instead of an unbounded walk.
  if (!Number.isFinite(total)) return points.slice(0, MAX_WEIGHT_DABS);
  const spacing = Math.max(radius * DAB_SPACING, total / (MAX_WEIGHT_DABS - 2));
  const dabs = [points[0]!];
  let start = 0, last = 0;
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1]!, b = points[index]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    for (let at = (Math.floor(start / spacing) + 1) * spacing; at <= start + length; at += spacing) {
      const t = (at - start) / length;
      dabs.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      last = at;
    }
    start += length;
  }
  if (total - last > spacing * 1e-6) dabs.push(points[points.length - 1]!);
  return dabs;
}

/** Dabs at fixed arc-length spacing each move the begin-snapshot scalar toward the goal with
 * linear falloff, so repeated passes accumulate. Smooth targets the baseline previous/self/next
 * average of the same closed ring. */
export function applyWeightStroke(
  binding: WeightedBinding, rig: RigState, boneId: string, points: readonly Point[], brush: WeightBrush,
  frame?: WeightedEvaluation,
): WeightedBinding {
  if (!['add', 'subtract', 'smooth'].includes(brush.operation)) throw new Error('Unknown weight brush operation');
  if (!Number.isFinite(brush.radius) || brush.radius < MIN_WEIGHT_BRUSH_RADIUS || brush.radius > MAX_WEIGHT_BRUSH_RADIUS) {
    throw new Error(`Weight brush radius must be between ${MIN_WEIGHT_BRUSH_RADIUS} and ${MAX_WEIGHT_BRUSH_RADIUS}`);
  }
  validateWeight(brush.strength);
  if (brush.autoSmooth !== undefined && typeof brush.autoSmooth !== 'boolean') throw new Error('Weight brush auto-smooth must be a boolean');
  if (points.length > MAX_WEIGHT_STROKE_POINTS) throw new Error(`A weight stroke supports at most ${MAX_WEIGHT_STROKE_POINTS} points`);
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Weight stroke points must be finite');
  }
  const dabs = brush.strength === 0 ? [] : strokeDabs(points, brush.radius);
  const paint = (sample: ContourSample, p: number, c: number, v: number, bone: number): number => {
    const current = scalar(sample, bone);
    // Each dab keeps (1 - amount) of the remaining distance to a fixed goal; the product is order-free.
    let remaining = 1;
    const point = frame?.parts[p]!.contours[c]![v]! ?? sample.point;
    for (const dab of dabs) {
      const dx = point.x - dab.x, dy = point.y - dab.y;
      if (Math.abs(dx) >= brush.radius || Math.abs(dy) >= brush.radius) continue;
      const distance = segmentDistance(point, dab, dab);
      if (distance < brush.radius) remaining *= 1 - (1 - distance / brush.radius) * brush.strength;
    }
    if (remaining === 1) return current;
    let goal = brush.operation === 'add' ? 1 : 0;
    if (brush.operation === 'smooth') {
      const ring = binding.parts[p]!.contours[c]!;
      goal = (scalar(ring[(v + ring.length - 1) % ring.length]!, bone) + current
        + scalar(ring[(v + 1) % ring.length]!, bone)) / 3;
    }
    return Math.max(0, Math.min(1, goal + (current - goal) * remaining));
  };
  if (!brush.autoSmooth || brush.operation === 'smooth') return editWeights(binding, rig, boneId, paint);
  return editWeights(binding, rig, boneId, (sample, p, c, v, bone) => {
    const painted = paint(sample, p, c, v, bone);
    if (painted === scalar(sample, bone)) return painted;
    // Unchanged neighbours contribute their baseline, so stroke edges blend into untouched weights.
    const ring = binding.parts[p]!.contours[c]!, n = ring.length;
    const before = paint(ring[(v + n - 1) % n]!, p, c, (v + n - 1) % n, bone);
    const after = paint(ring[(v + 1) % n]!, p, c, (v + 1) % n, bone);
    return painted + ((before + painted + after) / 3 - painted) * AUTO_SMOOTH;
  });
}
