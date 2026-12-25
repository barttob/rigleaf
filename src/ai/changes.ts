import { mapGraphs } from '../animation/state-machine.ts';
import { ArtworkDocument } from '../editor/document.ts';
import { inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import { decodeProject, encodeProject } from '../project/codec.ts';
import type { ProjectDocument, ProjectFile } from '../project/types.ts';
import { recolor, solidColor } from '../scene/color.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgImportResult } from '../scene/types.ts';
import { applyAnimation } from './animation-recipe.ts';
import { list, message, number, pair, record, SceneMap, text } from './layers.ts';
import { activeBoard, framingWarnings } from './pictures.ts';
import { buildRig } from './rig-recipe.ts';

/** The importer needs a browser DOM, so callers pass it in. */
export type ImportSvg = (source: string) => SvgImportResult;
export interface AppliedChange {
  readonly project: ProjectFile;
  readonly label: string;
  /** Why the change was refused; the project is then the one passed in. */
  readonly problem: string | null;
  readonly warnings: readonly string[];
  /** The clip this change wrote. */
  readonly clipId: string | null;
}
interface Outcome { readonly project: ProjectFile; readonly warnings?: readonly string[]; readonly clipId?: string }
type Fields = Record<string, unknown>;

function mapNodes(node: SceneNode, change: (node: SceneNode) => SceneNode): SceneNode {
  if (node.kind === 'path') return change(node);
  const children = node.children.map(child => mapNodes(child, change));
  return change(children.some((child, i) => child !== node.children[i]) ? { ...node, children } : node);
}
/** Put a new document on the active artboard. The codec is the judge of whether the result can be saved. */
function withDocument(project: ProjectFile, document: ProjectDocument): ProjectFile {
  const board = activeBoard(project), groups = new Set<string>(), { editor } = board;
  mapNodes(document.scene.root, node => { if (node.kind === 'group') groups.add(node.id); return node; });
  const clipId = document.clips.some(clip => clip.id === editor.timeline.clipId) ? editor.timeline.clipId : document.clips[0]?.id ?? null;
  const next = { ...board, document, editor: { ...editor, selection: [], boneSelection: null, expanded: editor.expanded.filter(id => groups.has(id)),
    timeline: { ...editor.timeline, clipId, ...(clipId === editor.timeline.clipId ? {} : { seconds: 0 }) } } };
  return decodeProject(encodeProject({ ...project, artboards: project.artboards.map(item => item === board ? next : item) }));
}
/** Run the editor's own commands, which keep rig, weights and clips consistent. */
function command(project: ProjectFile, run: (doc: ArtworkDocument, map: SceneMap) => void): ProjectDocument {
  const board = activeBoard(project), { scene, rig, bindings } = board.document;
  const doc = ArtworkDocument.fromProject({ ...board, editor: { ...board.editor, mode: 'setup', selection: [], boneSelection: null } });
  run(doc, new SceneMap(scene, rig, bindings));
  return doc.projectState();
}
function layers(map: SceneMap, value: unknown, at: string): readonly SceneNode[] {
  const nodes = [...new Set(list(value, at).map((ref, i) => map.layer(text(ref, `${at}[${i}]`))))];
  if (!nodes.length) throw new Error(`${at}: list at least one layer`);
  for (const node of nodes) if (map.parents.get(node.id) === null) throw new Error(`${at}: "${map.ref(node.id)}" is the whole drawing; list the layers inside it`);
  return nodes;
}
function requireUnlocked(map: SceneMap, node: SceneNode): void {
  for (let id: string | null = node.id; id !== null; id = map.parents.get(id)!) if (map.nodes.get(id)!.locked) throw new Error(`Layer "${map.ref(node.id)}" is locked in the editor`);
}
function paint(value: unknown, at: string): string | null {
  const color = text(value, at).trim();
  if (color.toLowerCase() === 'none') return null;
  if (!solidColor(color)) throw new Error(`${at}: expected "none" or a solid CSS color such as "#3a86ff"`);
  return color;
}
/** Change paint of paths. Bending artwork was sampled from its outline, so it can only be recolored. */
function repaint(project: ProjectFile, map: SceneMap, targets: ReadonlySet<string>, change: (node: PathNode) => PaintStyle, other = (node: SceneNode): SceneNode => node): ProjectFile {
  const { document } = activeBoard(project), bending = new Set(document.weightedBindings.map(binding => binding.nodeId));
  const root = mapNodes(document.scene.root, node => {
    const next = other(node);
    if (next.kind !== 'path' || !targets.has(node.id)) return next;
    const before = next.paint, after = change(next);
    const kind = (value: string | null): string => value === null ? 'none' : value.startsWith('url(') ? value : 'solid';
    if (bending.has(node.id) && (kind(before.fill) !== kind(after.fill) || kind(before.stroke) !== kind(after.stroke) || before.strokeWidth !== after.strokeWidth)) {
      throw new Error(`Layer "${map.ref(node.id)}" bends with bones, so only its existing solid colors can change`);
    }
    return { ...next, paint: after };
  }) as GroupNode;
  return withDocument(project, { ...document, scene: { ...document.scene, root } });
}

function style(project: ProjectFile, value: Fields): Outcome {
  const fields = record(value, 'style', ['do', 'layers', 'fill', 'stroke', 'strokeWidth', 'opacity', 'visible']);
  const { scene, rig, bindings } = activeBoard(project).document, map = new SceneMap(scene, rig, bindings), nodes = layers(map, fields.layers, 'style.layers');
  nodes.forEach(node => requireUnlocked(map, node));
  const fill = fields.fill === undefined ? undefined : paint(fields.fill, 'style.fill'), stroke = fields.stroke === undefined ? undefined : paint(fields.stroke, 'style.stroke');
  const strokeWidth = fields.strokeWidth === undefined ? undefined : number(fields.strokeWidth, 'style.strokeWidth');
  const opacity = fields.opacity === undefined ? undefined : number(fields.opacity, 'style.opacity'), { visible } = fields;
  if (strokeWidth !== undefined && strokeWidth < 0) throw new Error('style.strokeWidth: must not be negative');
  if (visible !== undefined && typeof visible !== 'boolean') throw new Error('style.visible: expected true or false');
  if ([fill, stroke, strokeWidth, opacity, visible].every(item => item === undefined)) throw new Error('style: set fill, stroke, strokeWidth, opacity or visible');
  const named = new Set(nodes.map(node => node.id)), targets = new Set(nodes.flatMap(node => map.leaves(node)).map(node => node.id));
  return { project: repaint(project, map, targets, ({ id, paint: old }) => ({ ...old,
    // Painting a group keeps its unfilled outlines unfilled; a path named on its own gets exactly what was asked.
    ...(fill !== undefined && (named.has(id) || old.fill !== null) ? { fill } : {}),
    ...(stroke !== undefined && (named.has(id) || old.stroke !== null) ? { stroke } : {}),
    ...(strokeWidth !== undefined ? { strokeWidth } : {}) }),
  node => named.has(node.id) ? { ...node, ...(opacity !== undefined ? { opacity } : {}), ...(visible !== undefined ? { visible } : {}) } : node) };
}
function recolorAll(project: ProjectFile, value: Fields): Outcome {
  const fields = record(value, 'recolor', ['do', 'from', 'to', 'layers']), { document } = activeBoard(project);
  const map = new SceneMap(document.scene, document.rig, document.bindings);
  const from = solidColor(text(fields.from, 'recolor.from')), to = solidColor(text(fields.to, 'recolor.to'));
  if (!from || !to) throw new Error('recolor: from and to must be solid CSS colors');
  const nodes = fields.layers === undefined ? [document.scene.root] : layers(map, fields.layers, 'recolor.layers');
  const uses = (color: string | null): color is string => solidColor(color)?.rgb === from.rgb;
  const targets = nodes.flatMap(node => map.leaves(node)).filter(node => uses(node.paint.fill) || uses(node.paint.stroke));
  if (!targets.length) throw new Error(`recolor: no layer uses ${fields.from}`);
  targets.forEach(node => requireUnlocked(map, node));
  return { project: repaint(project, map, new Set(targets.map(node => node.id)), ({ paint: old }) => ({ ...old,
    ...(uses(old.fill) ? { fill: recolor(old.fill, to.rgb) } : {}), ...(uses(old.stroke) ? { stroke: recolor(old.stroke, to.rgb) } : {}) })) };
}
function transformLayers(project: ProjectFile, value: Fields): Outcome {
  const fields = record(value, 'transform', ['do', 'layers', 'move', 'rotate', 'scale', 'pivot']);
  return { project: withDocument(project, command(project, (doc, map) => {
    const nodes = layers(map, fields.layers, 'transform.layers');
    const move = fields.move === undefined ? { x: 0, y: 0 } : pair(fields.move, 'transform.move');
    const angle = (fields.rotate === undefined ? 0 : number(fields.rotate, 'transform.rotate')) * Math.PI / 180;
    const scale = typeof fields.scale === 'number' ? { x: number(fields.scale, 'transform.scale'), y: fields.scale }
      : fields.scale === undefined ? { x: 1, y: 1 } : pair(fields.scale, 'transform.scale');
    if (!scale.x || !scale.y) throw new Error('transform.scale: must not be 0');
    let pivot = fields.pivot === undefined ? null : pair(fields.pivot, 'transform.pivot');
    if (!pivot) {
      const boxes = nodes.flatMap(node => map.bounds(node) ?? []);
      if (!boxes.length) throw new Error('transform: these layers have no shapes');
      const left = Math.min(...boxes.map(box => box.x)), top = Math.min(...boxes.map(box => box.y));
      pivot = { x: (left + Math.max(...boxes.map(box => box.x + box.width))) / 2, y: (top + Math.max(...boxes.map(box => box.y + box.height))) / 2 };
    }
    const cos = Math.cos(angle), sin = Math.sin(angle), linear: Affine = [cos * scale.x, sin * scale.x, -sin * scale.y, cos * scale.y, 0, 0];
    const delta = multiply([1, 0, 0, 1, pivot.x + move.x, pivot.y + move.y], multiply(linear, [1, 0, 0, 1, -pivot.x, -pivot.y]));
    doc.select(nodes.map(node => node.id));
    // Recipe units → artboard units; a whole character takes its skeleton along.
    doc.transform(multiply(map.root, multiply(delta, inverse(map.root))), 'Transform artwork', true);
  })) };
}
function order(project: ProjectFile, value: Fields): Outcome {
  const fields = record(value, 'order', ['do', 'layers', 'to', 'above', 'below']);
  if ([fields.to, fields.above, fields.below].filter(item => item !== undefined).length !== 1) throw new Error('order: set exactly one of to, above or below');
  return { project: withDocument(project, command(project, (doc, map) => {
    const nodes = layers(map, fields.layers, 'order.layers'), { to } = fields;
    doc.select(nodes.map(node => node.id));
    if (to === undefined) doc.moveBeside(nodes[0]!.id, map.layer(text(fields.above ?? fields.below, 'order')).id, fields.above !== undefined);
    else if (to === 'front' || to === 'back' || to === 'forward' || to === 'backward') doc.reorder(to);
    else throw new Error('order.to: expected front, back, forward or backward');
  })) };
}
function add(project: ProjectFile, value: Fields, importSvg: ImportSvg): Outcome {
  const fields = record(value, 'add', ['do', 'name', 'svg', 'above', 'below', 'bone']), name = text(fields.name, 'add.name');
  if (fields.above !== undefined && fields.below !== undefined) throw new Error('add: set above or below, not both');
  const { viewBox } = activeBoard(project).document.scene;
  const result = importSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox.minX} ${viewBox.minY} ${viewBox.width} ${viewBox.height}">${text(fields.svg, 'add.svg')}</svg>`);
  if (result.status === 'blocked') throw new Error(`add.svg: ${result.report.filter(issue => issue.severity === 'error').map(issue => `${issue.message} ${issue.suggestion}`).join(' ')}`);
  if (!result.scene.root.children.length) throw new Error('add.svg: contains no shapes');
  let id = '', anchor: string | null = null;
  const document = command(project, (doc, map) => {
    if ([...map.nodes.values()].some(node => node.sourceId === name || node.id === name)) throw new Error(`add.name: a layer is already named "${name}"`);
    if (fields.above !== undefined || fields.below !== undefined) anchor = layers(map, [fields.above ?? fields.below], 'add')[0]!.id;
    const bone = fields.bone === undefined || fields.bone === null ? null : map.bone(text(fields.bone, 'add.bone'));
    // The artboard's own root mapping puts the markup in the drawing's coordinates.
    doc.placeScene({ ...result.scene, root: { ...result.scene.root, sourceId: name, transform: doc.scene.root.transform } }, name);
    id = doc.selection[0]!;
    if (bone !== null) doc.bindRigid(bone);
  });
  if (anchor === null) return { project: withDocument(project, document) };
  const map = new SceneMap(document.scene, document.rig, document.bindings), parent = map.parents.get(anchor)!;
  const node = { ...map.nodes.get(id)!, transform: multiply(inverse(map.worlds.world(parent)), map.worlds.world(id)) };
  const root = mapNodes(document.scene.root, item => {
    if (item.kind !== 'group' || !item.children.some(child => child.id === id || child.id === anchor)) return item;
    return { ...item, children: item.children.flatMap(child => child.id === id ? [] : child.id !== anchor ? [child] : fields.above !== undefined ? [child, node] : [node, child]) };
  }) as GroupNode;
  return { project: withDocument(project, { ...document, scene: { ...document.scene, root } }) };
}
function rig(project: ProjectFile, value: Fields): Outcome {
  const { do: _, ...recipe } = value, board = activeBoard(project), { document } = board;
  const built = buildRig(document.scene, board.source, { ...recipe, name: board.name }), next = built.project.artboards[0]!.document;
  // Layer IDs are unchanged, so clips that never touch a bone still fit.
  const clips = document.clips.filter(clip => clip.tracks.every(track => track.target === 'artwork')), kept = new Set(clips.map(clip => clip.id));
  const lost = document.clips.filter(clip => !kept.has(clip.id)), { stateMachine } = document;
  return { warnings: [...document.rig.bones.length ? [`Replaces the current skeleton${lost.length ? ` and removes the clips made for it: ${lost.map(clip => clip.name).join(', ')}` : ''}.`] : [], ...built.warnings],
    project: withDocument(project, { ...next, clips, ids: { ...next.ids, nextNode: Math.max(next.ids.nextNode, document.ids.nextNode), nextClip: document.ids.nextClip },
      ...(stateMachine ? { stateMachine: mapGraphs(stateMachine, graph => ({ ...graph, states: graph.states.map(state => state.clip === null || kept.has(state.clip) ? state : { ...state, clip: null }) })) } : {}) }) };
}

