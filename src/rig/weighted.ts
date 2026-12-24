import { IDENTITY, inverse, multiply, transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { assertSimpleShape, containsPoint, untangleRing } from '../geometry/contours.ts';
import type { ContourSample } from '../geometry/contours.ts';
import { captureMaterialGradient, gradientPatches, type GradientPatch, type MaterialGradient } from '../geometry/material-gradient.ts';
import { assertDisjointParts, coarseSpacingWarnings, evenTriangles, minimumWidth, samplePathGeometry, triangulateContours } from '../geometry/deformation.ts';
import type { PathNode, SvgScene } from '../scene/types.ts';
import { evaluateRig, ikHandles } from './authoring.ts';
import type { EvaluatedRigBone, RigMode, RigState } from './authoring.ts';
import { bentJoints, creaseRing } from './crease.ts';
import { limbBones, spreadLimbs } from './limb.ts';
import { skinPoint } from './skinning.ts';
import type { Influence } from './skinning.ts';

export const MIN_WEIGHTED_SPACING = 1;
export const MAX_WEIGHTED_SPACING = 128;
export const MAX_WEIGHTED_BONES = 256;
export type AutomaticWeightPreset = 'tight' | 'balanced' | 'smooth';
export interface BoneWeightEnvelope {
  readonly boneId: string;
  /** Capsule radius in artboard units. */
  readonly range: number;
  /** Fraction of the radius occupied by the smooth outer falloff. */
  readonly softness: number;
}
export interface AutomaticWeightSettings {
  readonly preset: AutomaticWeightPreset;
  /** Continuous falloff from tighter (0) through recommended (0.5) to smoother (1); defaults from preset. */
  readonly blend?: number;
  /** Only these bones bend the artwork; painting can still add others by hand. */
  readonly bones: readonly BoneWeightEnvelope[];
}
const AUTOMATIC_WARNING = 'Automatic weighting: ';
/** Bind-time notes describe the setup and belong beside its controls; everything else is a fault of the current pose. */
export function isPoseWarning(warning: string): boolean {
  return !warning.startsWith('Coarse ') && !warning.startsWith(AUTOMATIC_WARNING);
}
export interface WeightedBinding {
  readonly nodeId: string;
  readonly spacing: number;
  readonly boneIds: readonly string[];
  readonly inverseBinds: readonly Affine[];
  readonly parts: readonly WeightedPart[];
  readonly warnings: readonly string[];
  readonly automatic?: AutomaticWeightSettings;
  /** Sample keys `part:contour:vertex` corrected by hand; automatic reweighting keeps them. */
  readonly manual?: readonly string[];
  /** Evaluation only, never stored: the binding whose samples shape keys moved to make this one. */
  readonly unshaped?: WeightedBinding;
}
export interface WeightedPart {
  readonly layer?: 'fill' | 'stroke';
  readonly gradient?: MaterialGradient;
  readonly fill: string;
  readonly opacity: number;
  readonly contours: readonly (readonly ContourSample[])[];
}
export type WeightedBindings = ReadonlyMap<string, WeightedBinding>;
export const EMPTY_WEIGHTED_BINDINGS: WeightedBindings = Object.freeze(new Map<string, WeightedBinding>());
export interface EvaluatedWeightedPart {
  readonly layer?: 'fill' | 'stroke';
  readonly gradient?: MaterialGradient & { readonly patches: readonly GradientPatch[] };
  readonly fill: string;
  readonly opacity: number;
  readonly contours: readonly (readonly Point[])[];
  /** Pose-specific earcut indices into concatenated fixed-sample contours; empty only when the pose has no area left. */
  readonly triangles: readonly number[];
}
export interface WeightedEvaluation {
  readonly parts: readonly EvaluatedWeightedPart[];
  readonly warnings: readonly string[];
}
interface RestMesh {
  readonly contours: readonly (readonly Point[])[];
  readonly triangles: readonly number[];
}
const restMeshes = new WeakMap<WeightedPart, RestMesh>();
const evaluatedBones = new WeakMap<RigState, Partial<Record<RigMode, readonly EvaluatedRigBone[]>>>();
const NO_TRIANGLES: readonly number[] = Object.freeze([]);

/** Merge duplicate entries, discard invalid values, retain the strongest four, then normalize.
 * Scaling before accumulation avoids overflow even for duplicate Number.MAX_VALUE entries.
 * Equal strengths always prefer the smaller stable palette index. */
export function normalizeWeights(influences: readonly Influence[], boneCount: number, fallbackBone: number): readonly Influence[] {
  if (!Number.isInteger(boneCount) || boneCount < 0) throw new Error('Bone count must be a nonnegative integer');
  if (!boneCount) return Object.freeze([]);
  let maximum = 0;
  for (const { bone, weight } of influences) {
    if (Number.isInteger(bone) && bone >= 0 && bone < boneCount && Number.isFinite(weight) && weight > maximum) maximum = weight;
  }
  const merged = new Map<number, number>();
  if (maximum > 0) for (const { bone, weight } of influences) {
    if (Number.isInteger(bone) && bone >= 0 && bone < boneCount && Number.isFinite(weight) && weight > 0) {
      merged.set(bone, (merged.get(bone) ?? 0) + weight / maximum);
    }
  }
  const strongest = [...merged].filter(([, weight]) => weight > 0)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4);
  if (!strongest.length) {
    const bone = Number.isInteger(fallbackBone) && fallbackBone >= 0 && fallbackBone < boneCount ? fallbackBone : 0;
    return Object.freeze([Object.freeze({ bone, weight: 1 })]);
  }
  const sum = strongest.reduce((total, [, weight]) => total + weight, 0);
  return Object.freeze(strongest.map(([bone, weight]) => Object.freeze({ bone, weight: weight / sum })));
}

