import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileAnimation, type AnimationClip, type AnimationDefaults, type ClipValues, type Track } from '../src/animation/clips.ts';
import { layerClip, layerPose } from '../src/animation/layers.ts';
import { StateMachineRun, validateStateMachine, type StateMachine } from '../src/animation/state-machine.ts';
import { transform, transformPoint } from '../src/math/affine.ts';
import { Playhead } from '../src/player/playhead.ts';

const rest = { x: 10, y: 20, rotation: 0.3, scaleX: 2, scaleY: 1.5 };
const defaults: AnimationDefaults = { bones: { arm: { ...rest, ikMix: 1 }, leg: rest }, artwork: { eye: { ...rest, opacity: 1, fill: 0xff0000, 'shape:shut': 0 }, hat: { ...rest, opacity: 1 } } };
const clip = (tracks: readonly Track[], duration = 1): AnimationClip => ({ id: 'c', name: 'C', duration, tracks });
const sample = (animation: AnimationClip, seconds: number): ClipValues => compileAnimation({ artboardId: 'board', defaults, clips: [animation] })[0]!.sample(seconds);
const held = (property: string, value: number, more: object = {}): Track => ({ target: 'artwork', id: 'eye', property, keys: [{ time: 0, value }], ...more }) as Track;
function close(actual: ClipValues, expected: ClipValues): void {
  for (const kind of ['bones', 'artwork'] as const) for (const [id, values] of Object.entries(expected[kind])) for (const [property, value] of Object.entries(values as unknown as Record<string, number>)) {
    const got = (actual[kind][id] as unknown as Record<string, number>)[property]!;
    assert.ok(Math.abs(got - value) < 1e-9, `${id}.${property}: ${got} instead of ${value}`);
  }
}

test('a layer replaces only the channels it animates', () => {
  const walk = sample(clip([{ target: 'bone', id: 'leg', property: 'rotation', keys: [{ time: 0, value: 1 }] }, held('opacity', 0.5), held('x', 99)]), 0);
  const layer = clip([held('opacity', 0.8), held('fill', 0x00ff00), held('shape:shut', 1), held('order', 2, { keys: [{ time: 0, value: 2, easing: 'stepped' }] }),
    { target: 'bone', id: 'arm', property: 'ikMix', keys: [{ time: 0, value: 0 }, { time: 1, value: 1 }] }]);
  const result = layerClip(walk, layer, 0.25);
  assert.deepEqual(result.artwork.eye, { ...walk.artwork.eye, opacity: 0.8, fill: 0x00ff00, 'shape:shut': 1, order: 2 });
  assert.equal(result.bones.arm!.ikMix, 0.25);
  assert.equal(result.bones.leg, walk.bones.leg);
  assert.equal(result.artwork.hat, walk.artwork.hat);
  assert.equal(walk.artwork.eye!.opacity, 0.5, 'the values below are left alone');
  assert.equal(layerClip(walk, clip([]), 0), walk);
});

test('pivoted layers match the clip itself at rest and follow a moving pivot below', () => {
  const pivot = { x: 7, y: -3 }, other = { x: -4, y: 6 };
  const blink = clip([held('scaleY', 0.1, { pivot }), held('rotation', 1.2, { pivot: other }), held('scaleX', 3, { pivot: other }), held('y', 50)]);
  close(layerClip(sample(clip([]), 0), blink, 0), sample(blink, 0));
  const below = sample(clip([held('x', -30), held('rotation', 2)]), 0), squash = layerClip(below, clip([held('scaleY', 0.1, { pivot })]), 0);
  const at = (values: ClipValues) => { const v = values.artwork.eye!; return transformPoint(transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY), pivot); };
  assert.ok(Math.hypot(at(below).x - at(squash).x, at(below).y - at(squash).y) < 1e-9);
  assert.equal(squash.artwork.eye!.scaleY, 0.1);
});

