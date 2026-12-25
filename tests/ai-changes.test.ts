import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { applyChange } from '../src/ai/changes.ts';
import type { ImportSvg } from '../src/ai/changes.ts';
import { buildPrompt, parseReply } from '../src/ai/conversation.ts';
import { SceneMap } from '../src/ai/layers.ts';
import { boardAsset, layerPictures } from '../src/ai/pictures.ts';
import { parsePath } from '../src/import/path.ts';
import { transformPoint } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import type { PathNode, SceneNode } from '../src/scene/types.ts';

/** The drawing is shown at twice its size and shifted; the marker sits in a moved group. */
const arm = armProject(), board = arm.artboards[0]!, { scene } = board.document, [marker, limb, hand] = scene.root.children as [PathNode, PathNode, PathNode];
const project: ProjectFile = { ...arm, artboards: [{ ...board, document: { ...board.document, bindings: [], weightedBindings: [], rig: { bones: [], pose: {} }, clips: [],
  ids: { ...board.document.ids, nextNode: 5, usedNodeIds: [...board.document.ids.usedNodeIds, 'node-4'] },
  scene: { ...scene, root: { ...scene.root, transform: [2, 0, 0, 2, 30, -10], children: [
    { ...scene.root, id: 'node-4', sourceId: 'corner', name: 'corner', transform: [1, 0, 0, 1, 5, 5], children: [marker] }, limb, hand] } } },
  editor: { ...board.editor, mode: 'setup', expanded: [], timeline: { ...board.editor.timeline, clipId: null } } }] };
/** The importer needs a browser; this one returns a square at (100, 50) for any accepted markup. */
const importSvg: ImportSvg = source => source.includes('<text') ? { status: 'blocked', originalSource: source, scene: null,
  report: [{ severity: 'error', code: 'unsupported', location: '/svg/text', message: 'Text is not supported.', suggestion: 'Convert it to paths.' }] }
  : { status: 'ready', originalSource: source, report: [], scene: { ...scene, linearGradients: [], root: { ...scene.root, id: 'node-0', transform: [9, 0, 0, 9, 9, 9],
    children: [{ ...marker, id: 'node-1', sourceId: 'square', transform: [1, 0, 0, 1, 0, 0], commands: parsePath('M100 50 H110 V60 H100 Z') }] } } };
const run = (from: ProjectFile, change: object) => applyChange(from, change, importSvg);
function ok(from: ProjectFile, change: object): ProjectFile {
  const result = run(from, change);
  assert.equal(result.problem, null);
  assert.deepEqual(decodeProject(encodeProject(result.project)), result.project);
  return result.project;
}
const mapOf = ({ artboards: [first] }: ProjectFile): SceneMap => new SceneMap(first!.document.scene, first!.document.rig, first!.document.bindings);
const layer = (from: ProjectFile, name: string): SceneNode => mapOf(from).layer(name);
const box = (from: ProjectFile, name: string): number[] => { const { x, y, width, height } = mapOf(from).bounds(layer(from, name))!; return [x, y, width, height].map(value => Math.round(value * 1000) / 1000); };

test('colors reach the named shapes, keep unpainted ones unpainted in groups and follow palettes', () => {
  assert.equal(layer(ok(project, { do: 'style', layers: ['arm'], fill: '#123456', stroke: 'red', strokeWidth: 3 }), 'arm').paint.fill, '#123456');
  const grouped = ok(project, { do: 'style', layers: ['corner'], fill: '#123456', stroke: 'red', opacity: 0.5 });
  assert.deepEqual([layer(grouped, 'marker').paint.fill, layer(grouped, 'marker').paint.stroke], ['#123456', null]);
  assert.deepEqual([layer(grouped, 'corner').opacity, layer(grouped, 'marker').opacity], [0.5, 0.6]);
  const palette = ok(project, { do: 'recolor', from: '#3A9D5D', to: 'blue' });
  assert.deepEqual([layer(palette, 'marker').paint.fill, layer(palette, 'arm').paint.fill], ['#0000ff', '#d9825b']);
  assert.match(run(project, { do: 'recolor', from: '#010203', to: 'blue' }).problem!, /no layer uses/);
  assert.equal(layer(ok(project, { do: 'style', layers: ['hand'], visible: false }), 'hand').visible, false);
});

test('artwork that bends with bones can be recolored but not given another outline', () => {
  const bent = decodeProject(encodeProject(armProject()));
  assert.equal(layer(ok(bent, { do: 'style', layers: ['arm'], fill: 'teal' }), 'arm').paint.fill, 'teal');
  assert.match(run(bent, { do: 'style', layers: ['arm'], stroke: '#000' }).problem!, /bends with bones/);
});

