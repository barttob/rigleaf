import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnimationPreview } from '../src/animation/preview.ts';
import { defaultComponent, placedFrames } from '../src/editor/component-controls.ts';
import { ArtworkWorkspace } from '../src/editor/workspace.ts';
import { bakeAnimatedSvg } from '../src/export/bake.ts';
import { transform } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { BoardPlayback } from '../src/player/playback.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, evaluateRuntimeValues, type RuntimeAsset } from '../src/runtime/asset.ts';
import { componentsIn, type ComponentTree } from '../src/scene/components.ts';
import type { ComponentInstance } from '../src/scene/types.ts';
import { board, placed, projectOf } from './component-fixture.ts';
import { button, buttonHost, hostMachine, withMachine } from './component-states-fixture.ts';

const states = (links: readonly { from: string; to: string }[] = []): Pick<ComponentInstance, 'states'> => ({ states: { links } });
function lamps(asset: RuntimeAsset, playback: BoardPlayback, clock = 0): Record<string, number> {
  const frame = evaluateRuntimeValues(asset, playback.board.id, playback.values(), clock, false, playback.placed);
  const x = (frame: AnimationPreview) => Math.round(frame.artwork.get('lamp')!.world[4]);
  return Object.fromEntries([...frame.components!].map(([id, { frame }]) => [id, frame.components ? x(frame.components.get('inner')!.frame) : x(frame)]));
}

test('each copy runs on its own, and connected inputs follow the outer artboard', () => {
  const asset = compileRuntimeAsset(buttonHost()), playback = new BoardPlayback(asset, asset.artboards[1]!);
  playback.begin();
  assert.deepEqual(lamps(asset, playback), { left: 0, right: 0 });
  assert.deepEqual(playback.placed.get('left')!.send('hover', true, false), { changed: true, moved: true, changes: [{ type: 'stateChange', state: 'On', from: 'Off', layer: null, clip: 'on', time: 0 }] });
  assert.deepEqual(lamps(asset, playback), { left: 50, right: 0 });
  assert.deepEqual([playback.send('lit', true, false).moved, playback.send('lit', true, false).changed], [true, false]);
  assert.deepEqual(lamps(asset, playback), { left: 50, right: 50 });
  assert.equal(playback.send('launch', null, true).moved, true, 'only the connected copy hears the trigger');
  playback.advance(0.1, true);
  assert.deepEqual(lamps(asset, playback), { left: 50, right: 75 });
  // Once finished it returns by itself, to On because its input still is.
  playback.advance(0.15, true);
  assert.deepEqual(lamps(asset, playback), { left: 50, right: 50 });
  playback.begin();
  assert.deepEqual(lamps(asset, playback), { left: 0, right: 0 }, 'starting over resets the copies');
});

test('a connected input starts with the outer value, also through a component that plays a clip', () => {
  const lit = { ...hostMachine, inputs: hostMachine.inputs.map(input => input.kind === 'toggle' ? { ...input, value: true } : input) };
  const asset = compileRuntimeAsset(buttonHost(lit)), playback = new BoardPlayback(asset, asset.artboards[1]!);
  playback.begin();
  assert.deepEqual(lamps(asset, playback), { left: 0, right: 50 });

  const wrapped = compileRuntimeAsset(projectOf(button(), board('artboard-3', 'Frame', [100, 100], [placed('inner', transform(0, 0), { artboardId: 'artboard-1', ...states() })]),
    board('artboard-2', 'Host', [320, 240], [placed('frame', transform(10, 10), { artboardId: 'artboard-3' })])));
  const outer = new BoardPlayback(wrapped, wrapped.artboards[2]!);
  outer.beginPlaced();
  assert.equal(outer.listening, true);
  outer.placed.get('frame')!.placed.get('inner')!.send('hover', true, false);
  assert.deepEqual(lamps(wrapped, outer), { frame: 50 });
});