function bonesFor(rig: RigState, mode: RigMode): readonly EvaluatedRigBone[] {
  let cached = evaluatedBones.get(rig);
  if (cached?.[mode]) return cached[mode];
  const bones = [...evaluateRig(rig, mode)].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (bones.length > MAX_WEIGHTED_BONES) throw new Error(`Weighted binding supports at most ${MAX_WEIGHTED_BONES} bones`);
  cached ??= {};
  cached[mode] = bones;
  evaluatedBones.set(rig, cached);
  return bones;
}

const PRESET_BLEND: Readonly<Record<AutomaticWeightPreset, number>> = { tight: 0, balanced: 0.5, smooth: 1 };
/** Piecewise-linear tighter → recommended → smoother interpolation. */
function lerp3(blend: number, tight: number, balanced: number, smooth: number): number {
  return blend <= 0.5 ? tight + (balanced - tight) * blend * 2 : balanced + (smooth - balanced) * (blend - 0.5) * 2;
}
function blendOf(settings: Pick<AutomaticWeightSettings, 'preset' | 'blend'>): number {
  const blend = settings.blend ?? PRESET_BLEND[settings.preset];
  if (!Number.isFinite(blend) || blend < 0 || blend > 1) throw new Error('Automatic weighting blend must be between zero and one');
  return blend;
}
export function presetForBlend(blend: number): AutomaticWeightPreset {
  return blend < 1 / 3 ? 'tight' : blend > 2 / 3 ? 'smooth' : 'balanced';
}

/** How far each bone must reach to cover the samples it is nearest to, plus a typical
 * half-thickness used as the inverse-distance scale (independent of sample spacing). */
function geometryFit(binding: WeightedBinding, bones: readonly EvaluatedRigBone[]): { reach: Map<string, number>; closest: readonly number[]; thickness: number } {
  const reach = new Map<string, number>(), distances: number[] = [], closest = bones.map(() => Infinity);
  for (const part of binding.parts) for (const ring of part.contours) for (const sample of ring) {
    const each = bones.map(bone => distanceToBone(sample.point, bone));
    const distance = Math.min(...each);
    distances.push(distance);
    // Equally near bones (a shared joint, overlapping bones) both cover the sample.
    each.forEach((value, index) => {
      closest[index] = Math.min(closest[index]!, value);
      if (value <= distance + 1e-9 * Math.max(1, distance)) reach.set(bones[index]!.id, Math.max(reach.get(bones[index]!.id) ?? 0, distance));
    });
  }
  distances.sort((a, b) => a - b);
  const thickness = Math.max(0.5, binding.spacing / 2, distances[Math.floor(distances.length / 2)] ?? 0);
  return { reach, closest, thickness };
}

/** Inverse-distance scale used by automatic weighting: the binding's median half-thickness. */
export function automaticWeightScale(binding: WeightedBinding, rig: RigState): number {
  const listed = binding.automatic && new Set(binding.automatic.bones.map(bone => bone.boneId));
  return geometryFit(binding, bonesFor(rig, 'setup').filter(bone => !listed || listed.has(bone.id))).thickness;
}

/** The bones of the limb this artwork follows. */
export function suggestedBones(binding: WeightedBinding, rig: RigState): ReadonlySet<string> {
  const bones = bonesFor(rig, 'setup'), handles = ikHandles(rig.bones), limbs = bones.filter(bone => !handles.has(bone.id));
  return limbBones(binding.parts.map(part => part.contours[0]!.map(sample => sample.point)), limbs.length ? limbs : bones);
}

/** Recommended envelopes: explicit bone influence wins; otherwise each bone reaches just past the
 * artwork it is nearest to, scaled by the blend. Without a binding, bone length is the fallback.
 * `chosen` lists the bones to use; otherwise a binding keeps its bones, and new artwork gets those of its limb. */
