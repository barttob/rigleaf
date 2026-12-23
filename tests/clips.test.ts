import test from 'node:test';
import assert from 'node:assert/strict';
import { blendClipValues, compileAnimation } from '../src/animation/clips.ts';
import type { AnimationClip, ArtboardAnimation, Track } from '../src/animation/clips.ts';
import { createSkeleton, forwardKinematics } from '../src/rig/skeleton.ts';
import { transform } from '../src/math/affine.ts';

const base = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };
function board(tracks: readonly Track[] = [], duration = 2): ArtboardAnimation {
  return { artboardId: 'board', defaults: {
    bones: { root: base, child: { ...base, x: 10 } },
    artwork: { shape: { ...base, opacity: 0.8 } },
  }, clips: [{ id: 'clip', name: 'Turn', duration, tracks }] };
}
function compile(tracks: readonly Track[] = [], duration = 2) {
  return compileAnimation(board(tracks, duration))[0]!;
}
function near(a: number, b: number) { assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`); }

test('absolute local channels interpolate independently and feed existing FK', () => {
  const evaluator = compile([
    { target: 'bone', id: 'root', property: 'rotation', keys: [{ time: 0, value: 0 }, { time: 2, value: Math.PI }] },
    { target: 'bone', id: 'child', property: 'scaleX', keys: [{ time: 0, value: 1 }, { time: 2, value: 3 }] },
    { target: 'bone', id: 'root', property: 'y', keys: [{ time: 0, value: 0 }, { time: 2, value: 8 }] },
    { target: 'artwork', id: 'shape', property: 'x', keys: [{ time: 0, value: 2 }, { time: 2, value: 10 }] },
    { target: 'artwork', id: 'shape', property: 'opacity', keys: [{ time: 0, value: 1 }, { time: 2, value: 0 }] },
  ]);
  const pose = evaluator.evaluate(1);
  const skeleton = createSkeleton([
    { id: 'root', name: 'Root', parent: null, length: 10, restLocal: transform(0, 0) },
    { id: 'child', name: 'Child', parent: 0, length: 10, restLocal: transform(10, 0) },
  ]);
  const world = forwardKinematics(skeleton, skeleton.bones.map(b => pose.bonePose[b.id]!));
  near(world[1]![4], 0); near(world[1]![5], 14); near(world[1]![1], 2);
  near(pose.artwork.shape!.transform[4], 6); near(pose.artwork.shape!.opacity, 0.5);
  skeleton.restWorld[1]!.forEach((value, index) => near(value, transform(10, 0)[index]!));
});

test('unwrapped rotation preserves intentional positive and negative full turns', () => {
  for (const sign of [1, -1]) {
    const evaluator = compile([{ target: 'bone', id: 'root', property: 'rotation',
      keys: [{ time: 0, value: 0 }, { time: 2, value: sign * 4 * Math.PI }] }]);
    near(evaluator.evaluate(0.25).bonePose.root![1], sign);
    near(evaluator.evaluate(0.5).bonePose.root![0], -1);
    near(evaluator.evaluate(2).bonePose.root![0], 1);
  }
});

test('outgoing stepped easing changes exactly at keys; sparse tracks hold endpoints', () => {
  const evaluator = compile([{ target: 'artwork', id: 'shape', property: 'opacity', keys: [
    { time: 0.5, value: 0.2, easing: 'stepped' }, { time: 1.5, value: 0.9 },
  ] }]);
  for (const time of [0, 0.5, 1, 1.499999]) near(evaluator.evaluate(time).artwork.shape!.opacity, 0.2);
  for (const time of [1.5, 2, 20]) near(evaluator.evaluate(time).artwork.shape!.opacity, 0.9);
  near(compile([{ target: 'bone', id: 'root', property: 'x', keys: [{ time: 1, value: 7 }] }])
    .evaluate(0).bonePose.root![4], 7);
});

test('cubic easing inverts time coordinate, including flat derivatives', () => {
  const evaluator = compile([{ target: 'bone', id: 'root', property: 'x', keys: [
    { time: 0, value: 0, easing: { kind: 'cubic', x1: 0, y1: 0, x2: 0, y2: 1 } },
    { time: 2, value: 1 },
  ] }]);
  // x(t)=t^3: elapsed 1/8 means parameter 1/2, y=1/2.
  near(evaluator.evaluate(0.25).bonePose.root![4], 0.5);
  near(evaluator.evaluate(0).bonePose.root![4], 0);
  near(evaluator.evaluate(2).bonePose.root![4], 1);
});

test('easing may dip and overshoot, except where the value cannot go there', () => {
  const track = (property: 'x' | 'scaleX' | 'opacity', from: number, to: number, y1: number, y2: number) => ({ target: 'artwork' as const, id: 'shape', property,
    keys: [{ time: 0, value: from, easing: { kind: 'cubic' as const, x1: 0.34, y1, x2: 0.64, y2 } }, { time: 1, value: to }] });
  const peak = Math.max(...Array.from({ length: 101 }, (_, i) => compile([track('x', 0, 10, 1.56, 1)]).sample(i / 100).artwork['shape']!.x));
  assert.ok(peak > 10.5 && peak < 11.5, String(peak));
  near(compile([track('x', 0, 10, 1.56, 1)]).sample(1).artwork['shape']!.x, 10);
  assert.ok(compile([track('x', 0, 10, -1, 1)]).sample(0.2).artwork['shape']!.x < 0);
  assert.throws(() => compile([track('x', 0, 1, 2.01, 1)]), /control Y/); assert.throws(() => compile([track('x', 0, 1, 0, -1.01)]), /control Y/);
  assert.throws(() => compile([track('opacity', 0, 1, 1.56, 1)]), /Opacity easing cannot overshoot/);
  compile([track('scaleX', 1, 0.5, 1.56, 1)]);
  assert.throws(() => compile([track('scaleX', 1, 0.05, 2, 1)]), /crosses zero.*overshoots/);
});

test('play-once clamps; loop is half-open and wraps negative pre-roll', () => {
  const evaluator = compile([{ target: 'bone', id: 'root', property: 'x',
    keys: [{ time: 0, value: 0 }, { time: 2, value: 10 }] }]);
  near(evaluator.evaluate(-1).bonePose.root![4], 0);
  near(evaluator.evaluate(5).bonePose.root![4], 10);
  for (const time of [0, 2, 4, -2]) near(evaluator.evaluate(time, true).bonePose.root![4], 0);
  near(evaluator.evaluate(-0.5, true).bonePose.root![4], 7.5);
  near(evaluator.evaluate(1.999999, true).bonePose.root![4], 9.999995);
  for (const value of [NaN, Infinity, -Infinity]) assert.throws(() => evaluator.evaluate(value), /finite/);
});

test('seeking is independent of history and snapshots do not alias authored data', () => {
  const keys = [{ time: 0, value: 0 }, { time: 2, value: 8 }];
  const source = board([{ target: 'bone', id: 'root', property: 'x', keys }]);
  const before = structuredClone(source);
  const evaluator = compileAnimation(source)[0]!;
  const expected = evaluator.evaluate(0.75);
  evaluator.evaluate(2); evaluator.evaluate(-9, true); evaluator.evaluate(1);
  assert.deepEqual(evaluator.evaluate(0.75), expected);
  assert.deepEqual(source, before);
  keys[1]!.value = 100;
  assert.deepEqual(evaluator.evaluate(0.75), expected);
  assert.ok(Object.isFrozen(expected.bonePose.root));
  assert.deepEqual(compile().evaluate(1).artwork.shape!.transform, transform(0, 0));
});

test('clips are scoped per artboard and reject ambiguous or invalid tracks', () => {
  const track: Track = { target: 'bone', id: 'root', property: 'x', keys: [{ time: 0, value: 1 }] };
  assert.throws(() => compile([track, track]), /Duplicate/);
  assert.throws(() => compile([{ ...track, id: 'missing' }]), /Unknown/);
  assert.throws(() => compile([{ ...track, keys: [] }]), /at least one/);
  for (const keys of [
    [{ time: 1, value: 0 }, { time: 1, value: 2 }],
    [{ time: -1, value: 0 }], [{ time: 3, value: 0 }], [{ time: 0, value: NaN }],
  ]) assert.throws(() => compile([{ ...track, keys }]));
  assert.throws(() => compile([], 0), /positive/);
  assert.throws(() => compile([{ target: 'artwork', id: 'shape', property: 'opacity', keys: [{ time: 0, value: 2 }] }]), /opacity/);
  assert.throws(() => compile([{ ...track, keys: [{ time: 0, value: 0,
    easing: { kind: 'cubic', x1: -1, y1: 0, x2: 1, y2: 1 } }] }]), /control/);
  const source = board();
  const clip = source.clips[0]!;
  assert.throws(() => compileAnimation({ ...source, clips: [clip, clip] }), /unique/);
  const second: AnimationClip = { ...clip, id: 'second', name: 'Other' };
  assert.equal(compileAnimation({ ...source, clips: [clip, second] }).length, 2);
  assert.equal(compileAnimation({ ...source, artboardId: 'other' })[0]!.name, 'Turn');
});

test('crossfade blending interpolates sampled values linearly, keeps unwrapped turns and rejects mismatched targets', () => {
  const [a, b] = compileAnimation({ ...board(), clips: [
    { id: 'a', name: 'A', duration: 2, tracks: [{ target: 'bone', id: 'root', property: 'rotation', keys: [{ time: 0, value: 0 }] }] },
    { id: 'b', name: 'B', duration: 2, tracks: [{ target: 'bone', id: 'root', property: 'rotation', keys: [{ time: 0, value: 2 * Math.PI }] },
      { target: 'artwork', id: 'shape', property: 'opacity', keys: [{ time: 0, value: 0.2 }] }] },
  ] });
  const from = a!.sample(0.5), to = b!.sample(1);
  assert.deepEqual(blendClipValues(from, to, 0), { ...from, time: 1 });
  assert.deepEqual(blendClipValues(from, to, 1), to);
  const half = blendClipValues(from, to, 0.5);
  assert.equal(half.time, 1);
  assert.equal(half.bones.root!.rotation, Math.PI, 'a full authored turn blends through π, not the shortest path');
  assert.ok(Math.abs(half.artwork.shape!.opacity - 0.5) < 1e-12);
  assert.deepEqual(blendClipValues(from, to, 7), to, 'weights clamp to [0,1]');
  assert.throws(() => blendClipValues({ ...from, bones: {} }, to, 0.5), /different targets: root/);
  assert.deepEqual({ ...a!.evaluate(0.5).bonePose }, Object.fromEntries(Object.entries(from.bones).map(([id, v]) => [id, transform(v.x, v.y, v.rotation, v.scaleX, v.scaleY)])));
});

test('scale tracks reject zero and continuous sign changes while allowing stepped reflections', () => {
  const bone = { target: 'bone', id: 'root', property: 'scaleX' } as const;
  assert.throws(() => compile([{ ...bone, keys: [{ time: 0, value: 0 }] }]), /bone root scaleX at 0s.*nonzero/);
  const artwork = { target: 'artwork', id: 'shape', property: 'scaleY' } as const;
  assert.throws(() => compile([{ ...artwork, keys: [{ time: 0, value: -0 }] }]), /artwork shape scaleY at 0s.*nonzero/);
  for (const easing of ['linear', { kind: 'cubic', x1: 0.2, y1: 0.2, x2: 0.8, y2: 0.8 }] as const) {
    assert.throws(() => compile([{ ...bone, keys: [{ time: 0, value: 1, easing }, { time: 1, value: -1 }] }]), /crosses zero.*stepped/i);
  }
  const reflected = compile([{ ...artwork, keys: [{ time: 0, value: 1, easing: 'stepped' }, { time: 1, value: -1 }, { time: 2, value: -2 }] }]);
  assert.equal(reflected.sample(0.99).artwork.shape!.scaleY, 1);
  assert.equal(reflected.sample(1).artwork.shape!.scaleY, -1);
  assert.equal(reflected.sample(1.5).artwork.shape!.scaleY, -1.5);
  const from = reflected.sample(0);
  const to = reflected.sample(2);
  near(blendClipValues(from, to, 0.25).artwork.shape!.scaleY, 1.25);
  near(blendClipValues(from, to, 0.5).artwork.shape!.scaleY, -1.5);
});
