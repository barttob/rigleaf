import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { blendClipValues, type AnimationClip, type Track } from '../src/animation/clips.ts';
import { evaluateAnimationPreview } from '../src/animation/preview.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { bakeAnimatedSvg, bakeFidelity } from '../src/export/bake.ts';
import {
  curvedSegments, deleteAnchors, editablePaths, followBase, insertAnchor, matchingPosition, movePoints, outlineCommands, type EditablePath,
} from '../src/geometry/path-edit.ts';
import { blendShapes } from '../src/geometry/shape-keys.ts';
import { parsePath, pathData } from '../src/import/path.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, evaluateRuntimeClip, sampleRuntimeClip } from '../src/runtime/asset.ts';
import type { PathNode, ShapeKey } from '../src/scene/types.ts';

const shape = (id: string, data: string): ShapeKey => ({ id, name: id.toUpperCase(), commands: parsePath(data) });
function open(): ArtworkDocument {
  const doc = ArtworkDocument.fromProject(armProject().artboards[0]!);
  doc.setMode('setup');
  return doc;
}
const path = (doc: ArtworkDocument, id: string) => doc.nodes.get(id) as PathNode;
function save(doc: ArtworkDocument): ProjectFile {
  const file = armProject();
  return { ...file, artboards: [{ ...file.artboards[0]!, document: doc.projectState() }] };
}
const weight = (id: string, property: `shape:${string}`, ...values: readonly number[]): Track =>
  ({ target: 'artwork', id, property, keys: values.map((value, time) => ({ time, value })) });
const clip = (...tracks: readonly Track[]): AnimationClip => ({ id: 'clip-1', name: 'Shapes', duration: 1, tracks });
/** The weighted arm with a shape that lifts the middle of its top edge, and one that lengthens it. */
const ARM = 'M60 96 L140 96 L220 96 L220 124 L60 124 L60 96 Z';
function shapedArm(): ArtworkDocument {
  const doc = open();
  doc.setPath('node-1', parsePath(ARM), 'Shapes', [shape('up', ARM.replace('140 96', '140 70')), shape('long', ARM.replaceAll('220', '250'))]);
  return doc;
}

test('shape weights add up from the base and keep one outline per mix', () => {
  const base = 'M0 0 L10 0 C10 5 5 10 0 10 Z';
  const node = { ...path(open(), 'node-3'), commands: parsePath(base), shapes: [shape('a', 'M0 0 L20 0 C20 5 5 10 0 10 Z'), shape('b', 'M0 0 L10 0 C10 5 5 10 0 30 Z')] };
  assert.equal(pathData(blendShapes(node, [0.5, 1])), 'M 0 0 L 15 0 C 15 5 5 10 0 30 Z');
  assert.equal(blendShapes(node, [0.5, 1]), blendShapes(node, [0.5, 1]));
  assert.equal(blendShapes(node, [0, 0]), node.commands);
  assert.equal(blendShapes(node, [0, 1]), node.shapes[1]!.commands);
});

test('point edits keep every outline matched, exact, and following its base', () => {
  const straight = editablePaths(parsePath('M0 0 H30 V30 H0 Z')), bent = editablePaths(parsePath('M0 0 C10 -20 20 -20 30 0 L30 30 L0 30 Z'));
  const read = (outlines: readonly (readonly EditablePath[])[]) => outlineCommands(outlines).map(pathData);
  const [a, b] = outlineCommands([straight, bent]);
  assert.deepEqual(a!.map(command => command.type).join(''), 'MCLLLZ');
  assert.equal(a!.length, b!.length);
  // Halfway along the straight edge is halfway along the curve it is stored as, and the click point becomes the anchor.
  const curved = curvedSegments([straight, bent]), place = matchingPosition(straight, curved, { path: 0, segment: 0, t: 0.2, distance: 0 });
  const added = [straight, bent].map(outline => insertAnchor(outline, place, true));
  assert.ok(Math.abs(added[0]![0]!.anchors[1]!.x - 6) < 1e-9);
  const node = { ...path(open(), 'node-3'), commands: a!, shapes: [{ id: 's', name: 's', commands: b! }] };
  const [c, d] = outlineCommands(added), split = { ...node, commands: c!, shapes: [{ id: 's', name: 's', commands: d! }] };
  // Splitting changes no blend: the new point lies where the unsplit curve was.
  const curve = blendShapes(node, [0.5])[1]!, point = blendShapes(split, [0.5])[1]!, u = 1 - place.t, t = place.t;
  assert.ok(curve.type === 'C' && point.type === 'C');
  assert.ok(Math.abs(point.y - (3 * u * u * t * curve.y1 + 3 * u * t * t * curve.y2)) < 1e-9);
  // Moving a base point moves it in the shape too, whatever the shape already changed there.
  const moved = movePoints(straight, [{ path: 0, anchor: 0, part: 'anchor' }], 5, 5);
  assert.deepEqual(read([moved, followBase(straight, moved, bent)])[1], 'M 5 5 C 15 -15 20 -20 30 0 L 30 30 L 0 30 L 5 5 Z');
  assert.throws(() => outlineCommands([deleteAnchors(straight, [{ path: 0, anchor: 1, part: 'anchor' }]), bent]), /same points/);
});