export function automaticWeightSettings(rig: RigState, spacing: number, preset: AutomaticWeightPreset = 'balanced',
  binding?: WeightedBinding, blend?: number, chosen?: ReadonlySet<string>): AutomaticWeightSettings {
  if (!['tight', 'balanced', 'smooth'].includes(preset)) throw new Error('Unknown automatic weighting preset');
  const amount = blendOf(blend === undefined ? { preset } : { preset, blend });
  const scale = lerp3(amount, 1.1, 1.35, 2), softness = lerp3(amount, 0.25, 0.5, 0.85);
  const every = bonesFor(rig, 'setup');
  let use = chosen ?? (binding && new Set(binding.automatic?.bones.map(bone => bone.boneId)));
  if (binding && !every.some(bone => use!.has(bone.id))) use = suggestedBones(binding, rig);
  const bones = use ? every.filter(bone => use.has(bone.id)) : every, fit = binding ? geometryFit(binding, bones) : null;
  const definitions = new Map(rig.bones.map(bone => [bone.id, bone]));
  return Object.freeze({ preset: blend === undefined ? preset : presetForBlend(amount), ...(blend === undefined ? {} : { blend: amount }),
    bones: Object.freeze(bones.map((bone, index) => {
      const explicit = definitions.get(bone.id)?.influence;
      const length = Math.hypot(bone.end.x - bone.start.x, bone.end.y - bone.start.y);
      // A bone picked out of a larger skeleton reaches into the artwork from wherever it lies. When every bone is
      // listed nobody picked, so those nearest to none of the artwork leave it alone.
      const picked = fit && bones.length < every.length ? fit.closest[index]! + fit.thickness : 0;
      const best = fit ? fit.reach.get(bone.id) ?? picked : length;
      return Object.freeze({ boneId: bone.id,
        range: explicit?.range ?? Math.min(1e9, Math.max(spacing * 2, best * scale)),
        softness: explicit?.softness ?? softness });
    })) });
}

function distanceToBone(point: Point, bone: EvaluatedRigBone): number {
  const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y, length = Math.hypot(dx, dy);
  const ux = length ? dx / length : 0, uy = length ? dy / length : 0;
  const along = Math.max(0, Math.min(length, (point.x - bone.start.x) * ux + (point.y - bone.start.y) * uy));
  return Math.hypot(point.x - bone.start.x - along * ux, point.y - bone.start.y - along * uy);
}

function nearestBoneIndex(point: Point, bones: readonly EvaluatedRigBone[], skip: ReadonlySet<string>): number {
  let nearest = 0, nearestDistance = Infinity;
  for (const [index, bone] of bones.entries()) {
    if (skip.has(bone.id)) continue;
    const distance = distanceToBone(point, bone);
    if (distance < nearestDistance) { nearest = index; nearestDistance = distance; }
  }
  return nearest;
}

/** Reweight only the existing fixed samples. A finite capsule gates softened inverse-distance
 * weights; its outer softness band uses smoothstep. No diffusion or contour resampling occurs.
 * Uncovered samples use exactly the nearest listed segment, with lexical ID tie-breaking. */
export function automaticWeightedBinding(binding: WeightedBinding, rig: RigState, settings: AutomaticWeightSettings, keepManual = true): WeightedBinding {
  const bones = bonesFor(rig, 'setup');
  if (!bones.length) throw new Error('Create at least one bone before automatic weighting');
  if (!['tight', 'balanced', 'smooth'].includes(settings.preset)) throw new Error('Unknown automatic weighting preset');
  const byId = new Map<string, BoneWeightEnvelope>();
  const boneIds = Object.freeze(bones.map(bone => bone.id));
  const palette = new Map(boneIds.map((id, index) => [id, index]));
  for (const envelope of settings.bones) {
    if (!palette.has(envelope.boneId) || !bones.some(bone => bone.id === envelope.boneId) || byId.has(envelope.boneId)) {
      throw new Error('Automatic weighting envelopes must reference unique binding bones');
    }
    if (!Number.isFinite(envelope.range) || envelope.range <= 0 || envelope.range > 1e9
      || !Number.isFinite(envelope.softness) || envelope.softness < 0 || envelope.softness > 1) {
      throw new Error('Bone range must be positive and at most 1000000000; softness must be between zero and one');
    }
    byId.set(envelope.boneId, Object.freeze({ ...envelope }));
  }
  if (!byId.size) throw new Error('Automatic weighting needs at least one bone');
  const listed = bones.filter(bone => byId.has(bone.id));
  const amount = blendOf(settings);
  const radius = geometryFit(binding, listed).thickness;
  const exponent = lerp3(amount, 4, 2, 1);
  const manual = keepManual ? new Set(binding.manual ?? []) : new Set<string>();
  let uncovered = 0;
  const parts = Object.freeze(binding.parts.map((part, p) => Object.freeze({ ...part,
    contours: Object.freeze(part.contours.map((ring, c) => Object.freeze(ring.map((sample, v) => {
      if (manual.has(`${p}:${c}:${v}`)) {
        // Hand corrections survive; only their palette indices are remapped.
        const kept = sample.influences.flatMap(influence => {
          const bone = palette.get(binding.boneIds[influence.bone] ?? '');
          return bone === undefined ? [] : [{ bone, weight: influence.weight }];
        });
        if (kept.length) return Object.freeze({ point: sample.point, influences: normalizeWeights(kept, boneIds.length, kept[0]!.bone) });
      }
      let nearest = 0, nearestDistance = Infinity;
      const influences: Influence[] = [];
      for (const bone of listed) {
        const index = palette.get(bone.id)!, distance = distanceToBone(sample.point, bone);
        if (distance < nearestDistance) { nearest = index; nearestDistance = distance; }
        const envelope = byId.get(bone.id)!;
        if (distance > envelope.range) continue;
        const inner = envelope.range * (1 - envelope.softness);
        const t = distance <= inner ? 0 : (distance / envelope.range - (1 - envelope.softness)) / envelope.softness;
        const gate = 1 - t * t * (3 - 2 * t);
        const weight = gate * (radius / Math.hypot(distance, radius)) ** exponent;
        if (weight > 0) influences.push({ bone: index, weight });
      }
      if (!influences.length) uncovered++;
      return Object.freeze({ point: sample.point, influences: normalizeWeights(influences, boneIds.length, nearest) });
    }))).map((ring, c) => {
      const spread = spreadLimbs(ring, bones);
      return spread ? Object.freeze(ring.map((sample, v) => manual.has(`${p}:${c}:${v}`) || spread[v] === sample.influences ? sample
        : Object.freeze({ point: sample.point, influences: normalizeWeights(spread[v]!, boneIds.length, 0) }))) : ring;
    })),
  })));
  const warnings = binding.warnings.filter(warning => !warning.startsWith(AUTOMATIC_WARNING));
  if (uncovered) warnings.push(`${AUTOMATIC_WARNING}${uncovered} uncovered contour samples use the nearest bone. Increase bone range to cover them.`);
  const automatic = Object.freeze({ preset: settings.preset, ...(settings.blend === undefined ? {} : { blend: amount }), bones: Object.freeze([...byId.values()]) });
  const samePalette = boneIds.length === binding.boneIds.length && boneIds.every((id, index) => id === binding.boneIds[index]);
  const inverseBinds = samePalette ? binding.inverseBinds : Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world))));
  const { manual: _discarded, ...rest } = binding;
  return Object.freeze({ ...rest, boneIds: samePalette ? binding.boneIds : boneIds, inverseBinds, parts, warnings: Object.freeze(warnings), automatic,
    ...(manual.size ? { manual: Object.freeze([...manual].sort()) } : {}) });
}