const CHANGES: Readonly<Record<string, (project: ProjectFile, value: Fields, importSvg: ImportSvg) => Outcome>> = {
  style, recolor: recolorAll, transform: transformLayers, order, add, rig,
  rename: (project, value) => {
    const fields = record(value, 'rename', ['do', 'layer', 'name']);
    return { project: withDocument(project, command(project, (doc, map) => { doc.rename(map.layer(text(fields.layer, 'rename.layer')).id, text(fields.name, 'rename.name')); })) };
  },
  delete: (project, value) => {
    const fields = record(value, 'delete', ['do', 'layers']);
    return { project: withDocument(project, command(project, (doc, map) => { doc.select(layers(map, fields.layers, 'delete.layers').map(node => node.id)); doc.remove(); })) };
  },
  attach: (project, value) => {
    const fields = record(value, 'attach', ['do', 'layers', 'bone']);
    return { project: withDocument(project, command(project, (doc, map) => {
      doc.select(layers(map, fields.layers, 'attach.layers').map(node => node.id));
      if (fields.bone === null) doc.unbindRigid(); else doc.bindRigid(map.bone(text(fields.bone, 'attach.bone')));
    })) };
  },
  clip: (project, value) => {
    const { do: _, ...clip } = value, { project: next, clipIds, warnings } = applyAnimation(project, { clips: [clip] });
    return { project: next, warnings: [...warnings, ...framingWarnings(next, clipIds)], clipId: clipIds[0]! };
  },
};