test('deleting a shape key deletes its keys in the same step, and mismatched shapes are refused', () => {
  const doc = shapedArm(), node = path(doc, 'node-1');
  const id = doc.clips[0]!.id;
  doc.requireKeyTarget('artwork', 'node-1', 'shape:up');
  assert.throws(() => doc.requireKeyTarget('artwork', 'node-3', 'shape:up'), /does not have this shape key/);
  const file = save(doc), board = file.artboards[0]!;
  const keyed = ArtworkDocument.fromProject({ ...board, document: { ...board.document, clips: [{ ...clip(weight('node-1', 'shape:up', 0, 1), weight('node-1', 'shape:long', 0, 1)), id }] } });
  keyed.setMode('setup');
  keyed.setPath('node-1', node.commands, 'Delete shape key', [node.shapes![1]!]);
  assert.deepEqual(keyed.clips[0]!.tracks.map(track => track.property), ['shape:long']);
  keyed.undo();
  assert.equal(keyed.clips[0]!.tracks.length, 2);
  assert.throws(() => keyed.setPath('node-1', node.commands, 'Bad', [shape('up', 'M0 0 L1 1')]), /same points/);
  assert.equal(path(keyed, 'node-1').shapes!.length, 2);
});

test('adding a shape key leaves weighted samples alone; a real edit samples again', () => {
  const doc = open(), before = doc.weightedBindings.get('node-1'), commands = path(doc, 'node-1').commands, outline = editablePaths(commands);
  const [base, copy] = outlineCommands([outline, outline]);
  doc.setPath('node-1', base!, 'Add shape key', [{ id: 's1', name: 'Shape 1', commands: copy! }]);
  assert.equal(doc.weightedBindings.get('node-1'), before);
  doc.setPath('node-1', parsePath(ARM.replaceAll('220', '230')));
  assert.notEqual(doc.weightedBindings.get('node-1'), before);
});

test('weighted artwork takes its shape before the bones bend it', () => {
  const doc = shapedArm(), { scene, rig, bindings, weightedBindings } = doc;
  const at = (...tracks: readonly Track[]) => evaluateAnimationPreview(scene, rig, bindings, weightedBindings, clip(...tracks), 0.5).weighted.get('node-1')!;
  const points = (frame: ReturnType<typeof at>) => frame.parts[0]!.contours[0]!;
  const rest = points(at()), top = rest.findIndex(point => point.x === 140 && point.y === 96);
  assert.ok(top >= 0);
  assert.deepEqual(points(at(weight('node-1', 'shape:up', 1, 1)))[top], { x: 140, y: 70 });
  assert.deepEqual(points(at(weight('node-1', 'shape:up', 0, 1)))[top], { x: 140, y: 83 });
  const both = points(at(weight('node-1', 'shape:up', 1, 1), weight('node-1', 'shape:long', 1, 1)));
  assert.equal(both[top]!.y, 70);
  assert.ok(Math.abs(Math.max(...both.map(point => point.x)) - 250) < 1e-9);
  // Turning the root bone carries the shaped outline along as a rigid whole.
  const turned = points(at(weight('node-1', 'shape:up', 1, 1), { target: 'bone', id: 'bone-1', property: 'rotation', keys: [{ time: 0, value: Math.PI / 2 }] }));
  assert.ok(Math.hypot(turned[top]!.x - (60 + 40), turned[top]!.y - (110 + 80)) < 1e-9);
  assert.equal(at(), at(), 'an unchanged frame is reused');
  assert.equal(at(weight('node-1', 'shape:up', 1, 1)), at(weight('node-1', 'shape:up', 1, 1)));
  assert.deepEqual(points(at()), rest);
});