/** Change which bones bend the artwork. Hand corrections stay, minus any influence of a removed bone. */
export function withWeightedBones(binding: WeightedBinding, rig: RigState, boneIds: ReadonlySet<string>): WeightedBinding {
  const manual = new Set(binding.manual ?? []);
  const parts = binding.parts.map((part, p) => ({ ...part, contours: part.contours.map((ring, c) => ring.map((sample, v) => {
    const key = `${p}:${c}:${v}`;
    if (!manual.has(key)) return sample;
    const listed = new Set(binding.automatic?.bones.map(bone => bone.boneId));
    // A bone painted in by hand was never listed, so unticking another one leaves it alone.
    const kept = sample.influences.filter(({ bone }) => boneIds.has(binding.boneIds[bone]!) || !listed.has(binding.boneIds[bone]!));
    if (!kept.length) { manual.delete(key); return sample; }
    return kept.length === sample.influences.length ? sample : { point: sample.point, influences: normalizeWeights(kept, binding.boneIds.length, kept[0]!.bone) };
  })) }));
  const { manual: _previous, ...rest } = binding, source: WeightedBinding = { ...rest, parts, ...(manual.size ? { manual: [...manual].sort() } : {}) };
  return automaticWeightedBinding(source, rig, automaticWeightSettings(rig, binding.spacing, binding.automatic?.preset ?? 'balanced', source, binding.automatic?.blend, boneIds));
}

function mesh(part: WeightedPart): RestMesh {
  const cached = restMeshes.get(part);
  if (cached) return cached;
  const contours = Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => sample.point))));
  assertSimpleShape({ id: 'weighted rest', fill: part.fill, contours });
  const result = { contours, triangles: triangulateContours(contours) };
  restMeshes.set(part, result);
  return result;
}

const DEFAULT_WEIGHTED_SPACING = 4;
/** Bind with a spacing that suits the artwork: finer for thin lines, coarser when long outlines exceed the sample budget. */
export function createFittedWeightedBinding(node: PathNode, artworkWorld: Affine, rig: RigState, scene?: SvgScene): WeightedBinding {
  let spacing = DEFAULT_WEIGHTED_SPACING, binding: WeightedBinding | null = null;
  while (!binding) {
    try { binding = createWeightedBinding(node, artworkWorld, rig, spacing, scene); }
    catch (error) {
      if (spacing >= MAX_WEIGHTED_SPACING || !(error instanceof Error) || !error.message.includes('increase contour spacing')) throw error;
      spacing *= 2;
    }
  }
  if (spacing > DEFAULT_WEIGHTED_SPACING) return binding;
  const thinnest = Math.min(...binding.parts.map(part => minimumWidth(part.contours[0]!.map(sample => sample.point))));
  const finer = Math.max(MIN_WEIGHTED_SPACING, Math.floor(thinnest * 4.5) / 10);
  if (finer >= spacing) return binding;
  try { return createWeightedBinding(node, artworkWorld, rig, finer, scene); }
  catch { return binding; } // Too many samples at the finer spacing: the default still bends.
}

