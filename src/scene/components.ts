import type { AnimationClip } from '../animation/clips.ts';
import type { ComponentInstance } from './types.ts';

/** What the rules below need of an editable or runtime scene node. */
export interface ComponentTree {
  readonly id: string;
  readonly name: string;
  readonly component?: ComponentInstance;
  readonly children?: readonly ComponentTree[];
}
export interface ComponentUse { readonly node: ComponentTree; readonly component: ComponentInstance }
export interface ComponentBoard { readonly id: string; readonly name: string; readonly scene: { readonly root: ComponentTree }; readonly clips: readonly AnimationClip[] }

export const COMPONENT_LIMITS = Object.freeze({ depth: 8, expanded: 1000, speed: 100, start: 86_400 });

const uses = new WeakMap<ComponentTree, readonly ComponentUse[]>();
/** Artboards placed directly in a scene, in drawing order. */
export function componentsIn(root: ComponentTree): readonly ComponentUse[] {
  let found = uses.get(root);
  if (!found) {
    const visit = (node: ComponentTree): readonly ComponentUse[] => node.component ? [{ node, component: node.component }] : (node.children ?? []).flatMap(visit);
    uses.set(root, found = visit(root));
  }
  return found;
}

/** Every reference must exist and no artboard may end up inside itself. Throws in words for the person editing. */
export function validateComponents(boards: readonly ComponentBoard[]): void {
  const byId = new Map(boards.map(board => [board.id, board])), measured = new Map<string, { readonly size: number; readonly depth: number }>();
  const measure = (board: ComponentBoard, inside: readonly ComponentBoard[]): { readonly size: number; readonly depth: number } => {
    const known = measured.get(board.id);
    if (known) return known;
    if (inside.includes(board)) throw new Error(`An artboard cannot contain itself: ${[...inside.slice(inside.indexOf(board)), board].map(item => `“${item.name}”`).join(' → ')}`);
    let size = 0, depth = 0;
    for (const { node, component } of componentsIn(board.scene.root)) {
      const target = byId.get(component.artboardId);
      if (!target) throw new Error(`“${node.name}” in “${board.name}” shows an artboard that does not exist`);
      const nested = measure(target, [...inside, board]);
      if (component.clip !== null && !target.clips.some(clip => clip.id === component.clip)) {
        throw new Error(`“${node.name}” in “${board.name}” plays a clip that “${target.name}” does not have. Choose another clip for it first`);
      }
      size += 1 + nested.size;
      depth = Math.max(depth, 1 + nested.depth);
    }
    if (size > COMPONENT_LIMITS.expanded) throw new Error(`“${board.name}” contains more than ${COMPONENT_LIMITS.expanded} placed artboards, counting those inside them`);
    if (depth > COMPONENT_LIMITS.depth) throw new Error(`“${board.name}” nests artboards more than ${COMPONENT_LIMITS.depth} levels deep`);
    const result = { size, depth };
    measured.set(board.id, result);
    return result;
  };
  for (const board of boards) measure(board, []);
}