test('an interrupted layer keeps its own channels and lets the rest move on', () => {
  const wave = clip([held('rotation', 1, { pivot: { x: 5, y: 5 } })]), then = layerClip(sample(clip([]), 0), wave, 0);
  const later = sample(clip([held('x', 500), held('opacity', 0.2)]), 0);
  const result = layerPose(later, { values: then, clips: [wave] }).artwork.eye!;
  assert.deepEqual([result.rotation, result.x, result.opacity], [1, then.artwork.eye!.x, 0.2]);
});

test('a playhead reports ends, rounds and rests once', () => {
  const head = new Playhead<string>(), once = clip([], 0.5);
  head.start(once, false);
  assert.deepEqual(head.advance(0.4), { markers: [], fadeEnded: false, wrapped: false, finished: false, held: false });
  // The clip ends while still fading in, so it comes to rest only later.
  head.crossFade(once, false, 0.8, () => { throw new Error('nothing was interrupted'); });
  assert.deepEqual(head.advance(0.6), { markers: [], fadeEnded: false, wrapped: false, finished: true, held: false });
  assert.deepEqual(head.advance(0.3), { markers: [], fadeEnded: true, wrapped: false, finished: false, held: true });
  assert.equal(head.resting, true);
  assert.equal(head.advance(1).held, false);
  head.crossFade(once, true, 0.2, () => 'unused');
  assert.equal(head.advance(0.1).wrapped, false);
  head.crossFade(null, true, 0.2, () => 'shown');
  assert.deepEqual(head.fade!.from, { pose: 'shown' });
  assert.equal(head.advance(0.2).fadeEnded, true);
  assert.equal(head.resting, true);
});

test('state machine layers share inputs and move on their own', () => {
  const states = [{ name: 'Off', clip: null, loop: true }, { name: 'On', clip: 'c', loop: false }];
  const machine: StateMachine = { initial: 'Idle', states: [{ name: 'Idle', clip: null, loop: true }, { name: 'Walk', clip: 'c', loop: true }],
    inputs: [{ name: 'walking', kind: 'toggle', value: false }, { name: 'wave', kind: 'trigger' }],
    transitions: [{ from: 'Idle', to: 'Walk', when: { kind: 'toggle', input: 'walking', value: true }, duration: 0 }],
    layers: [{ name: 'Wave', initial: 'Off', states, transitions: [{ from: 'Off', to: 'On', when: { kind: 'trigger', input: 'wave' }, duration: 0.1 }, { from: 'On', to: 'Off', when: { kind: 'end' }, duration: 0.2 }] },
      { name: 'Face', initial: 'Off', states, transitions: [{ from: 'Off', to: 'On', when: { kind: 'toggle', input: 'walking', value: true }, duration: 0 }] }] };
  validateStateMachine(machine, new Set(['c']), new Set());
  const run = new StateMachineRun(machine);
  assert.deepEqual(run.set('walking', true).map(step => [step.layer, step.to]), [[null, 'Walk'], ['Face', 'On']]);
  assert.deepEqual(run.fire('wave').map(step => [step.layer, step.to]), [['Wave', 'On']]);
  assert.equal(run.state().name, 'Walk');
  assert.equal(run.state('Wave').name, 'On');
  assert.equal(run.end(), null);
  assert.equal(run.end('Wave')!.to, 'Off');
  assert.throws(() => run.state('Hat'), /Unknown layer Hat; available: Wave, Face/);
  const [wave] = machine.layers!;
  assert.throws(() => validateStateMachine({ ...machine, layers: [wave!, wave!] }, new Set(['c']), new Set()), /already named “Wave”/);
  assert.throws(() => validateStateMachine({ ...machine, layers: [{ ...wave!, initial: 'Walk' }] }, new Set(['c']), new Set()), /state to start in/);
  assert.throws(() => validateStateMachine({ ...machine, layers: [{ ...wave!, states: [{ name: 'Off', clip: 'gone', loop: true }], transitions: [] }] }, new Set(['c']), new Set()), /unknown clip/);
});