/** Bind artboard-space samples once. The authored path and scene hierarchy remain untouched. */
export function createWeightedBinding(node: PathNode, artworkWorld: Affine, rig: RigState, spacing: number, scene?: SvgScene): WeightedBinding {
  if (!Number.isFinite(spacing) || spacing < MIN_WEIGHTED_SPACING || spacing > MAX_WEIGHTED_SPACING) {
    throw new Error(`Contour spacing must be between ${MIN_WEIGHTED_SPACING} and ${MAX_WEIGHTED_SPACING}`);
  }
  inverse(artworkWorld);
  const bones = bonesFor(rig, 'setup');
  if (!bones.length) throw new Error('Create at least one bone before weighted binding');
  // Maximum singular value converts an artboard spacing/error bound to local coordinates,
  // including rotated nonuniform scales and shears (not just the matrix's diagonal).
  const scale = Math.max(Math.abs(artworkWorld[0]), Math.abs(artworkWorld[1]), Math.abs(artworkWorld[2]), Math.abs(artworkWorld[3]));
  const a = artworkWorld[0] / scale, b = artworkWorld[1] / scale, c = artworkWorld[2] / scale, d = artworkWorld[3] / scale;
  const trace = a * a + b * b + c * c + d * d, determinant = a * d - b * c;
  const maximumScale = scale * Math.sqrt((trace + Math.sqrt(Math.max(0, trace * trace - 4 * determinant * determinant))) / 2);
  if (!Number.isFinite(maximumScale) || maximumScale <= 0) throw new Error('Artwork transform exceeds the sampling numeric range');
  const geometry = samplePathGeometry(node, spacing / maximumScale);
  const parts = Object.freeze(geometry.parts.map(part => {
    const gradient = captureMaterialGradient(part.fill, node, artworkWorld, scene);
    return Object.freeze({
      fill: part.fill, opacity: part.opacity, ...(part.layer ? { layer: part.layer } : {}), ...(gradient ? { gradient } : {}),
      contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(localPoint => {
        const point = Object.freeze(transformPoint(artworkWorld, localPoint));
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Artwork samples exceed the finite numeric range');
        return Object.freeze({ point, influences: Object.freeze([]) });
      })))),
    });
  }));
  for (const part of parts) mesh(part);
  const unweighted: WeightedBinding = Object.freeze({
    nodeId: node.id, spacing, boneIds: Object.freeze(bones.map(bone => bone.id)),
    inverseBinds: Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world)))),
    parts, warnings: Object.freeze([...coarseSpacingWarnings(parts.map(part => part.contours[0]!.map(sample => sample.point)), spacing)]),
  });
  return automaticWeightedBinding(unweighted, rig, automaticWeightSettings(rig, spacing, 'balanced', unweighted));
}

const unpaintedWeights = new WeakMap<WeightedBinding, ReadonlyMap<string, readonly Influence[]>>();
/** What automatic weighting would give each hand-corrected sample, in the binding's own palette. */
function unpaintedInfluences(binding: WeightedBinding, rig: RigState): ReadonlyMap<string, readonly Influence[]> | null {
  if (!binding.manual?.length) return null;
  const cached = unpaintedWeights.get(binding);
  if (cached) return cached;
  const automatic = automaticWeightedBinding(binding, rig, binding.automatic ?? automaticWeightSettings(rig, binding.spacing, 'balanced', binding), false);
  const indices = automatic.boneIds.map(id => binding.boneIds.indexOf(id));
  const result = new Map(binding.manual.map(key => {
    const [part, contour, vertex] = key.split(':').map(Number) as [number, number, number];
    return [key, automatic.parts[part]!.contours[contour]![vertex]!.influences.map(({ bone, weight }) => ({ bone: indices[bone]!, weight }))] as const;
  }));
  unpaintedWeights.set(binding, result);
  return result;
}

