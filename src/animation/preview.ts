import { IDENTITY, inverse, multiply, transform, type Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import { evaluateRigid, type RigidBindings } from '../rig/binding.ts';
import { evaluateWeighted, transformWeightedEvaluation, type WeightedBindings, type WeightedEvaluation } from '../rig/weighted.ts';
import { blendShapes } from '../geometry/shape-keys.ts';
import type { PathCommand } from '../import/path.ts';
import { shapeWeighted } from '../rig/weighted-shapes.ts';
import { recolor, solidColor } from '../scene/color.ts';
import type { ComponentFrame } from '../runtime/components.ts';
import type { PathNode, SceneNode, SvgScene } from '../scene/types.ts';
import { animationDefaults, decomposeTransform } from './authoring.ts';
import { compileAnimation, type AnimationClip, type ClipEvaluator, type ClipValues } from './clips.ts';

export interface PreviewArtwork {
  /** Evaluated parent-local matrix, including independent binding compensation. */
  readonly transform: Affine;
  readonly world: Affine;
  readonly opacity: number;
  /** CSS colors, present only while animation changes the authored solid paint. */
  readonly fill?: string;
  readonly stroke?: string;
  /** Nonzero layers forward or back among siblings; see `drawOrder`. */
  readonly order?: number;
  /** The outline while shape keys change it; weighted artwork carries it in its contours instead. */
  readonly commands?: readonly PathCommand[];
}
/** Children back to front for this frame. `children` itself is returned when nothing moved. A moved layer passes
 * exactly that many authored positions, landing beyond the layer it ties with. */
export function drawOrder<T extends { readonly id: string }>(children: readonly T[], artwork: AnimationPreview['artwork']): readonly T[] {
  if (!children.some(child => artwork.get(child.id)?.order)) return children;
  return children.map((child, index) => { const shift = artwork.get(child.id)?.order ?? 0; return { child, index, shift }; })
    .sort((a, b) => a.index + a.shift - b.index - b.shift || Math.sign(a.shift) - Math.sign(b.shift) || a.index - b.index)
    .map(({ child }) => child);
}
export interface AnimationPreview {
  readonly time: number;
  readonly rig: RigState;
  readonly artwork: ReadonlyMap<string, PreviewArtwork>;
  /** Final artboard-space contours, also used by mesh overlays. */
  readonly weighted: ReadonlyMap<string, WeightedEvaluation>;
  /** Evaluated element-local contours; rendering needs no animation math. */
  readonly weightedLocal: ReadonlyMap<string, WeightedEvaluation>;
  /** Placed artboards by node ID, when there are any. */
  readonly components?: ReadonlyMap<string, ComponentFrame>;
}
interface Baseline {
  readonly matrix: Affine;
  readonly trs: Affine;
  readonly residual: Affine;
  readonly inverse: Affine;
}
interface IndexedNode {
  readonly node: SceneNode;
  readonly parent: string | null;
  readonly baseline: Baseline;
  /** Authored solid colors, to recognize a sampled color that changes nothing. */
  readonly fill: number | undefined;
  readonly stroke: number | undefined;
}
interface CompiledRest {
  readonly bones: ReadonlyMap<string, Baseline>;
  readonly nodes: readonly IndexedNode[];
  readonly clips: WeakMap<AnimationClip, ClipEvaluator>;
}
const compiled = new WeakMap<SvgScene, WeakMap<RigState['bones'], CompiledRest>>();
function baseline(matrix: Affine): Baseline {
  const { values, residual } = decomposeTransform(matrix);
  return { matrix, residual, inverse: inverse(matrix),
    trs: transform(values.x, values.y, values.rotation, values.scaleX, values.scaleY) };
}
function compileRest(scene: SvgScene, rig: RigState): CompiledRest {
  let rests = compiled.get(scene);
  if (!rests) { rests = new WeakMap(); compiled.set(scene, rests); }
  const cached = rests.get(rig.bones);
  if (cached) return cached;
  const nodes: IndexedNode[] = [];
  const visit = (node: SceneNode, parent: string | null): void => {
    nodes.push({ node, parent, baseline: baseline(node.transform), fill: solidColor(node.paint.fill)?.rgb, stroke: solidColor(node.paint.stroke)?.rgb });
    if (node.kind === 'group') for (const child of node.children) visit(child, node.id);
  };
  visit(scene.root, null);
  const result = { nodes, clips: new WeakMap<AnimationClip, ClipEvaluator>(),
    bones: new Map(rig.bones.map(bone => [bone.id, baseline(bone.restLocal)])) };
  rests.set(rig.bones, result);
  return result;
}
function animatedMatrix(sample: Affine, rest: Baseline): Affine {
  // Reuse the exact authored matrix at baseline: QR roundoff must not cause drift,
  // including when only opacity is tracked or the original matrix contains shear.
  return sample.every((value, index) => value === rest.trs[index])
    ? rest.matrix : multiply(sample, rest.residual);
}

/** Absolute local values of `clip` at `seconds`, before blending, overrides or deformation. */
export function sampleAnimation(scene: SvgScene, rig: RigState, clip: AnimationClip, seconds: number, loop = false, beforeKey = false): ClipValues {
  const rest = compileRest(scene, rig);
  let evaluator = rest.clips.get(clip);
  if (!evaluator) {
    evaluator = compileAnimation({ artboardId: scene.root.id, defaults: animationDefaults(scene, rig), clips: [clip] })[0]!;
    rest.clips.set(clip, evaluator);
  }
  return evaluator.sample(seconds, loop, beforeKey);
}

/** Read-only shared preview of one clip; see `evaluateAnimationValues`. */
export function evaluateAnimationPreview(
  scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings,
  clip: AnimationClip, seconds: number, loop = false,
): AnimationPreview {
  return evaluateAnimationValues(scene, rig, bindings, weighted, sampleAnimation(scene, rig, clip, seconds, loop));
}

/** Shared frame from sampled (possibly blended/overridden) values. Absolute local TRS replaces rest TRS, preserving QR residuals.
 * Bone deformation is evaluated first. Artwork animation then applies its local delta
 * relative to the authored local matrix, transported through the bone-evaluated world.
 * Descendants inherit artwork deltas, but independently bound descendants never inherit
 * an ancestor's bone motion twice. Weighted samples receive the same artwork-only warp
 * after skinning, rather than cancelling animation through inverse DOM compensation. */
export function evaluateAnimationValues(
  scene: SvgScene, rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, values: ClipValues,
): AnimationPreview {
  const cache = compileRest(scene, rig);
  const matrixOf = (v: ClipValues['bones'][string] | undefined, label: string): Affine => {
    if (!v) throw new Error(`Missing animation values for ${label}`);
    return transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY);
  };
  // An unchanged color keeps the authored paint text, so untouched artwork renders exactly as imported.
  const sample = { time: values.time, artwork: Object.fromEntries(cache.nodes.map(({ node, fill, stroke }) => {
    const v = values.artwork[node.id], transform = matrixOf(v, node.id);
    return [node.id, { transform, opacity: v!.opacity, shape: (id: string) => v![`shape:${id}`] ?? 0, look: {
      ...(v!.fill === undefined || v!.fill === fill ? {} : { fill: recolor(node.paint.fill!, v!.fill) }),
      ...(v!.stroke === undefined || v!.stroke === stroke ? {} : { stroke: recolor(node.paint.stroke!, v!.stroke) }),
      ...(v!.order ? { order: v!.order } : {}) } }];
  })) };
  const pose: Record<string, Affine> = Object.create(null);
  const ikMix: Record<string, number> = Object.create(null);
  for (const [id, rest] of cache.bones) {
    const bone = values.bones[id];
    pose[id] = animatedMatrix(matrixOf(bone, id), rest);
    if (bone!.ikMix !== undefined) ikMix[id] = bone!.ikMix;
  }
  const evaluatedRig: RigState = Object.freeze({ bones: rig.bones, pose: Object.freeze(pose), ikMix: Object.freeze(ikMix) });
  const base = evaluateRigid(scene, evaluatedRig, bindings, 'pose');
  const artwork = new Map<string, PreviewArtwork>();
  const warps = new Map<string, Affine>();
  const weightedFrames = new Map<string, WeightedEvaluation>();
  const weightedLocal = new Map<string, WeightedEvaluation>();
  for (const { node, parent, baseline: rest } of cache.nodes) {
    const values = sample.artwork[node.id]!;
    const local = animatedMatrix(values.transform, rest);
    const inherited = parent === null ? IDENTITY : warps.get(parent)!;
    const baseWorld = base.world(node.id);
    const changed = local !== rest.matrix;
    const warp = changed ? multiply(multiply(multiply(inherited, baseWorld),
      multiply(rest.inverse, local)), inverse(baseWorld)) : inherited;
    const world = warp === IDENTITY ? baseWorld : multiply(warp, baseWorld);
    const parentWorld = parent === null ? IDENTITY : artwork.get(parent)!.world;
    // Unbound nodes retain their exact evaluated local; only rigid attachments need
    // conversion through the animated parent to remove inherited bone transforms.
    const evaluatedLocal = bindings.has(node.id)
      ? multiply(inverse(parentWorld), world) : local;
    const binding = weighted.get(node.id);
    const shapes = node.kind === 'path' ? node.shapes?.map(shape => values.shape(shape.id)) : undefined, shaped = shapes?.some(weight => weight);
    artwork.set(node.id, { transform: evaluatedLocal, world, opacity: values.opacity, ...values.look,
      ...(shaped && !binding ? { commands: blendShapes(node as PathNode, shapes!) } : {}) });
    warps.set(node.id, warp);
    if (binding) {
      if (bindings.has(node.id)) throw new Error(`Invalid weighted artwork layer: ${node.id}`);
      const source = shaped ? shapeWeighted(binding, node as PathNode, () => evaluateRigid(scene, rig, bindings, 'setup').world(node.id), shapes!) : binding;
      const skinned = evaluateWeighted(source, evaluatedRig, 'pose');
      weightedFrames.set(node.id, transformWeightedEvaluation(skinned, warp));
      weightedLocal.set(node.id, transformWeightedEvaluation(skinned, inverse(baseWorld)));
    }
  }
  for (const id of weighted.keys()) {
    if (!weightedFrames.has(id)) throw new Error(`Unknown weighted artwork layer: ${id}`);
  }
  return { time: sample.time, rig: evaluatedRig, artwork, weighted: weightedFrames, weightedLocal };
}
