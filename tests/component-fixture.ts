import { armProject } from '../scripts/arm-asset.ts';
import type { AnimationClip } from '../src/animation/clips.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, transform, type Affine } from '../src/math/affine.ts';
import { defaultEditor } from '../src/editor/workspace.ts';
import { EMPTY_RIG } from '../src/rig/authoring.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';
import type { ComponentInstance, GroupNode, SceneNode } from '../src/scene/types.ts';

const root = armProject().artboards[0]!.document.scene.root;
export function placed(id: string, at: Affine, component: Partial<ComponentInstance> & { readonly artboardId: string }): GroupNode {
  return { ...root, id, name: id, transform: at, children: [], component: { clip: null, loop: true, speed: 1, start: 0, ...component } };
}
export function shape(id: string, data: string): SceneNode {
  return { id, sourceId: null, name: id, kind: 'path', sourceKind: 'path', transform: IDENTITY, opacity: 1, visible: true, locked: false,
    paint: { ...root.paint, fill: '#c02020' }, clipPath: null, commands: parsePath(data) };
}
export function board(id: string, name: string, size: readonly [number, number], children: readonly SceneNode[], clips: readonly AnimationClip[] = []): ProjectArtboard {
  const [width, height] = size;
  return { id, name, source: { filename: `${name}.svg`, originalSource: '<svg/>' }, editor: { ...defaultEditor(), expanded: ['root'] }, document: {
    scene: { width, height, viewBox: { minX: 0, minY: 0, width, height }, preserveAspectRatio: 'xMidYMid meet', title: '', description: '', clipPaths: [], linearGradients: [],
      root: { ...root, id: 'root', children } },
    rig: EMPTY_RIG, bindings: [], weightedBindings: [], clips, ids: { nextNode: 1, nextBone: 1, nextClip: 1, usedNodeIds: ['root', ...children.map(node => node.id)] } } };
}
export function projectOf(...boards: readonly ProjectArtboard[]): ProjectFile {
  return { ...armProject(), name: 'Car', activeArtboardId: boards.at(-1)!.id, nextArtboard: 20, artboards: boards };
}

export const SLIDE: AnimationClip = { id: 'slide', name: 'Slide', duration: 1, tracks: [{ target: 'artwork', id: 'dot', property: 'x', keys: [{ time: 0, value: 0 }, { time: 1, value: 80 }] }] };
/** A dot sliding right once a second, and a shape that mostly lies outside the artboard. */
export const wheel = (clips: readonly AnimationClip[] = [SLIDE]): ProjectArtboard =>
  board('artboard-1', 'Wheel', [100, 100], [shape('dot', 'M0 0 H20 V20 H0 Z'), shape('spill', 'M90 60 H200 V80 H90 Z')], clips);
/** Two wheels: one looping in a layer that moves itself, one starting halfway at double speed and stopping. */
export function car(): ProjectFile {
  return projectOf(wheel(), board('artboard-2', 'Car', [320, 240], [
    placed('front', transform(10, 10), { artboardId: 'artboard-1', clip: 'slide' }),
    placed('back', transform(10, 130), { artboardId: 'artboard-1', clip: 'slide', loop: false, speed: 2, start: 0.5 }),
  ], [{ id: 'drive', name: 'Drive', duration: 2.5, tracks: [{ target: 'artwork', id: 'front', property: 'x', keys: [{ time: 0, value: 10 }, { time: 2.5, value: 110 }] }] }]));
}
/** Left edges of both dots in the car. */
export const dots = (time: number): readonly [number, number] => [10 + 40 * time + 80 * (time % 1), 10 + 80 * Math.min(1, 0.5 + 2 * time)];