/** Pose problems in the words people read next to the layer's name. */
const FAULTS = {
  folds: 'This shape folds over itself. Bend it less or adjust its weights.',
  flat: 'This shape is squeezed almost flat. Bend or squash it less.',
  hole: 'The edges of this shape cross. Bend it less or adjust its weights.',
  reversed: 'This shape is turned inside out. Check for a negative bone scale.',
  overlap: 'Separate pieces of this shape overlap. Bend it less.',
  gradient: 'The gradient of this shape cannot be drawn in this pose. Bend it less.',
} as const;
/** Loops and crossings smaller than this share of a shape's rest area are too small to notice, */
const VISIBLE_LOOP = 0.0025;
/** as long as they also stay within about this many squares of the outline's sample spacing. */
const VISIBLE_SQUARES = 1.5;
function visibleArea(ring: readonly Point[]): number {
  let perimeter = 0;
  for (let i = 0; i < ring.length; i++) { const a = ring[i]!, b = ring[(i + 1) % ring.length]!; perimeter += Math.hypot(b.x - a.x, b.y - a.y); }
  return Math.min(VISIBLE_LOOP * ringArea(ring), VISIBLE_SQUARES * (perimeter / ring.length) ** 2);
}
/** Area of a hole's edge that has slipped past the outer edge, as a strip along the outside. */
function escapedArea(outer: readonly Point[], hole: readonly Point[]): number {
  let area = 0;
  hole.forEach((point, index) => {
    if (containsPoint(outer, point)) return;
    let distance = Infinity;
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i]!, b = outer[(i + 1) % outer.length]!, dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
      const t = length2 ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length2)) : 0;
      distance = Math.min(distance, Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy));
    }
    const before = hole[(index + hole.length - 1) % hole.length]!, after = hole[(index + 1) % hole.length]!;
    area += distance * (Math.hypot(point.x - before.x, point.y - before.y) + Math.hypot(point.x - after.x, point.y - after.y)) / 2;
  });
  return area;
}
function ringArea(ring: readonly Point[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) { const a = ring[i]!, b = ring[(i + 1) % ring.length]!; sum += a.x * b.y - b.x * a.y; }
  return Math.abs(sum) / 2;
}
/** Triangles covering a posed outline even where it folds over itself, plus what a viewer would see go wrong. */
function posedMesh(id: string, fill: string, rest: RestMesh, contours: readonly (readonly Point[])[]): { triangles: readonly number[]; fault: string | null } {
  try {
    assertSimpleShape({ id, fill, contours });
    return { triangles: triangulateContours(contours), fault: null };
  } catch { /* Folded or creased: mesh the outline without its loops instead. */ }
  let fault: string | null = null, offset = 0, torn = 0;
  const source: number[] = [], folds: number[] = [], kept = contours.map((ring, index) => {
    const untangled = untangleRing(ring);
    // Several small tears are as visible as one big one, and on a big shape even a small share of it shows.
    torn += untangled.loopArea;
    if (torn > visibleArea(rest.contours[index]!)) fault = FAULTS.folds;
    for (const vertex of untangled.kept) source.push(offset + vertex);
    // Folded-over pieces are drawn first, under the main surface.
    if (index === 0) for (const loop of untangled.loops) if (loop.length > 2) {
      try { for (const vertex of triangulateContours([loop.map(item => ring[item]!)])) folds.push(loop[vertex]!); } catch { /* A flat loop has nothing to draw. */ }
    }
    offset += ring.length;
    return untangled.kept.map(vertex => ring[vertex]!);
  });
  if (!fault) try { assertSimpleShape({ id, fill, contours: kept }); } catch {
    if (kept.some(ring => ring.length < 3 || ringArea(ring) < 1e-8)) fault = FAULTS.flat;
    else {
      // An outline thinning to nothing for a moment is not worth a warning; a hole poking out of its shape is.
      const escaped = kept.slice(1).reduce((sum, hole) => sum + escapedArea(kept[0]!, hole), 0);
      if (escaped > visibleArea(rest.contours[0]!) || (kept.length > 2 && !escaped)) fault = FAULTS.hole;
    }
  }
  try { return { triangles: [...folds, ...triangulateContours(kept).map(vertex => source[vertex]!)], fault }; }
  catch { return { triangles: folds, fault: fault ?? FAULTS.flat }; }
}

const followed = new WeakMap<WeightedBinding, readonly number[]>();
/** Palette indices that actually move this artwork; the palette itself can list the whole skeleton. */
function followedBones(binding: WeightedBinding): readonly number[] {
  let used = followed.get(binding);
  if (!used) {
    const found = new Set<number>();
    for (const part of binding.parts) for (const ring of part.contours) for (const sample of ring) for (const { bone } of sample.influences) found.add(bone);
    followed.set(binding, used = [...found]);
  }
  return used;
}
const sameMatrix = (a: Affine, b: Affine): boolean => a === b || a.every((value, index) => value === b[index]);
interface LastPose { readonly rest: RigState['bones']; readonly palette: readonly Affine[]; readonly result: WeightedEvaluation }
const lastPoses = new WeakMap<WeightedBinding, LastPose>();

/** Returns artboard contours, independent of any current rigid ancestor. Never resample a pose.
 * Folded poses warn but keep a mesh, so gradient artwork never disappears.
 * While the bones an artwork follows stay put, every call returns the same object, so callers can skip redrawing it. */
