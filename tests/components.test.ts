import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnimationClip } from '../src/animation/clips.ts';
import type { AnimationPreview } from '../src/animation/preview.ts';
import { placeable, placedFrames, usersOf } from '../src/editor/component-controls.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { ArtworkWorkspace } from '../src/editor/workspace.ts';
import { bakeAnimatedSvg, bakeFidelity, bakePosterSvg } from '../src/export/bake.ts';
import { transform } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';
import { boardLibrary, compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';
import { componentsMove, componentTimes } from '../src/runtime/components.ts';
import { board, car, dots, placed, projectOf, shape, wheel } from './component-fixture.ts';

const near = (actual: number, expected: number, note = '') => assert.ok(Math.abs(actual - expected) < 1e-6, `${note} ${actual} instead of ${expected}`);
/** World x of a wheel's dot. */
function dotX(frame: AnimationPreview, id: string): number {
  return frame.artwork.get(id)!.world[4] + frame.components!.get(id)!.frame.artwork.get('dot')!.world[4];
}
const nested = (depth: number): ProjectFile => projectOf(wheel(), ...Array.from({ length: depth }, (_, i) =>
  board(`artboard-${i + 2}`, `Level ${i + 1}`, [100, 100], [placed('inner', transform(0, 0), { artboardId: `artboard-${i + 1}` })])));

test('every placed artboard runs on its own loop, speed and start', () => {
  const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(car())));
  assert.equal(asset.version, 3);
  for (const time of [0, 0.2, 0.25, 0.9, 1, 1.7, 2.5]) {
    const frame = evaluateRuntimeClip(asset, 'artboard-2', 'drive', time);
    dots(time).forEach((x, i) => near(dotX(frame, i ? 'back' : 'front'), x, `${time}`));
  }
  // Just before a loop starts over it is still at its end.
  near(dotX(evaluateRuntimeClip(asset, 'artboard-2', 'drive', 2, false, true), 'front'), 10 + 80 + 80);
  const [once, again] = [1, 1.5].map(time => evaluateRuntimeClip(asset, 'artboard-2', 'drive', time).components!.get('back'));
  assert.equal(once, again, 'a finished component keeps its frame');
  const library = boardLibrary(asset), { root } = asset.artboards[1]!.scene;
  assert.equal(componentsMove(root, library, 50), true);
  assert.equal(componentsMove({ ...root, children: root.children.slice(1) }, library, 0.1), true);
  assert.equal(componentsMove({ ...root, children: root.children.slice(1) }, library, 0.25), false);
});

test('speeds and starts carry on into artboards inside a component', () => {
  const asset = compileRuntimeAsset(projectOf(wheel(),
    board('artboard-2', 'Axle', [100, 100], [placed('inner', transform(0, 0), { artboardId: 'artboard-1', clip: 'slide', speed: 2, start: 0.25 })]),
    board('artboard-3', 'Car', [200, 200], [placed('axle', transform(0, 0), { artboardId: 'artboard-2', speed: 0.5, start: 0.1 })])));
  // Inner seconds: 0.25 + 2 × (0.1 + 0.5 t).
  for (const time of [0, 0.3, 0.55, 1.2]) near(dotX(evaluateRuntimeClip(asset, 'artboard-3', null, time).components!.get('axle')!.frame, 'inner'), 80 * ((0.45 + time) % 1));
  const { times, jumps } = componentTimes(asset.artboards[2]!.scene.root, boardLibrary(asset), 0, 2, 100);
  assert.deepEqual([times, jumps].map(list => list.map(time => Math.round(time * 1e6) / 1e6)), [[0.55, 1.55], [0.55, 1.55]]);
  assert.throws(() => componentTimes(asset.artboards[2]!.scene.root, boardLibrary(asset), 0, 1000, 100), /“inner” repeats too often/);
});