test('stills, the stage and SVG show the first state', () => {
  const host = buttonHost(), on = { ...button().document.stateMachine!, initial: 'Gone' };
  const asset = compileRuntimeAsset({ ...host, artboards: [withMachine(host.artboards[0]!, on), { ...host.artboards[1]!, document: { ...host.artboards[1]!.document, clips: [{ id: 'still', name: 'Still', duration: 1, tracks: [] }] } }] });
  assert.match(bakeAnimatedSvg(asset, { artboard: 'artboard-2', clip: 'Still', fps: 10 }), /matrix\(1 0 0 1 75 0\)|translate\(75 0\)|75[ ,]0/);
  const workspace = ArtworkWorkspace.fromProject(decodeProject(encodeProject(host)));
  assert.equal(placedFrames(workspace, workspace.artboards[1]!.document, 0).get('left')!.frame.artwork.get('lamp')!.world[4], 0);
});

test('connections survive files and must exist on both sides', () => {
  const file = buttonHost(), components = (artboard: { scene: { root: ComponentTree } }) => componentsIn(artboard.scene.root).map(({ component }) => component), expected = components(file.artboards[1]!.document);
  assert.deepEqual(components(decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(file))).artboards[1]!), expected);
  assert.deepEqual(components(decodeProject(encodeProject(file)).artboards[1]!.document), expected);
  const host = (component: Partial<ComponentInstance>, source = button()) => encodeProject(projectOf(source, withMachine(board('artboard-2', 'Host', [320, 240], [placed('copy', transform(0, 0), { artboardId: 'artboard-1', ...component })]), hostMachine)));
  host(states());
  assert.throws(() => host(states([{ from: 'lit', to: 'gone' }])), /connected to the input “gone”, which “Button” does not have/);
  assert.throws(() => host(states([{ from: 'lit', to: 'go' }])), /“lit”, which “Host” does not have as the same kind/);
  assert.throws(() => host(states([{ from: 'lit', to: 'hover' }, { from: 'lit', to: 'hover' }])), /connects the input “hover” twice/);
  assert.throws(() => host({ ...states(), clip: 'on' }), /no clip or start time of its own/);
  const { stateMachine: _, ...plain } = button().document;
  assert.throws(() => host(states(), { ...button(), document: plain }), /which has none/);
});

test('renaming, deleting and copying keep connections valid', () => {
  const workspace = ArtworkWorkspace.fromProject(decodeProject(encodeProject(buttonHost())));
  const [source, host] = workspace.artboards.map(entry => entry.document) as [typeof workspace.artboards[0]['document'], typeof workspace.artboards[0]['document']];
  const links = (id: string) => { const node = host.nodes.get(id)!; return node.kind === 'group' ? node.component!.states?.links : undefined; };
  assert.deepEqual(defaultComponent(workspace.artboards[0]!), { artboardId: 'artboard-1', clip: null, loop: true, speed: 1, start: 0, states: { links: [] } });
  const renamed = { ...hostMachine, inputs: hostMachine.inputs.map(input => input.name === 'lit' ? { ...input, name: 'glow' } : input) };
  host.setStateMachine('Rename', renamed, { from: 'lit', to: 'glow' });
  assert.deepEqual(links('right'), [{ from: 'glow', to: 'hover' }, { from: 'launch', to: 'go' }]);
  host.setStateMachine('Delete input', { ...renamed, inputs: renamed.inputs.filter(input => input.name !== 'glow') });
  assert.deepEqual(links('right'), [{ from: 'launch', to: 'go' }]);
  host.undo();
  assert.equal(links('right')!.length, 2);
  host.setMode('setup'); host.select(['right']); host.duplicate();
  assert.equal(links(host.selection[0]!)!.length, 2);

  assert.throws(() => source.setStateMachine('Delete', null), /runs the state machine of “Button”, which has none/);
  const inputs = source.stateMachine!.inputs.filter(input => input.name !== 'go');
  assert.throws(() => source.setStateMachine('Delete', { ...source.stateMachine!, inputs, transitions: source.stateMachine!.transitions.filter(({ when }) => when.kind !== 'trigger') }), /connected to the input “go”/);
  assert.ok(source.stateMachine, 'a refused change is taken back');
  // Switching to a clip and back is one change each.
  const { states: _, ...clip } = defaultComponent(workspace.artboards[0]!);
  assert.equal(host.setComponent('left', clip), true);
  assert.equal(links('left'), undefined);
});