export function evaluateWeighted(binding: WeightedBinding, rig: RigState, mode: RigMode): WeightedEvaluation {
  const worlds = new Map(bonesFor(rig, mode).map(bone => [bone.id, bone.world]));
  const palette = binding.boneIds.map((id, index) => {
    const world = worlds.get(id), inverseBind = binding.inverseBinds[index];
    if (!world || !inverseBind) throw new Error(`Weighted binding references missing bone ${id}; rebind after rest edits`);
    return multiply(world, inverseBind);
  });
  // Shape keys move the samples; weights, materials and triangles still belong to the outline that was bound.
  const bound = binding.unshaped ?? binding;
  const used = followedBones(bound), last = mode === 'pose' ? lastPoses.get(binding) : undefined;
  if (last && last.rest === rig.bones && used.every(bone => sameMatrix(last.palette[bone]!, palette[bone]!))) return last.result;
  const warnings = [...binding.warnings];
  const creases = mode === 'pose' ? bentJoints(binding, palette, bonesFor(rig, 'setup')) : [];
  const unpainted = creases.length ? unpaintedInfluences(bound, rig) : null;
  // Fill and outline usually share a problem, which is worth saying once.
  const warn = (message: string) => { if (!warnings.includes(message)) warnings.push(message); };
  const parts = binding.parts.map((part, partIndex): EvaluatedWeightedPart => {
    const rest = mesh(bound.parts[partIndex]!);
    if (mode === 'setup' && bound === binding) return { fill: part.fill, opacity: part.opacity, ...(part.layer ? { layer: part.layer } : {}),
      contours: rest.contours, triangles: rest.triangles,
      ...(part.gradient ? { gradient: { ...part.gradient, patches: gradientPatches(part.gradient, rest.contours, rest.contours, rest.triangles) } } : {}) };
    let pinching = false, folding = false;
    const contours = part.contours.map((ring, contourIndex) => {
     const blended = ring.map(sample => {
      // The linear part of this sample's blended palette is the local LBS map.
      // It detects rotational cancellation without blaming an arbitrary rest
      // triangulation for a perfectly valid newly concave posed boundary.
      let a = 0, b = 0, c = 0, d = 0;
      for (const influence of sample.influences) {
        const matrix = palette[influence.bone]!;
        a += influence.weight * matrix[0]; b += influence.weight * matrix[1];
        c += influence.weight * matrix[2]; d += influence.weight * matrix[3];
      }
      const determinant = a * d - b * c;
      if (determinant <= 0) folding = true;
      if (!Number.isFinite(determinant) || Math.abs(determinant) < 0.05) pinching = true;
      const point = skinPoint(sample.point, sample.influences, palette);
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Weighted pose exceeds the finite numeric range');
      return point;
     });
     return creases.length ? creaseRing(ring, palette, creases, blended, unpainted ? vertex => unpainted.get(`${partIndex}:${contourIndex}:${vertex}`) : undefined) : blended;
    });
    // Artwork on a single bone moves as one piece, so its rest triangles stay valid.
    const posed = used.length === 1 && bound === binding && !folding && !pinching ? { triangles: rest.triangles, fault: null } : posedMesh(binding.nodeId, part.fill, rest, contours);
    let triangles = posed.triangles;
    if (folding) warn(FAULTS.reversed);
    else if (posed.fault) warn(posed.fault);
    else if (pinching) warn(FAULTS.flat);
    let gradient: EvaluatedWeightedPart['gradient'];
    if (part.gradient) {
      try {
        triangles = evenTriangles(contours.flat(), triangles);
        gradient = { ...part.gradient, patches: gradientPatches(part.gradient, rest.contours, contours, triangles) };
      } catch {
        warn(FAULTS.gradient);
        triangles = NO_TRIANGLES;
        gradient = { ...part.gradient, patches: [] };
      }
    }
    return { fill: part.fill, opacity: part.opacity, ...(part.layer ? { layer: part.layer } : {}),
      ...(gradient ? { gradient } : {}), contours, triangles };
  });
  if (mode === 'pose' && parts.length > 1) {
    try {
      assertDisjointParts(parts);
    } catch {
      warn(FAULTS.overlap);
    }
  }
  const result: WeightedEvaluation = { parts, warnings };
  if (mode === 'pose') lastPoses.set(binding, { rest: rig.bones, palette, result });
  return result;
}

/** Refresh rest inverses without moving Setup samples. Stable IDs remap surviving influences;
 * deletion renormalizes them, and samples losing every influence use nearest surviving segments. */
export function rebindWeightedRest(oldRig: RigState, newRig: RigState, bindings: WeightedBindings): WeightedBindings {
  if (!bindings.size || oldRig.bones === newRig.bones) return bindings;
  const bones = bonesFor(newRig, 'setup');
  if (!bones.length) return EMPTY_WEIGHTED_BINDINGS;
  const oldBones = bonesFor(oldRig, 'setup');
  if (bones.length === oldBones.length && bones.every((bone, index) => bone.id === oldBones[index]!.id
    && bone.world.every((value, component) => value === oldBones[index]!.world[component]))) return bindings;
  const indices = new Map(bones.map((bone, index) => [bone.id, index])), handles = ikHandles(newRig.bones);
  const boneIds = Object.freeze(bones.map(bone => bone.id));
  const inverseBinds = Object.freeze(bones.map(bone => Object.freeze(inverse(bone.world))));
  const result = new Map<string, WeightedBinding>();
  for (const [id, binding] of bindings) {
    const remap = binding.boneIds.map(boneId => indices.get(boneId));
    let uncovered = 0;
    const parts = Object.freeze(binding.parts.map(part => Object.freeze({ ...part,
      contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => {
        const surviving = sample.influences.flatMap(influence => {
          const bone = remap[influence.bone];
          return bone === undefined ? [] : [{ bone, weight: influence.weight }];
        });
        if (!surviving.length) uncovered++;
        return Object.freeze({ point: sample.point, influences: surviving.length
          ? normalizeWeights(surviving, bones.length, 0) : normalizeWeights([], bones.length, nearestBoneIndex(sample.point, bones, handles)) });
      })))),
    })));
    const automatic = binding.automatic ? Object.freeze({ ...binding.automatic,
      bones: Object.freeze(binding.automatic.bones.filter(envelope => indices.has(envelope.boneId))),
    }) : undefined;
    const warnings = uncovered ? Object.freeze([...binding.warnings,
      `${AUTOMATIC_WARNING}${uncovered} samples lost their influences after a rig edit and use the nearest bone.`]) : binding.warnings;
    result.set(id, Object.freeze({ ...binding, boneIds, inverseBinds, parts, warnings, ...(automatic ? { automatic } : {}) }));
  }
  return result;
}

/** Rebind artwork whose outline was edited, with the same detail, bones and blend. Hand-painted weights stay with the
 * nearest old sample; where the outline itself moved away, with the sample equally far along the same ring. */