test('SVG sampling follows component keys, loops and stepped jumps', () => {
  const steps: AnimationClip = { id: 'steps', name: 'Steps', duration: 0.7, tracks: [{ target: 'artwork', id: 'dot', property: 'x',
    keys: [{ time: 0, value: 0, easing: 'stepped' }, { time: 0.31, value: 40 }, { time: 0.6, value: 80 }] }] };
  const file = car(), still: AnimationClip = { id: 'still', name: 'Still', duration: 2, tracks: [] };
  const stepped = projectOf(wheel([steps]), board('artboard-2', 'Car', [320, 240], [placed('front', transform(10, 10), { artboardId: 'artboard-1', clip: 'steps', speed: 1.3 })], [still]));
  for (const [project, clip] of [[file, 'Drive'], [stepped, 'Still']] as const) {
    const asset = compileRuntimeAsset(project), options = { artboard: 'artboard-2', clip, fps: 24 };
    for (const tolerance of [undefined, 0.25]) {
      const fidelity = bakeFidelity(asset, tolerance === undefined ? options : { ...options, tolerance });
      assert.ok(fidelity.maxDeviation < 0.26, `${clip} ${tolerance}: ${fidelity.maxDeviation}`);
    }
    const svg = bakeAnimatedSvg(asset, { ...options, tolerance: 0.25 }), ids = [...svg.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    assert.match(svg, /<animate/, 'a clip without keys still shows its components moving');
  }
  // Draw-order keys repeat the layer in the file; its definitions must not share IDs.
  const [source, host] = file.artboards as [ProjectArtboard, ProjectArtboard], order: AnimationClip = { id: 'order', name: 'Order', duration: 1, tracks: [
    { target: 'artwork', id: 'front', property: 'order', keys: [{ time: 0, value: 0, easing: 'stepped' }, { time: 0.5, value: 1, easing: 'stepped' }] }] };
  const layered = bakeAnimatedSvg(compileRuntimeAsset({ ...file, artboards: [source, { ...host, document: { ...host.document, clips: [order] } }] }), { artboard: 'artboard-2', clip: 'Order', fps: 24, idPrefix: 'x' });
  const defined = [...layered.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(defined).size, defined.length);
  assert.doesNotMatch(bakePosterSvg(compileRuntimeAsset(file), { artboard: 'artboard-2' }), /<animate/);
});

test('files with missing, circular or too many placed artboards are rejected in words', () => {
  const holding = (component: Parameters<typeof placed>[2], ...rest: readonly ProjectArtboard[]) => projectOf(...rest, board('artboard-9', 'Host', [100, 100], [placed('copy', transform(0, 0), component)]));
  assert.throws(() => encodeProject(holding({ artboardId: 'artboard-5' }, wheel())), /“copy” in “Host” shows an artboard that does not exist/);
  assert.throws(() => encodeProject(holding({ artboardId: 'artboard-1', clip: 'gone' }, wheel())), /plays a clip that “Wheel” does not have/);
  assert.throws(() => encodeProject(holding({ artboardId: 'artboard-9' }, wheel())), /cannot contain itself: “Host” → “Host”/);
  assert.throws(() => encodeProject(holding({ artboardId: 'artboard-1', speed: 0 }, wheel())), /speed/);
  encodeProject(nested(8));
  assert.throws(() => encodeProject(nested(9)), /more than 8 levels/);
  const many = Array.from({ length: 11 }, (_, i) => placed(`p${i}`, transform(0, 0), { artboardId: 'artboard-2' }));
  const hundred = board('artboard-2', 'Hundred', [100, 100], Array.from({ length: 100 }, (_, i) => placed(`w${i}`, transform(0, 0), { artboardId: 'artboard-1' })));
  assert.throws(() => encodeProject(projectOf(wheel(), hundred, board('artboard-3', 'Host', [100, 100], many))), /“Host” contains more than 1000/);
  const filled = car(), host = filled.artboards[1]!, { scene } = host.document;
  const children = scene.root.children.map(node => node.kind === 'group' ? { ...node, children: [shape('extra', 'M0 0 H1 V1 Z')] } : node);
  assert.throws(() => encodeProject({ ...filled, artboards: [filled.artboards[0]!, { ...host, document: { ...host.document, scene: { ...scene, root: { ...scene.root, children } } } }] }), /cannot have layers of its own/);

  const asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(car())));
  assert.throws(() => decodeRuntimeAsset(JSON.stringify({ ...asset, version: 2 })), /Placed artboards require runtime version 3/);
  asset.artboards[1].scene.root.children[0].component.artboardId = 'artboard-2';
  assert.throws(() => decodeRuntimeAsset(JSON.stringify(asset)), /cannot contain itself/);
});

test('placing, changing and undoing a component in a workspace', () => {
  const workspace = ArtworkWorkspace.fromProject(decodeProject(encodeProject(projectOf(wheel(), board('artboard-2', 'Car', [320, 240], [shape('body', 'M0 0 H50 V50 Z')])))));
  const [source, host] = workspace.artboards as [typeof workspace.artboards[0], typeof workspace.artboards[0]], doc = host.document;
  const component = { artboardId: 'artboard-1', clip: 'slide', loop: true, speed: 1, start: 0 };
  assert.deepEqual(placeable(workspace, host).map(({ name }) => name), ['Wheel']);
  assert.equal(doc.placeComponent(component, 'Wheel', transform(40, 50)), true);
  workspace.observe();
  const [id] = doc.selection as [string];
  assert.deepEqual(usersOf(workspace, 'artboard-1'), ['Car']);
  assert.deepEqual(placeable(workspace, source), [], 'the car now contains the wheel');
  assert.throws(() => doc.ungroup(), /shows another artboard/);
  doc.duplicate();
  assert.equal(placedFrames(workspace, doc, 0.5).size, 2);
  workspace.undo();

  // Copies follow the original at once.
  const before = placedFrames(workspace, doc, 0).get(id)!;
  assert.equal(placedFrames(workspace, doc, 0).get(id), before);
  source.document.rename('dot', 'Renamed'); workspace.observe();
  assert.notEqual(placedFrames(workspace, doc, 0).get(id), before);

  assert.throws(() => workspace.remove('artboard-1'), /“Wheel” in “Car” shows an artboard that does not exist/);
  const deleteClip = () => { source.document.setAnimating(true); try { source.document.deleteClip('slide'); } finally { source.document.setAnimating(false); source.document.setMode('setup'); } };
  assert.throws(deleteClip, /“Wheel” in “Car” plays a clip/);
  assert.throws(() => source.document.placeComponent({ ...component, artboardId: 'artboard-2', clip: null }, 'Car', transform(0, 0)), /cannot contain itself/);
  assert.equal(doc.setComponent(id, { ...component }), false);
  assert.equal(doc.setComponent(id, { ...component, clip: null, speed: 2 }), true);
  assert.throws(() => doc.setComponent('body', component), Error);
  workspace.observe();
  deleteClip(); workspace.observe();
  while (workspace.canUndo) workspace.undo();
  assert.equal(doc.nodes.has(id), false);
  while (workspace.canRedo) workspace.redo();
  const saved = decodeProject(encodeProject(workspace.capture())).artboards[1]!, node = ArtworkDocument.fromProject(saved).nodes.get(id)!;
  assert.deepEqual(node.kind === 'group' && node.component, { ...component, clip: null, speed: 2 });
});