test('weighted strokes keep their width when a shape turns the line', () => {
  const file = armProject(), board = file.artboards[0]!, children = board.document.scene.root.children.map(node => node.id !== 'node-1' ? node
    : { ...node, paint: { ...node.paint, fill: null, stroke: '#000000', strokeWidth: 10, lineCap: 'butt' as const }, commands: parsePath('M60 110 L220 110') });
  const doc = ArtworkDocument.fromProject({ ...board, document: { ...board.document, weightedBindings: [], scene: { ...board.document.scene, root: { ...board.document.scene.root, children } } } });
  doc.setMode('setup'); doc.select(['node-1']); doc.bindWeighted(4);
  doc.setPath('node-1', parsePath('M60 110 L220 110'), 'Shape', [shape('steep', 'M60 110 L60 270')]);
  const { scene, rig, bindings, weightedBindings } = doc;
  const ring = evaluateAnimationPreview(scene, rig, bindings, weightedBindings, clip(weight('node-1', 'shape:steep', 1, 1)), 0).weighted.get('node-1')!.parts[0]!.contours[0]!;
  const xs = ring.map(point => point.x), ys = ring.map(point => point.y);
  for (const [actual, expected] of [[Math.min(...xs), 55], [Math.max(...xs), 65], [Math.min(...ys), 110], [Math.max(...ys), 270]] as const) assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ${expected}`);
});

test('shapes survive saving, need runtime version 3, crossfade, and bake within tolerance', () => {
  const doc = shapedArm();
  doc.setPath('node-3', parsePath('M20 20 L40 20 L40 40 L20 40 L20 20 Z'), 'Shape', [shape('wide', 'M20 20 L80 20 L80 40 L20 40 L20 20 Z')]);
  const file = save(doc), board = file.artboards[0]!;
  const eased: Track = { target: 'artwork', id: 'node-3', property: 'shape:wide', keys: [{ time: 0, value: 0, easing: { kind: 'cubic', x1: 0.42, y1: 0, x2: 0.58, y2: 1 } }, { time: 1, value: 1 }] };
  const project = { ...file, artboards: [{ ...board, document: { ...board.document, clips: [clip(eased, weight('node-1', 'shape:up', 0, 1)), { ...clip(), id: 'clip-2', name: 'Rest' }] } }] };
  const source = encodeProject(project), again = decodeProject(source);
  assert.equal(encodeProject(again), source);
  const asset = compileRuntimeAsset(again);
  assert.equal(asset.version, 3);
  assert.equal(encodeRuntimeAsset(decodeRuntimeAsset(encodeRuntimeAsset(asset))), encodeRuntimeAsset(asset));
  // A shape key counts even before it is animated.
  assert.equal(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document, clips: [] } }] }).version, 3);
  assert.throws(() => decodeRuntimeAsset(encodeRuntimeAsset(asset).replace('"version":3', '"version":2')), /version 3/);
  assert.throws(() => decodeProject(source.replace('"shape:wide"', '"shape:gone"')), /Unknown shape key/);
  assert.throws(() => decodeProject(source.replace('"value":1,', '"value":2,').replace('"value":1}', '"value":2}')), /Shape key must be within 0–1/);

  const from = sampleRuntimeClip(asset, 'artboard-1', 'clip-1', 1), to = sampleRuntimeClip(asset, 'artboard-1', 'clip-2', 0);
  assert.equal(blendClipValues(from, to, 0.25).artwork['node-3']!['shape:wide'], 0.75);
  assert.equal(pathData(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 1).artwork.get('node-3')!.commands!), 'M 20 20 L 80 20 L 80 40 L 20 40 L 20 20 Z');
  assert.equal(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 0).artwork.get('node-3')!.commands, undefined);

  const options = { clip: 'Shapes', fps: 5, tolerance: 0.05 };
  const fidelity = bakeFidelity(asset, options);
  assert.ok(fidelity.maxDeviation <= 0.05 && fidelity.maxDeviation > 0);
  assert.ok(fidelity.samples > 6, 'an eased shape needs more than the base samples');
  const markup = /<path[^>]*d="M 20 20[^>]*><animate attributeName="opacity".*?<\/path>|<path[^>]*d="M 20 20[^>]*>.*?<\/path>/.exec(bakeAnimatedSvg(asset, options))![0];
  assert.match(markup, /attributeName="d" values="M 20 20 L 40 20[^"]*L 80 20/);
});