export function resampleWeightedBinding(binding: WeightedBinding, node: PathNode, artworkWorld: Affine, rig: RigState, scene?: SvgScene): WeightedBinding {
  const fresh = createWeightedBinding(node, artworkWorld, rig, binding.spacing, scene);
  const source: WeightedBinding = binding.automatic ? { ...fresh, automatic: binding.automatic } : fresh;
  const next = binding.automatic ? automaticWeightedBinding(source, rig,
    automaticWeightSettings(rig, binding.spacing, binding.automatic.preset, source, binding.automatic.blend)) : fresh;
  if (!binding.manual?.length) return next;
  const painted = new Set(binding.manual), manual: string[] = [], slots = new Map(next.boneIds.map((id, index) => [id, index]));
  const old = binding.parts.flatMap((part, p) => part.contours.flatMap((ring, c) => ring.map((sample, v) => ({ layer: part.layer ?? 'fill', sample, key: `${p}:${c}:${v}` }))));
  const sameRings = next.parts.length === binding.parts.length && next.parts.every((part, p) => part.contours.length === binding.parts[p]!.contours.length);
  const along = (ring: readonly { readonly point: Point }[]): readonly number[] => {
    let total = 0;
    const lengths = ring.map((sample, v) => { const start = total, to = ring[(v + 1) % ring.length]!.point; total += Math.hypot(to.x - sample.point.x, to.y - sample.point.y); return start; });
    return lengths.map(length => length / total);
  };
  const parts = next.parts.map((part, p) => ({ ...part, contours: part.contours.map((ring, c) => {
    const before = sameRings ? binding.parts[p]!.contours[c]! : null, oldAlong = before && along(before), newAlong = before && along(ring);
    return ring.map((sample, v) => {
      let nearest: typeof old[number] | undefined, distance = binding.spacing;
      for (const candidate of old) {
        if (candidate.layer !== (part.layer ?? 'fill')) continue;
        const reach = Math.hypot(candidate.sample.point.x - sample.point.x, candidate.sample.point.y - sample.point.y);
        if (reach <= distance) { distance = reach; nearest = candidate; }
      }
      let from = nearest?.sample, key = nearest?.key;
      if (!nearest && before) {
        let match = 0;
        oldAlong!.forEach((share, index) => { if (Math.abs(share - newAlong![v]!) < Math.abs(oldAlong![match]! - newAlong![v]!)) match = index; });
        from = before[match]!; key = `${p}:${c}:${match}`;
      }
      if (!from || !painted.has(key!)) return sample;
      manual.push(`${p}:${c}:${v}`);
      const influences = from.influences.map(({ bone, weight }) => ({ bone: slots.get(binding.boneIds[bone]!)!, weight }));
      return Object.freeze({ point: sample.point, influences: normalizeWeights(influences, next.boneIds.length, influences[0]!.bone) });
    });
  }) }));
  return manual.length ? Object.freeze({ ...next, parts, manual: Object.freeze(manual.sort()) }) : next;
}
/** Artwork editing applies this same artboard delta to authored placement and Setup samples.
 * Bind inverses deliberately remain rig-relative: the new placement is what gets skinned. */
export function transformWeighted(binding: WeightedBinding, delta: Affine): WeightedBinding {
  inverse(delta);
  if (delta.every((value, index) => value === IDENTITY[index])) return binding;
  const parts = Object.freeze(binding.parts.map(part => Object.freeze({ ...part,
    ...(part.gradient ? { gradient: Object.freeze({ ...part.gradient, transform: Object.freeze(multiply(delta, part.gradient.transform)) }) } : {}),
    contours: Object.freeze(part.contours.map(ring => Object.freeze(ring.map(sample => {
      const point = Object.freeze(transformPoint(delta, sample.point));
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Transformed samples exceed the finite numeric range');
      return Object.freeze({ point, influences: sample.influences });
    })))),
  })));
  for (const part of parts) mesh(part);
  return Object.freeze({ ...binding, parts });
}

const transported = new WeakMap<WeightedEvaluation, readonly { readonly matrix: Affine; readonly result: WeightedEvaluation }[]>();
/** Transport evaluated geometry and material frames together, for DOM-local and
 * artwork-animation coordinates. Rig evaluation remains shared with Setup/Pose.
 * A frame remembers its last two results: a preview needs both the artboard and the DOM-local one. */
export function transformWeightedEvaluation(frame: WeightedEvaluation, matrix: Affine): WeightedEvaluation {
  if (matrix === IDENTITY) return frame;
  const known = transported.get(frame) ?? [], hit = known.find(entry => sameMatrix(entry.matrix, matrix));
  if (hit) return hit.result;
  const result: WeightedEvaluation = { warnings: frame.warnings, parts: frame.parts.map(part => ({ ...part,
    contours: part.contours.map(ring => ring.map(point => transformPoint(matrix, point))),
    ...(part.gradient ? { gradient: { ...part.gradient, transform: multiply(matrix, part.gradient.transform),
      patches: part.gradient.patches.map(patch => ({ ...patch, transform: multiply(matrix, patch.transform) })) } } : {}),
  })) };
  transported.set(frame, [...known.slice(-1), { matrix, result }]);
  return result;
}