test('transforms use drawing units around the common centre, also inside moved groups', () => {
  assert.deepEqual(box(project, 'marker'), [25, 25, 20, 20]);
  assert.deepEqual(box(ok(project, { do: 'transform', layers: ['marker'], move: [10, -5] }), 'marker'), [35, 20, 20, 20]);
  assert.deepEqual(box(ok(project, { do: 'transform', layers: ['marker'], scale: 2 }), 'marker'), [15, 15, 40, 40]);
  assert.deepEqual(box(ok(project, { do: 'transform', layers: ['marker'], rotate: 90, pivot: [25, 25] }), 'marker'), [5, 25, 20, 20]);
  assert.match(run(project, { do: 'transform', layers: ['marker'], scale: 0 }).problem!, /must not be 0/);
});

test('added shapes land in drawing coordinates, next to their anchor, and can follow a bone', () => {
  const plain = ok(project, { do: 'add', name: 'badge', svg: '<path/>' });
  assert.deepEqual(box(plain, 'badge'), [100, 50, 10, 10]);
  const nested = ok(project, { do: 'add', name: 'badge', svg: '<path/>', below: 'marker' }), corner = layer(nested, 'corner');
  assert.deepEqual(box(nested, 'badge'), [100, 50, 10, 10]);
  assert.deepEqual(corner.kind === 'group' && corner.children.map(child => child.sourceId), ['badge', 'marker']);
  assert.match(run(plain, { do: 'add', name: 'badge', svg: '<path/>' }).problem!, /already named/);
  assert.match(run(project, { do: 'add', name: 'label', svg: '<text/>' }).problem!, /Text is not supported/);

  const rigged = ok(project, { do: 'rig', bones: [{ name: 'body', start: [60, 110], end: [140, 110] }], attach: [{ bone: 'body', layers: ['arm', 'hand'] }], still: ['corner'] });
  const followed = ok(rigged, { do: 'add', name: 'watch', svg: '<path/>', bone: 'body', above: 'arm' });
  assert.ok(followed.artboards[0]!.document.bindings.some(binding => binding.nodeId === layer(followed, 'watch').id));
  assert.deepEqual(box(followed, 'watch'), [100, 50, 10, 10]);
});

test('a rig and a clip build on each other, and a new rig keeps only clips without bones', () => {
  const bones = [{ name: 'upper', start: [60, 110], end: [140, 110] }, { name: 'forearm', parent: 'upper', start: [140, 110], end: [220, 110] }];
  const recipe = { do: 'rig', bones, bend: [{ bones: ['upper', 'forearm'], layers: ['arm'] }], attach: [{ bone: 'forearm', layers: ['hand'] }], still: ['corner'] };
  const rigged = ok(project, recipe), wave = run(rigged, { do: 'clip', name: 'Wave', duration: 1, bones: { forearm: { rotate: [[0, 0], [0.5, 20], [1, 0]] } } });
  assert.equal(wave.problem, null);
  assert.equal(wave.project.artboards[0]!.document.clips[0]!.id, wave.clipId);
  const both = ok(wave.project, { do: 'clip', name: 'Blink', duration: 1, layers: { marker: { opacity: [[0, 1], [0.5, 0], [1, 1]] } } });
  const again = run(both, recipe), { document } = again.project.artboards[0]!;
  assert.deepEqual(document.clips.map(clip => clip.name), ['Blink']);
  assert.match(again.warnings[0]!, /removes the clips made for it: Wave/);
  // A bone recipe joint is given in drawing units.
  assert.deepEqual(transformPoint(document.rig.bones[0]!.restLocal, { x: 0, y: 0 }), { x: 150, y: 210 });
});

test('a clip that carries artwork out of the picture says when, where and how far', () => {
  const move = (keys: unknown[], opacity?: unknown[]) => run(project, { do: 'clip', name: 'Up', duration: 1, loop: false, layers: { marker: { move: keys, ...(opacity ? { opacity } : {}) } } }).warnings.join();
  assert.equal(move([[0, [0, 0]], [0.5, [0, -15]], [1, [0, 0]]]), '');
  // The marker's top is at 40 of 240; 44 drawing units are 88 on the artboard.
  assert.match(move([[0, [0, 0]], [0.5, [0, -44]], [1, [0, 0]]]), /"Up" leaves the picture between 0\.\d+ s and 0\.\d+ s .*: top by up to 20%/);
  assert.equal(move([[0, [0, -44]]], [[0, 0]]), '');
});

