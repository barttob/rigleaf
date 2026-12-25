import { bakePosterSvg } from '../export/bake.ts';
import type { Point } from '../math/affine.ts';
import type { ProjectArtboard, ProjectFile } from '../project/types.ts';
import { evaluateRig } from '../rig/authoring.ts';
import { compileRuntimeAsset } from '../runtime/asset.ts';
import type { RuntimeAsset } from '../runtime/asset.ts';
import type { GroupNode, SceneNode } from '../scene/types.ts';
import { round, SceneMap } from './layers.ts';

export function escapeXml(text: string): string { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
export function activeBoard(project: ProjectFile): ProjectArtboard { return project.artboards.find(board => board.id === project.activeArtboardId)!; }

/** The active artboard and the artboards placed in it. `rest` leaves out its own clips and state machine, so players hold the drawing. */
export function boardAsset(project: ProjectFile, rest = false): RuntimeAsset {
  const needed = new Set<string>();
  const board = (id: string): void => {
    if (needed.has(id)) return;
    needed.add(id);
    visit(project.artboards.find(item => item.id === id)!.document.scene.root);
  };
  const visit = (node: SceneNode): void => {
    if (node.kind !== 'group') return;
    if (node.component) board(node.component.artboardId);
    node.children.forEach(visit);
  };
  board(project.activeArtboardId);
  return compileRuntimeAsset({ ...project, artboards: project.artboards.filter(item => needed.has(item.id)).map(item => {
    if (!rest || item.id !== project.activeArtboardId) return item;
    const { stateMachine: _, ...document } = item.document;
    return { ...item, document: { ...document, clips: [] } };
  }) });
}
export function poster(project: ProjectFile, clip: string | null = null, time = 0): string {
  return bakePosterSvg(boardAsset(project), { artboard: project.activeArtboardId, clip, time });
}
export function overlaySvg(board: ProjectArtboard, content: string): string {
  const { width, height } = board.document.scene;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${content}</svg>`;
}
/** Coordinate grid in the units recipes use. */
export function grid(board: ProjectArtboard): string {
  const { scene, rig, bindings } = board.document, { width, height, viewBox } = scene, map = new SceneMap(scene, rig, bindings), size = Math.max(width, height) / 70;
  const raw = Math.max(viewBox.width, viewBox.height) / 20, power = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map(n => n * power).find(n => n >= raw)!;
  const line = (a: Point, b: Point, label: string): string => {
    const p = map.toArtboard(a), q = map.toArtboard(b);
    return `<path d="M${p.x} ${p.y}L${q.x} ${q.y}" stroke="#0050ff" stroke-opacity=".45" stroke-width="${size / 9}"/><text x="${p.x + size / 4}" y="${p.y + size}" font-size="${size}" font-family="sans-serif" fill="#0030c0" stroke="#fff" stroke-width="${size / 5}" paint-order="stroke">${label}</text>`;
  };
  const { minX, minY } = viewBox, maxX = minX + viewBox.width, maxY = minY + viewBox.height;
  let result = '';
  for (let x = Math.ceil(minX / step) * step; x <= maxX; x += step) result += line({ x, y: minY }, { x, y: maxY }, String(round(x, 6)));
  for (let y = Math.ceil(minY / step) * step; y <= maxY; y += step) result += line({ x: minX, y }, { x: maxX, y }, String(round(y, 6)));
  return result;
}
export function skeleton(board: ProjectArtboard): string {
  const { rig, scene: { width, height } } = board.document, size = Math.max(width, height) / 90;
  const targets = new Set(rig.bones.flatMap(bone => bone.ik ? [bone.ik.targetId] : []));
  return evaluateRig(rig, 'setup').map(({ id, start, end, name }) => targets.has(id)
    // Targets lie on the limb's tip, so they are drawn as a cross-hair with the name below the joint.
    ? `<circle cx="${start.x}" cy="${start.y}" r="${size}" fill="none" stroke="#fff" stroke-width="${size * .5}"/><circle cx="${start.x}" cy="${start.y}" r="${size}" fill="none" stroke="#0a7d32" stroke-width="${size * .3}"/>`
      + `<text x="${start.x}" y="${start.y + size * 2.6}" text-anchor="middle" font-size="${size * 1.3}" font-family="sans-serif" fill="#065c24" stroke="#fff" stroke-width="${size * .3}" paint-order="stroke">${escapeXml(name)}</text>`
    : `<path d="M${start.x} ${start.y}L${end.x} ${end.y}" stroke="#fff" stroke-width="${size * .7}" stroke-linecap="round"/><path d="M${start.x} ${start.y}L${end.x} ${end.y}" stroke="#d6006c" stroke-width="${size * .35}" stroke-linecap="round"/>`
    + `<circle cx="${start.x}" cy="${start.y}" r="${size * .5}" fill="#fff" stroke="#d6006c" stroke-width="${size * .25}"/>`
    + `<text x="${(start.x + end.x) / 2 + size * .6}" y="${(start.y + end.y) / 2}" font-size="${size * 1.3}" font-family="sans-serif" fill="#8a0045" stroke="#fff" stroke-width="${size * .3}" paint-order="stroke">${escapeXml(name)}</text>`).join('');
}
/** One picture per visible shape with everything else faded: unnamed paths are otherwise impossible to tell apart. */
export function layerPictures(project: ProjectFile, limit = Infinity): readonly { readonly label: string; readonly svg: string }[] {
  const board = activeBoard(project), { document } = board, map = new SceneMap(document.scene, document.rig, document.bindings);
  const focus = (node: SceneNode, id: string): SceneNode => node.kind === 'group'
    ? { ...node, children: node.children.map(child => focus(child, id)) } : node.id === id ? node : { ...node, opacity: node.opacity * 0.08 };
  const { stateMachine: _, ...rest } = document;
  return map.leaves(document.scene.root).filter(node => map.visible(node.id)).slice(0, limit).map(leaf => {
    const root = focus(document.scene.root, leaf.id) as GroupNode;
    const next = { ...board, document: { ...rest, scene: { ...document.scene, root }, bindings: [], weightedBindings: [], clips: [] } };
    return { label: map.ref(leaf.id), svg: poster({ ...project, artboards: project.artboards.map(item => item === board ? next : item) }) };
  });
}