/** What a change does, for the list the user picks from. Never throws: the change may be malformed. */
export function changeLabel(value: unknown): string {
  if (value === null || typeof value !== 'object') return 'Unreadable change';
  const fields = value as Fields, show = (item: unknown): string => typeof item === 'string' ? item : '?';
  const names = Array.isArray(fields.layers) ? fields.layers.map(show) : [], where = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  switch (fields.do) {
    case 'style': {
      const parts = [...['fill', 'stroke'].flatMap(key => fields[key] === undefined ? [] : [`${key} ${show(fields[key])}`]), ...fields.strokeWidth === undefined ? [] : [`stroke width ${fields.strokeWidth}`],
        ...fields.opacity === undefined ? [] : [`opacity ${fields.opacity}`], ...fields.visible === undefined ? [] : [fields.visible ? 'show' : 'hide']];
      return `Style ${where}: ${parts.join(', ')}`;
    }
    case 'recolor': return `Recolor ${show(fields.from)} → ${show(fields.to)}${where ? ` in ${where}` : ''}`;
    case 'transform': return `${['move', 'rotate', 'scale'].filter(key => fields[key] !== undefined).join(', ').replace(/^./, first => first.toUpperCase()) || 'Transform'} ${where}`;
    case 'order': return `Reorder ${where}`;
    case 'add': return `Add ${show(fields.name)}`;
    case 'delete': return `Delete ${where}`;
    case 'rename': return `Rename ${show(fields.layer)} to ${show(fields.name)}`;
    case 'attach': return fields.bone === null ? `Detach ${where}` : `Attach ${where} to ${show(fields.bone)}`;
    case 'rig': return `Skeleton with ${Array.isArray(fields.bones) ? fields.bones.length : 0} bones`;
    case 'clip': return `Clip “${show(fields.name)}”`;
    default: return `Unknown change ${show(fields.do)}`;
  }
}

/** Apply one change to the active artboard. Changes are independent of each other: a refused one leaves the project as it was. */
export function applyChange(project: ProjectFile, value: unknown, importSvg: ImportSvg): AppliedChange {
  const label = changeLabel(value);
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object with "do"');
    const fields = value as Fields, run = typeof fields.do === 'string' && Object.hasOwn(CHANGES, fields.do) ? CHANGES[fields.do]! : null;
    if (!run) throw new Error(`Unknown "do"; expected one of ${Object.keys(CHANGES).join(', ')}`);
    const { project: next, warnings = [], clipId = null } = run(project, fields, importSvg);
    return { project: next, label, problem: null, warnings, clipId };
  } catch (error) { return { project, label, problem: message(error), warnings: [], clipId: null }; }
}