test('artboards that show and control other artboards can be pictured, rigged and animated', () => {
  const kitchen = decodeProject(readFileSync('examples/kitchen/kitchen.rigleaf-project.json', 'utf8'));
  for (const [name, layer] of [['Kitchen', 'Sill'], ['Toaster', 'Front']] as const) {
    const id = kitchen.artboards.find(item => item.name === name)!.id, project = { ...kitchen, activeArtboardId: id };
    const placed = (from: ProjectFile) => from.artboards.find(item => item.id === id)!.document.scene.root;
    assert.ok(boardAsset(project, true).artboards.length > 1);
    assert.ok(layerPictures(project, 2).every(({ svg }) => svg.startsWith('<svg')));
    const animated = ok(project, { do: 'clip', name: 'Test', duration: 1, layers: { [layer]: { rotate: [[0, 0], [1, 0]] } } });
    const rigged = ok(project, { do: 'rig', bones: [{ name: 'base', start: [100, 100], end: [200, 100] }], attach: [{ bone: 'base', layers: [layer] }] });
    // The placed artboards and their connections stay as they were.
    for (const next of [animated, rigged]) assert.deepEqual(placed(next), placed(project));
  }
});

test('a refused change explains itself and leaves the project alone', () => {
  for (const [change, reason] of [[{ do: 'explode' }, /Unknown "do"/], [{ do: 'style', layers: ['nose'], fill: 'red' }, /Unknown layer "nose"/], [{ do: 'style', layers: ['arm'], fill: 'url(#x)' }, /solid CSS color/],
    [{ do: 'style', layers: ['arm'], opacity: 7 }, /opacity/], [{ do: 'delete', layers: ['node-0'] }, /whole drawing/], [{ do: 'clip', name: 'A', duration: 1, bones: { tail: {} } }, /Unknown bone/]] as const) {
    const result = run(project, change);
    assert.match(result.problem!, reason);
    assert.equal(result.project, project);
  }
  const locked = { ...project, artboards: [{ ...project.artboards[0]!, document: { ...project.artboards[0]!.document, scene: { ...project.artboards[0]!.document.scene,
    root: { ...project.artboards[0]!.document.scene.root, children: project.artboards[0]!.document.scene.root.children.map(node => ({ ...node, locked: true })) } } } }] };
  for (const change of [{ do: 'style', layers: ['marker'], fill: 'red' }, { do: 'delete', layers: ['arm'] }]) assert.match(run(locked, change).problem!, /locked/);
});

test('changes are read as they arrive and broken ones are reported', () => {
  const full = 'Done.\n\n```json\n[\n  {"do":"add","svg":"<path d=\'M0 0\'/> ] } ```"},\n  {"do":"clip","bones":{"a":{"rotate":[[0,1]]}}}\n]\n```\nEnjoy.';
  let most = 0;
  for (let end = 0; end <= full.length; end++) {
    const { changes, prose, problem } = parseReply(full.slice(0, end));
    assert.ok(changes.length >= most); most = changes.length;
    assert.equal(problem, null);
    assert.ok(!prose.includes('`') && !prose.includes('{'), prose);
  }
  assert.deepEqual(parseReply(full), { prose: 'Done.\n\nEnjoy.', open: false, problem: null,
    changes: [{ do: 'add', svg: "<path d='M0 0'/> ] } ```" }, { do: 'clip', bones: { a: { rotate: [[0, 1]] } } }] });
  assert.equal(parseReply('Hi\n```json\n[{"do":"a"}, {"do"').open, true);
  assert.match(parseReply('```json\n[{"do": a}, {"do":"b"}]\n```').problem!, /Change 1 is not valid JSON/);
  assert.match(parseReply('```json\n{"do":"a"}\n```').problem!, /must be an array/);
  assert.deepEqual(parseReply('Which arm do you mean?'), { prose: 'Which arm do you mean?', changes: [], open: false, problem: null });
});

test('the prompt carries the artwork, the conversation and the request', () => {
  const prompt = buildPrompt(project, [{ role: 'user', text: 'Make it blue' }, { role: 'assistant', text: 'Blue it is.' }], 'Now green');
  for (const part of ['marker | 25 25 20 20', 'User: Make it blue', 'You: Blue it is.', '<request>\nNow green\n</request>']) assert.ok(prompt.includes(part), part);
});
