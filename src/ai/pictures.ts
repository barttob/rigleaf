import { bakePosterSvg } from '../export/bake.ts';
import { transformPoint } from '../math/affine.ts';
import type { Point } from '../math/affine.ts';
import type { ProjectArtboard, ProjectDocument, ProjectFile } from '../project/types.ts';
import { evaluateRig } from '../rig/authoring.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from '../runtime/asset.ts';
import type { RuntimeAsset } from '../runtime/asset.ts';
import type { GroupNode, SceneNode } from '../scene/types.ts';
import { round, SceneMap } from './layers.ts';

export function escapeXml(text: string): string { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
export function activeBoard(project: ProjectFile): ProjectArtboard { return project.artboards.find(board => board.id === project.activeArtboardId)!; }

/** Only the drawing: no clips and no state machine. Placed artboards lose their connections to its inputs along with it. */
function drawingOnly({ stateMachine: _, ...document }: ProjectDocument): ProjectDocument {
  const disconnect = (node: SceneNode): SceneNode => node.kind === 'path' ? node
    : node.component?.states ? { ...node, component: { ...node.component, states: { links: [] } } } : { ...node, children: node.children.map(disconnect) };
  return { ...document, clips: [], scene: { ...document.scene, root: disconnect(document.scene.root) as GroupNode } };
}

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
  return compileRuntimeAsset({ ...project, artboards: project.artboards.filter(item => needed.has(item.id))
    .map(item => rest && item.id === project.activeArtboardId ? { ...item, document: drawingOnly(item.document) } : item) });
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
/** Clips that carry artwork out of the picture, where players and exports cut it off. Parts drawn outside count from there. */
export function framingWarnings(project: ProjectFile, clipIds: readonly string[]): readonly string[] {
  const { id, document: { scene, rig, bindings, clips } } = activeBoard(project), asset = boardAsset(project), map = new SceneMap(scene, rig, bindings), { width, height } = scene;
  const path = (id: string): readonly string[] => { const result: string[] = []; for (let at: string | null = id; at !== null; at = map.parents.get(at)!) result.push(at); return result; };
  // Only points on the outline: control points may lie outside a shape that is still in the picture.
  const shapes = map.leaves(scene.root).flatMap(node => {
    const ancestors = path(node.id);
    return node.kind === 'path' && map.visible(node.id) && ancestors.every(id => map.nodes.get(id)!.clipPath === null)
      ? [{ id: node.id, ancestors, points: node.commands.flatMap(command => command.type === 'Z' ? [] : [{ x: command.x, y: command.y }]) }] : [];
  });
  /** Per shape, how far it reaches past the top, bottom, left and right edge, as a share of the picture. */
  const reach = (clip: string | null, time: number): readonly (readonly number[])[] => {
    const { artwork, weighted } = evaluateRuntimeClip(asset, id, clip, time);
    return shapes.map(shape => {
      const past = [0, 0, 0, 0];
      if (shape.ancestors.reduce((opacity, id) => opacity * artwork.get(id)!.opacity, 1) < 0.02) return past;
      const world = artwork.get(shape.id)!.world, bent = weighted.get(shape.id)?.parts.flatMap(part => part.contours.flat());
      for (const point of bent ?? shape.points) {
        const { x, y } = bent ? point : transformPoint(world, point);
        [-y / height, y / height - 1, -x / width, x / width - 1].forEach((value, side) => { past[side] = Math.max(past[side]!, value); });
      }
      return past;
    });
  };
  const rest = reach(null, 0);
  return clipIds.flatMap(clipId => {
    const clip = clips.find(item => item.id === clipId)!, steps = Math.min(240, Math.max(1, Math.ceil(clip.duration * 24)));
    const times = [...new Set([...Array.from({ length: steps + 1 }, (_, i) => clip.duration * i / steps), ...clip.tracks.flatMap(track => track.keys.map(key => key.time))])].sort((a, b) => a - b);
    const worst = [0, 0, 0, 0];
    let from = -1, to = -1;
    for (const time of times) {
      let out = false;
      reach(clipId, time).forEach((past, shape) => past.forEach((value, side) => {
        const extra = value - rest[shape]![side]!;
        if (extra <= 0.01) return;
        out = true; worst[side] = Math.max(worst[side]!, extra);
      }));
      if (out) { if (from < 0) from = time; to = time; }
    }
    if (from < 0) return [];
    const sides = ['top', 'bottom', 'left', 'right'].flatMap((name, side) => worst[side] ? [`${name} by up to ${Math.ceil(worst[side]! * 100)}%`] : []);
    return [`Clip "${clip.name}" leaves the picture between ${round(from, 2)} s and ${round(to, 2)} s and is cut off there: ${sides.join(', ')} of the picture's size.`];
  });
}
/** One picture per visible shape with everything else faded: unnamed paths are otherwise impossible to tell apart. */
export function layerPictures(project: ProjectFile, limit = Infinity): readonly { readonly label: string; readonly svg: string }[] {
  const board = activeBoard(project), document = drawingOnly(board.document), map = new SceneMap(document.scene, document.rig, document.bindings);
  const focus = (node: SceneNode, id: string): SceneNode => node.kind === 'group' && !node.component
    ? { ...node, children: node.children.map(child => focus(child, id)) } : node.id === id ? node : { ...node, opacity: node.opacity * 0.08 };
  return map.leaves(document.scene.root).filter(node => map.visible(node.id)).slice(0, limit).map(leaf => {
    const root = focus(document.scene.root, leaf.id) as GroupNode;
    const next = { ...board, document: { ...document, scene: { ...document.scene, root }, bindings: [], weightedBindings: [] } };
    return { label: map.ref(leaf.id), svg: poster({ ...project, artboards: project.artboards.map(item => item === board ? next : item) }) };
  });
}
