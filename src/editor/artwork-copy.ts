import type { AnimationClip } from '../animation/clips.ts';
import { IDENTITY, inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import type { RigidBindings } from '../rig/binding.ts';
import type { WeightedBindings } from '../rig/weighted.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';

/** Copied layers with the immutable document state they came from, so they can return complete after a deletion. */
export interface ArtworkCopy {
  readonly document: object;
  readonly ids: readonly string[];
  readonly name: string;
  readonly scene: SvgScene;
  readonly rig: RigState;
  readonly bindings: RigidBindings;
  readonly weightedBindings: WeightedBindings;
  readonly clips: readonly AnimationClip[];
}

export function changesCompositing(node: SceneNode): boolean {
  return node.opacity !== 1 || !node.visible || node.clipPath !== null;
}

/** Clip and gradient definitions the given layers refer to. */
export function usedDefinitions(scene: SvgScene, nodes: readonly SceneNode[]): Pick<SvgScene, 'clipPaths'> & { linearGradients: NonNullable<SvgScene['linearGradients']> } {
  const clips = new Set<string>(), paints = new Set<string>();
  const collect = (node: SceneNode): void => {
    if (node.clipPath !== null) clips.add(node.clipPath);
    for (const paint of [node.paint.fill, node.paint.stroke]) if (paint?.startsWith('url(#')) paints.add(paint.slice(5, -1));
    if (node.kind === 'group') node.children.forEach(collect);
  };
  nodes.forEach(collect);
  return { clipPaths: scene.clipPaths.filter(clip => clips.has(clip.id)),
    linearGradients: (scene.linearGradients ?? []).filter(gradient => paints.has(gradient.id)) };
}

function neutral(matrix: Affine): boolean {
  return matrix.every((value, index) => Math.abs(value - IDENTITY[index]!) < 1e-9);
}

/** The layers in artboard coordinates, for an artboard whose root is placed by `target`. Ancestors that fade, clip or
 * hide them are kept so they look the same. Keys are relative to the parent, so a layer with transform keys keeps its
 * parent's placement as a plain group instead of having it folded into its own transform. */
export function copiedScene(copy: ArtworkCopy, target: Affine): SvgScene {
  const chosen = new Set(copy.ids);
  const keyed = new Set(copy.clips.flatMap(clip => clip.tracks.flatMap(track => track.target === 'artwork' && track.property !== 'opacity' ? [track.id] : [])));
  const pick = (node: SceneNode): SceneNode[] => {
    if (chosen.has(node.id)) return [node];
    if (node.kind !== 'group') return [];
    const children = node.children.flatMap(pick);
    if (!children.length) return [];
    if (changesCompositing(node)) return [{ ...node, children }];
    const placement = node === copy.scene.root ? multiply(inverse(target), node.transform) : node.transform;
    return children.map(child => chosen.has(child.id) && keyed.has(child.id) && !neutral(placement)
      ? { ...node, id: `${child.id}-placement`, sourceId: null, name: child.name, locked: false, children: [child] }
      : { ...child, transform: multiply(node.transform, child.transform) });
  };
  const children = pick(copy.scene.root);
  return { ...copy.scene, ...usedDefinitions(copy.scene, children),
    root: { ...copy.scene.root, id: 'copied', sourceId: null, transform: IDENTITY, opacity: 1, visible: true, locked: false, clipPath: null, children } };
}
