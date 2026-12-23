import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animationDefaults, decomposeTransform } from '../src/animation/authoring.ts';
import type { KeyReference } from '../src/animation/authoring.ts';
import { compileAnimation, insertSample, sameKeyTime, sampleTrack } from '../src/animation/clips.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Affine } from '../src/math/affine.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgScene } from '../src/scene/types.ts';
import { captureTransformKeys, keyPose, localPivot, setPivot, stageArtworkKeys, stageBoneKeys } from '../src/animation/stage-authoring.ts';
import { evaluateAnimationPreview } from '../src/animation/preview.ts';
import { evaluateRig } from '../src/rig/authoring.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import { parsePath } from '../src/import/path.ts';
import { ArtworkWorkspace } from '../src/editor/workspace.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';

/** The strict codec is the arbiter of a coherent document: bindings, palettes, clips and allocators must all agree. */
function encodeDocument(doc: ArtworkDocument): void {
  const workspace = new ArtworkWorkspace(); workspace.add(doc, 'Board', { filename: 'a.svg', originalSource: '<svg/>' });
  decodeProject(encodeProject(workspace.capture()));
}

const PAINT: PaintStyle = Object.freeze({
  fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: Object.freeze([]), dashOffset: 0,
});
function leaf(id: string, overrides: Partial<PathNode> = {}): PathNode {
  return Object.freeze({
    id, sourceId: null, name: id, kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
    commands: Object.freeze([{ type: 'M' as const, x: 0, y: 0 }]), ...overrides,
  });
}
function group(id: string, children: readonly SceneNode[], overrides: Partial<GroupNode> = {}): GroupNode {
  return Object.freeze({
    id, sourceId: null, name: id, kind: 'group', children: Object.freeze([...children]), transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null, ...overrides,
  });
}
function scene(children: readonly SceneNode[] = [leaf('a'), leaf('b')]): SvgScene {
  return Object.freeze({
    width: 100, height: 100, viewBox: Object.freeze({ minX: 0, minY: 0, width: 100, height: 100 }),
    preserveAspectRatio: 'none', root: group('root', children), title: '', description: '', clipPaths: Object.freeze([]),
  });
}
function document(source = scene()): ArtworkDocument {
  const doc = new ArtworkDocument(source);
  doc.createBone(null, { x: 10, y: 20 }, { x: 30, y: 20 });
  doc.setAnimating(true);
  doc.createClip('Walk');
  return doc;
}
function nearMatrix(actual: Affine, expected: Affine): void {
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-9, `${index}: ${value} != ${expected[index]}`));
}

test('Animate is view state, forces Pose, and prevents direct posing and active-gesture edits', () => {
  const doc = new ArtworkDocument(scene());
  assert.deepEqual(doc.clips, []);
  assert.equal(Object.isFrozen(doc.clips), true);
  assert.throws(() => doc.createClip('Walk'), /Animate/);
  doc.createBone(null, { x: 0, y: 0 }, { x: 10, y: 0 });
  doc.setMode('pose');
  doc.beginBoneGesture('bone-1', 'Pose');
  assert.throws(() => doc.setAnimating(true), /gesture/);
  doc.cancelGesture();
  doc.setAnimating(true);
  assert.equal(doc.mode, 'pose');
  assert.equal(doc.animating, true);
  assert.throws(() => doc.setBoneLocal('bone-1', IDENTITY), /timeline/);
  assert.throws(() => doc.resetPose(), /timeline/);
  assert.throws(() => doc.beginBoneGesture('bone-1', 'Pose'), /timeline/);
  const history = doc.undoLabel;
  doc.setAnimating(false);
  assert.equal(doc.mode, 'pose');
  assert.equal(doc.undoLabel, history);
  doc.setAnimating(true);
  doc.setMode('pose');
  assert.equal(doc.animating, false);
  assert.throws(() => doc.createClip('Walk'), /Animate/);
  doc.setMode('setup');
  doc.select(['a']);
  doc.beginGesture('Move');
  assert.throws(() => doc.createClip('Walk'), /gesture/);
  doc.cancelGesture();
});

test('clip commands share undo, restore immutable snapshots and never reuse IDs on branches', () => {
  const doc = document();
  const initial = doc.clips;
  assert.equal(initial[0]!.id, 'clip-1');
  assert.equal(initial[0]!.duration, 2);
  assert.equal(doc.renameClip('clip-1', 'Run'), true);
  assert.equal(doc.setClipDuration('clip-1', 3), true);
  assert.equal(doc.undo(), true);
  assert.equal(doc.clips[0]!.duration, 2);
  assert.equal(doc.undo(), true);
  assert.equal(doc.clips, initial);
  assert.equal(doc.redo(), true);
  assert.equal(doc.clips[0]!.name, 'Run');
  assert.equal(doc.deleteClip('clip-1'), true);
  assert.equal(doc.clips.length, 0);
  doc.undo();
  assert.equal(doc.clips[0]!.name, 'Run');
  doc.undo();
  doc.undo();
  assert.equal(doc.clips.length, 0);
  doc.createClip('New branch');
  assert.equal(doc.clips[0]!.id, 'clip-2');
  assert.equal(doc.canRedo, false);
  const imported = new ArtworkDocument(scene());
  assert.equal(imported.clips.length, 0);
  imported.setAnimating(true);
  imported.createClip('Fresh');
  assert.equal(imported.clips[0]!.id, 'clip-1');
});

test('no-op and invalid clip commands preserve redo and reject invalid names and durations atomically', () => {
  const doc = document();
  doc.renameClip('clip-1', 'Run');
  doc.undo();
  const before = doc.clips;
  assert.equal(doc.renameClip('clip-1', 'Walk'), false);
  assert.equal(doc.setClipDuration('clip-1', 2), false);
  for (const action of [
    () => doc.createClip(''), () => doc.createClip('Walk'), () => doc.renameClip('clip-1', '   '),
    () => doc.renameClip('absent', 'Run'), () => doc.deleteClip('absent'),
    () => doc.setClipDuration('clip-1', 0), () => doc.setClipDuration('clip-1', Infinity),
  ]) {
    assert.throws(action);
    assert.equal(doc.clips, before);
    assert.equal(doc.canRedo, true);
  }
  doc.redo();
  assert.equal(doc.clips[0]!.name, 'Run');
  doc.createClip('Other');
  assert.throws(() => doc.renameClip('clip-1', 'Other'), /already named “Other”/);
});

test('numeric keys replace in place, freeze caller easing, and retain redo for identical insertion', () => {
  const doc = document();
  const easing = { kind: 'cubic' as const, x1: 0.25, y1: 0, x2: 0.75, y2: 1 };
  assert.equal(doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 0, easing), true);
  const stored = doc.clips;
  easing.x1 = 0.5;
  const key = stored[0]!.tracks[0]!.keys[0]!;
  assert.ok(key.easing && typeof key.easing === 'object');
  assert.equal(key.easing.x1, 0.25);
  for (const item of [stored, stored[0]!, stored[0]!.tracks, stored[0]!.tracks[0]!, stored[0]!.tracks[0]!.keys, key, key.easing]) {
    assert.equal(Object.isFrozen(item), true);
  }
  assert.throws(() => Object.assign(key, { value: 8 }), TypeError);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 2, 'stepped');
  assert.equal(doc.clips[0]!.tracks[0]!.keys.length, 1);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.value, 2);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.easing, 'stepped');
  doc.undo();
  assert.equal(doc.clips, stored);
  assert.equal(doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 0,
    { kind: 'cubic', x1: 0.25, y1: 0, x2: 0.75, y2: 1 }), false);
  assert.equal(doc.canRedo, true);
  doc.redo();
  assert.equal(key.value, 0);
});

test('all key properties validate through the evaluator with no partial changes or redo loss', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 1, 0.4);
  doc.undo();
  const before = doc.clips;
  for (const action of [
    () => doc.insertKey('clip-1', 'artwork', 'missing', 'x', 0, 1),
    () => doc.insertKey('clip-1', 'bone', 'missing', 'x', 0, 1),
    () => doc.insertKey('clip-1', 'bone', 'bone-1', 'opacity', 0, 1),
    () => doc.insertKey('clip-1', 'artwork', 'root', 'x', 0, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', -1, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 3, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', NaN, 1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, Infinity),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, 1.1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, -0.1),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 1, { kind: 'cubic', x1: 2, y1: 0, x2: 1, y2: 1 }),
    () => doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 1, { kind: 'cubic', x1: 0, y1: NaN, x2: 1, y2: 1 }),
  ]) {
    assert.throws(action);
    assert.equal(doc.clips, before);
    assert.equal(doc.canRedo, true);
  }
  doc.redo();
  assert.throws(() => doc.setClipDuration('clip-1', 0.5), /after 0\.5 s/);
  assert.equal(doc.setClipDuration('clip-1', 1), true);
  for (const property of ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const) {
    doc.insertKey('clip-1', 'bone', 'bone-1', property, 0, 2);
    doc.insertKey('clip-1', 'artwork', 'b', property, 0, 3);
  }
  assert.equal(doc.clips[0]!.tracks.length, 11);
});

test('retiming frame 3 to 11 replaces one key and preserves real subframes', () => {
  const doc = document(), at = 11/30;
  doc.insertKey('clip-1','artwork','a','x',3/30,30);
  doc.updateKeys('clip-1',[{track:0,time:3/30}],{time:at});
  const keys = () => doc.clips[0]!.tracks[0]!.keys;
  assert.equal(keys()[1]!.time,at);
  doc.insertKey('clip-1','artwork','a','x',at,55);
  doc.insertKey('clip-1','artwork','a','x',at-Number.EPSILON,60);
  doc.insertKey('clip-1','artwork','a','x',at+0.00001,70);
  assert.deepEqual(keys().map(k=>k.value),[0,60,70]);
  for (const duplicate of [false,true]) {
    assert.throws(()=>doc.updateKeys('clip-1',[{track:0,time:0}],{time:at+Number.EPSILON},duplicate),/overlap/);
  }
  doc.insertKey('clip-1','artwork','a','x',0.8799999999992543,100);
  doc.insertKey('clip-1','artwork','a','x',0.88,125);
  assert.deepEqual(keys().map(k=>k.value),[0,60,70,125]);
});

test('numeric center rotation holds a transformed point under a nested reflected parent and preserves full turns', () => {
  const doc = document(scene([group('parent',[leaf('a',{transform:transform(7,2,.1)})],{transform:transform(18,9,.5,-2,3)})]));
  const world = (time:number) => evaluateAnimationPreview(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips[0]!,time).artwork.get('a')!.world;
  const before = world(0), point = {x:23,y:19}, center = transformPoint(before,point);
  const angle = 2.5*Math.PI;
  const pivot = localPivot(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips[0]!,1,'a',center);
  doc.insertKey('clip-1','artwork','a','rotation',1,angle);
  doc.setClipKeys(setPivot(doc.clips[0]!,'a','rotation',pivot));
  nearMatrix(world(0),before);
  const check = () => {
    for (const time of [.1,.25,.5,.75,1]) {
      const after = transformPoint(world(time),point);
      assert.ok(Math.hypot(center.x-after.x,center.y-after.y)<1e-8);
    }
  };
  check();
  assert.deepEqual(doc.clips[0]!.tracks.map(t=>t.property),['rotation']);
  assert.equal(doc.clips[0]!.tracks[0]!.keys.at(-1)!.value,angle);
  doc.setClipKeys(captureTransformKeys(doc.scene,doc.rig,doc.clips[0]!,.5,[{target:'artwork',id:'a'}]));
  check();
  const moved = stageArtworkKeys(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips[0]!,.5,['a'],transform(25,-12));
  doc.setClipKeys(moved);
  const after = transformPoint(world(.5),point);
  assert.ok(Math.hypot(center.x+25-after.x,center.y-12-after.y)<1e-8);
});

test('stage turns keep direction and full revolutions, and several layers orbit one center', () => {
  const about = (c:{x:number;y:number}, angle:number, scale = 1) =>
    multiply(multiply(transform(c.x,c.y),transform(0,0,angle,scale,scale)),transform(-c.x,-c.y));
  // One plain layer and one inside a mirrored parent, whose local rotation runs the other way.
  const doc = document(scene([leaf('a',{transform:transform(7,2)}),group('mirror',[leaf('b')],{transform:transform(90,9,.5,-2,2)})]));
  const world = (id:string,time:number) => evaluateAnimationPreview(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips[0]!,time).artwork.get(id)!.world;
  const center = {x:40,y:30}, rest = {a:world('a',0),b:world('b',0)}, seed = doc.clips[0]!;
  for (const turn of [240,-240,360,720].map(degrees => degrees*Math.PI/180)) {
    doc.setClipKeys(stageArtworkKeys(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,seed,1,['a','b'],about(center,turn),center,turn));
    assert.deepEqual(doc.clips[0]!.tracks.map(t=>t.property),['rotation','rotation'],'no position tracks');
    for (const [i,sign] of [1,-1].entries()) {
      const keys = doc.clips[0]!.tracks[i]!.keys;
      assert.ok(Math.abs(keys[1]!.value-keys[0]!.value-sign*turn)<1e-9);
    }
    for (const time of [.25,.5,.9]) for (const id of ['a','b'] as const) nearMatrix(world(id,time),multiply(about(center,turn*time),rest[id]));
    doc.undo();
  }
  // Scaling after a turn keeps the shared center fixed too, and clearing the scale leaves no residue.
  const half = Math.PI/2;
  doc.setClipKeys(stageArtworkKeys(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,seed,1,['a','b'],about(center,half),center,half));
  const turned = [.5,1].map(time => world('b',time));
  doc.setClipKeys(stageArtworkKeys(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips[0]!,1,['a','b'],about(center,0,2),center));
  assert.ok(doc.clips[0]!.tracks.every(t => t.property !== 'x' && t.property !== 'y'));
  for (const id of ['a','b'] as const) nearMatrix(world(id,1),multiply(about(center,half,2),rest[id]));
  for (const id of ['a','b'] as const) nearMatrix(world(id,.5),multiply(about(center,half/2,1.5),rest[id]));
  const scales = doc.clips[0]!.tracks.flatMap((t,track) => t.property.startsWith('scale') ? t.keys.map(key => ({track,time:key.time})) : []);
  doc.deleteKeys('clip-1',scales);
  [.5,1].forEach((time,i) => nearMatrix(world('b',time),turned[i]!));
});

test('keying a mirrored scale steps instead of crossing zero, and errors name the layer', () => {
  const doc = document();
  doc.insertKey('clip-1','artwork','a','scaleX',1,-1);
  const keys = () => doc.clips[0]!.tracks[0]!.keys.map(key => [key.time,key.value,key.easing ?? 'linear']);
  assert.deepEqual(keys(),[[0,1,'stepped'],[1,-1,'linear']]);
  doc.insertKey('clip-1','artwork','a','scaleX',1.5,-2);
  doc.updateKeys('clip-1',[{track:0,time:1.5}],{value:2});
  assert.deepEqual(keys(),[[0,1,'stepped'],[1,-1,'stepped'],[1.5,2,'linear']]);
  assert.throws(() => doc.updateKeys('clip-1',[{track:0,time:0}],{easing:'linear'}),/^Error: “a” Scale X crosses zero/);
  assert.throws(() => doc.insertKey('clip-1','artwork','a','scaleX',1,0),/“a” Scale X at 1s must have a nonzero scale/);
});

test('shortening a clip names the keys in the way', () => {
  const doc = document();
  doc.insertKey('clip-1','artwork','a','x',1.5,10);
  assert.throws(() => doc.setClipDuration('clip-1',1),/1 key is after 1 s; the last is “a” at 1\.5 s/);
  assert.equal(doc.setClipDuration('clip-1',1.5),true);
});

test('multi-key moves preserve relative offsets across tracks and reject collisions atomically', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 0);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0.5, 5);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 1.5, 15);
  doc.insertKey('clip-1', 'artwork', 'b', 'y', 0.25, 2);
  const keys: readonly KeyReference[] = Object.freeze([
    Object.freeze({ track: 1, time: 0.25 }), Object.freeze({ track: 0, time: 0 }), Object.freeze({ track: 0, time: 0.5 }),
  ]);
  const before = doc.clips;
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: 1 }), /Key times/);
  assert.equal(doc.clips, before);
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: -0.1 }), /outside the clip/);
  assert.equal(doc.updateKeys('clip-1', keys, { time: 0.25 }), true);
  assert.deepEqual(doc.clips[0]!.tracks[0]!.keys.map(key => key.time), [0.25, 0.75, 1.5]);
  assert.deepEqual(doc.clips[0]!.tracks[1]!.keys.map(key => key.time), [0, 0.5]);
  doc.undo();
  assert.equal(doc.clips, before);
  assert.equal(doc.updateKeys('clip-1', keys, {}), false);
  assert.equal(doc.canRedo, true);
  doc.redo();
  assert.deepEqual(keys.map(key => key.time), [0.25, 0, 0.5]);
});

test('duplication requires a different free time and never overwrites source or destination keys', () => {
  const doc = document();
  doc.insertKey('clip-1', 'bone', 'bone-1', 'x', 0, 10, 'stepped');
  doc.insertKey('clip-1', 'bone', 'bone-1', 'x', 1, 20);
  const keys = [{ track: 0, time: 0 }];
  const before = doc.clips;
  assert.throws(() => doc.updateKeys('clip-1', keys, {}, true), /different time/);
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: 0 }, true), /different time/);
  assert.throws(() => doc.updateKeys('clip-1', keys, { time: 1 }, true), /Key times/);
  assert.equal(doc.clips, before);
  assert.equal(doc.updateKeys('clip-1', keys, { time: 0.5, value: 15, easing: 'linear' }, true), true);
  assert.deepEqual(doc.clips[0]!.tracks[0]!.keys.map(key => [key.time, key.value, key.easing]),
    [[0, 10, 'stepped'], [0.5, 15, 'linear'], [1, 20, 'linear']]);
  doc.undo();
  assert.equal(doc.clips, before);
  doc.redo();
  assert.equal(doc.clips[0]!.tracks[0]!.keys.length, 3);
});

test('key updates and deletion validate references, deduplicate selection, and remove empty tracks', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, 0.5);
  doc.insertKey('clip-1', 'artwork', 'b', 'x', 0, 3);
  const before = doc.clips;
  for (const keys of [[{ track: 0, time: 0.1 }], [{ track: 5, time: 0 }], [{ track: 0.5, time: 0 }]]) {
    assert.throws(() => doc.updateKeys('clip-1', keys, { value: 0.1 }), /Unknown.*key/);
    assert.throws(() => doc.deleteKeys('clip-1', keys), /Unknown.*key/);
    assert.equal(doc.clips, before);
  }
  assert.throws(() => doc.updateKeys('clip-1', [{ track: 0, time: 0 }, { track: 1, time: 0 }], { value: 2 }));
  assert.equal(doc.clips, before);
  assert.equal(doc.updateKeys('clip-1', [], { value: 9 }), false);
  assert.equal(doc.deleteKeys('clip-1', []), false);
  assert.equal(doc.updateKeys('clip-1', [{ track: 0, time: 0 }], { value: 0.7, easing: 'stepped' }), true);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.value, 0.7);
  assert.equal(doc.deleteKeys('clip-1', [{ track: 0, time: 0 }, { track: 0, time: 0 }]), true);
  assert.equal(doc.clips[0]!.tracks.length, 1);
  assert.equal(doc.clips[0]!.tracks[0]!.id, 'b');
  doc.undo();
  assert.equal(doc.clips[0]!.tracks.length, 2);
  doc.undo();
  assert.equal(doc.clips, before);
});

test('hidden and locked targets, ancestors, and locked descendants protect timeline authoring', () => {
  const doc = document(scene([
    group('hidden', [leaf('hidden-child')], { visible: false }),
    group('locked', [leaf('locked-child')], { locked: true }),
    group('parent', [leaf('protected', { locked: true }), leaf('free')]),
  ]));
  for (const id of ['hidden', 'hidden-child', 'locked', 'locked-child', 'protected']) {
    assert.throws(() => doc.insertKey('clip-1', 'artwork', id, 'opacity', 0, 0.5), /hidden|locked/);
  }
  assert.throws(() => doc.insertKey('clip-1', 'artwork', 'parent', 'x', 0, 2), /locked/);
  assert.equal(doc.insertKey('clip-1', 'artwork', 'parent', 'opacity', 0, 0.5), true);
  doc.insertKey('clip-1', 'artwork', 'free', 'x', 0, 1);
  doc.setMode('setup');
  doc.setLocked('free', true);
  doc.setAnimating(true);
  const before = doc.clips;
  assert.throws(() => doc.updateKeys('clip-1', [{ track: 1, time: 0 }], { value: 2 }), /locked/);
  assert.throws(() => doc.deleteKeys('clip-1', [{ track: 1, time: 0 }]), /locked/);
  assert.equal(doc.clips, before);
});

test('structural deletion prunes all clips in the same history transaction and undo restores tracks', () => {
  const doc = document(scene([group('g', [leaf('a')]), leaf('b')]));
  doc.setMode('setup');
  doc.createBone('bone-1', { x: 30, y: 20 }, { x: 40, y: 20 });
  doc.setAnimating(true);
  for (const name of ['Walk', 'Run']) {
    if (name === 'Run') doc.createClip(name);
    const clipId = doc.clips.at(-1)!.id;
    doc.insertKey(clipId, 'bone', 'bone-1', 'x', 0, 10);
    doc.insertKey(clipId, 'bone', 'bone-2', 'rotation', 1, 1);
    doc.insertKey(clipId, 'artwork', 'a', 'x', 0, 2);
    doc.insertKey(clipId, 'artwork', 'b', 'opacity', 0, 0.7);
  }
  const authored = doc.clips;
  doc.setMode('setup');
  doc.deleteBone('bone-1');
  assert.equal(doc.clips.every(clip => clip.tracks.length === 2), true);
  doc.undo();
  assert.equal(doc.clips, authored);
  assert.equal(doc.rig.bones.length, 2);
  doc.select(['g']);
  doc.remove();
  assert.equal(doc.clips.every(clip => clip.tracks.length === 3 && !clip.tracks.some(track => track.id === 'a')), true);
  doc.undo();
  assert.equal(doc.clips, authored);
  assert.equal(doc.nodes.has('a'), true);
  doc.redo();
  assert.equal(doc.nodes.has('a'), false);
});

/** Two bones with a rigid square on each, a weighted bar across both, and keys on every kind of channel. */
function character(): ArtworkDocument {
  const square = { commands: parsePath('M0 0H8V8H0Z') };
  const doc = new ArtworkDocument(scene([group('body', [leaf('upper', { ...square, transform: transform(15, 16) }), leaf('lower', { ...square, transform: transform(40, 16) }),
    leaf('bar', { commands: parsePath('M8 14H52V26H8Z') })]), leaf('prop')]));
  doc.createBone(null, { x: 10, y: 20 }, { x: 30, y: 20 }); doc.createBone('bone-1', { x: 30, y: 20 }, { x: 50, y: 20 });
  doc.select(['upper']); doc.bindRigid('bone-1'); doc.select(['lower']); doc.bindRigid('bone-2'); doc.select(['bar']); doc.bindWeighted(4);
  doc.setAnimating(true); doc.createClip('Walk');
  doc.insertKey('clip-1', 'bone', 'bone-1', 'x', 0, 10); doc.insertKey('clip-1', 'bone', 'bone-1', 'x', 1, 25);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 1, 0.4); doc.insertKey('clip-1', 'bone', 'bone-2', 'rotation', 1, 7);
  doc.insertKey('clip-1', 'bone', 'bone-2', 'x', 1, 24); doc.insertKey('clip-1', 'bone', 'bone-2', 'scaleX', 1, 1.5);
  doc.setMode('setup'); doc.select(['body']);
  return doc;
}
function outline(doc: ArtworkDocument, seconds: number): { x: number; y: number }[] {
  const frame = evaluateAnimationPreview(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, doc.clips[0]!, seconds);
  const body = frame.artwork.get('body')!.transform;
  return [...['upper', 'lower'].flatMap(id => [{ x: 0, y: 0 }, { x: 8, y: 8 }].map(point => transformPoint(multiply(body, frame.artwork.get(id)!.transform), point))),
    ...frame.weighted.get('bar')!.parts[0]!.contours.flat()];
}

test('moving a whole character carries skeleton and animation, and can be turned off', () => {
  for (const delta of [transform(12, -7), multiply(transform(5, 9), [1.5, 0, 0, 1.5, 0, 0] as Affine)]) {
    const doc = character();
    doc.setAnimating(true); doc.insertKey('clip-1', 'artwork', 'body', 'x', 1, 9); doc.setMode('setup');
    const before = [0, 0.5, 1].map(time => outline(doc, time)), bones = evaluateRig(doc.rig, 'setup');
    assert.deepEqual(doc.followingSkeletons(), ['bone-1']);
    doc.transform(delta, 'Move', true);
    evaluateRig(doc.rig, 'setup').forEach((bone, index) => {
      const expected = transformPoint(delta, bones[index]!.end);
      assert.ok(Math.hypot(bone.end.x - expected.x, bone.end.y - expected.y) < 1e-9);
    });
    [0, 0.5, 1].forEach((time, index) => outline(doc, time).forEach((point, corner) => {
      const expected = transformPoint(delta, before[index]![corner]!);
      assert.ok(Math.hypot(point.x - expected.x, point.y - expected.y) < 1e-8, `t=${time} corner ${corner}`);
    }));
    doc.undo();
    assert.deepEqual([0, 0.5, 1].map(time => outline(doc, time)), before);
  }
  const doc = character(), rig = doc.rig;
  doc.transform(transform(5, 0)); assert.equal(doc.rig, rig, 'The skeleton stays when asked to');
  doc.undo(); doc.transform([2, 0, 0, 1, 0, 0], 'Stretch', true); assert.equal(doc.rig, rig, 'Stretching leaves bones alone');
  doc.undo(); doc.select(['bar']); assert.deepEqual(doc.followingSkeletons(), [], 'One piece of a character never drags its skeleton');
  doc.select(['prop']); assert.deepEqual(doc.followingSkeletons(), []);
});

/** Setup and animated outline of a character whose layers and bones have new IDs. */
function outlineOf(doc: ArtworkDocument, id: string, clip: number, seconds: number): { x: number; y: number }[] {
  const body = doc.nodes.get(id) as GroupNode, [upper, lower, bar] = body.children.map(child => child.id);
  const frame = evaluateAnimationPreview(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, doc.clips[clip]!, seconds);
  const world = multiply(doc.scene.root.transform, frame.artwork.get(id)!.transform);
  return [...[upper!, lower!].flatMap(leafId => [{ x: 0, y: 0 }, { x: 8, y: 8 }].map(point => transformPoint(multiply(world, frame.artwork.get(leafId)!.transform), point))),
    ...frame.weighted.get(bar!)!.parts[0]!.contours.flat()];
}
function nearPoints(actual: readonly { x: number; y: number }[], expected: readonly { x: number; y: number }[], delta: Affine = IDENTITY): void {
  assert.equal(actual.length, expected.length);
  expected.forEach((point, index) => { const moved = transformPoint(delta, point);
    assert.ok(Math.hypot(actual[index]!.x - moved.x, actual[index]!.y - moved.y) < 1e-8, `${index}`); });
}

test('flipping a character mirrors skeleton, pose and every kind of key', () => {
  for (const delta of [[-1, 0, 0, 1, 90, 0], [1, 0, 0, -1, 0, 70], [-1.5, 0, 0, 1.5, 90, 4]] as Affine[]) {
    const doc = character();
    doc.setAnimating(true);
    doc.insertKey('clip-1', 'artwork', 'body', 'x', 1, 9); doc.insertKey('clip-1', 'artwork', 'body', 'rotation', 1, 0.3);
    doc.insertKey('clip-1', 'artwork', 'lower', 'rotation', 1, 0.2); doc.insertKey('clip-1', 'bone', 'bone-2', 'y', 1, 3);
    doc.setMode('pose'); doc.setBoneLocal('bone-2', transform(20, 0, 0.5)); doc.setMode('setup'); doc.select(['body']);
    const times = [0, 0.3, 0.7, 1], before = times.map(time => outline(doc, time)), clips = doc.clips;
    const posed = evaluateRig(doc.rig, 'pose').map(bone => bone.end);
    doc.transform(delta, 'Flip', true);
    times.forEach((time, index) => nearPoints(outline(doc, time), before[index]!, delta));
    nearPoints(evaluateRig(doc.rig, 'pose').map(bone => bone.end), posed, delta);
    for (const { world } of evaluateRig(doc.rig, 'setup')) assert.ok(world[0] * world[3] - world[1] * world[2] > 0, 'Bones are never reflected themselves');
    encodeDocument(doc);
    doc.undo(); assert.equal(doc.clips, clips);
  }
  // Flipping back returns to the original.
  const doc = character(), before = outline(doc, 1), flip: Affine = [-1, 0, 0, 1, 90, 0];
  doc.transform(flip, 'Flip', true); doc.transform(flip, 'Flip', true); nearPoints(outline(doc, 1), before);
});

test('duplicating a whole character gives it its own bones and keys; copying a part keeps sharing', () => {
  const doc = character(), before = doc.projectState(), times = [0, 0.5, 1], original = times.map(time => outline(doc, time));
  doc.duplicate();
  const copy = doc.selection[0]!;
  assert.deepEqual(doc.rig.bones.map(bone => [bone.id, bone.name, bone.parentId]), [['bone-1', 'Bone 1', null], ['bone-2', 'Bone 2', 'bone-1'],
    ['bone-3', 'Bone 1 copy', null], ['bone-4', 'Bone 2 copy', 'bone-3']]);
  assert.deepEqual(doc.followingSkeletons(), ['bone-3']);
  const delta = transform(12, -30);
  doc.transform(delta, 'Move', true);
  times.forEach((time, index) => { nearPoints(outlineOf(doc, copy, 0, time), original[index]!, delta); nearPoints(outline(doc, time), original[index]!); });
  // Both characters move and animate independently.
  doc.select(['body']); assert.deepEqual(doc.followingSkeletons(), ['bone-1']);
  doc.setAnimating(true); doc.insertKey('clip-1', 'bone', 'bone-4', 'rotation', 1, 0);
  nearPoints(outline(doc, 1), original[2]!);
  encodeDocument(doc);
  doc.undo(); doc.undo(); doc.undo();
  assert.deepEqual(doc.projectState().rig, before.rig); assert.deepEqual(doc.projectState().clips, before.clips);

  doc.setMode('setup'); doc.select(['lower']); doc.duplicate();
  assert.equal(doc.rig.bones.length, 2); assert.equal(doc.bindings.get(doc.selection[0]!)!.boneId, 'bone-2');
});

test('a cut character returns to its waiting skeleton; a deleted skeleton comes back with it', () => {
  const doc = character(), original = outline(doc, 1), copy = doc.copySelection()!;
  doc.remove(); assert.equal(doc.pasteLayers(copy), 'linked');
  assert.deepEqual(doc.rig.bones.map(bone => bone.id), ['bone-1', 'bone-2']); nearPoints(outlineOf(doc, doc.selection[0]!, 0, 1), original);
  doc.pasteLayers(copy); assert.equal(doc.rig.bones.length, 4, 'The second paste is a second character');
  doc.undo(); doc.remove(); doc.deleteBone('bone-1'); assert.equal(doc.rig.bones.length, 0);
  doc.pasteLayers(copy);
  assert.deepEqual(doc.rig.bones.map(bone => bone.name), ['Bone 1', 'Bone 2']); nearPoints(outlineOf(doc, doc.selection[0]!, 0, 1), original);
});

test('a whole character pastes into another artboard with skeleton, weights and animation, as one undo step', () => {
  const source = character();
  source.setAnimating(true); source.insertKey('clip-1', 'artwork', 'body', 'x', 1, 6); source.addClipEvent('clip-1', { time: 1, name: 'step' });
  source.setMode('setup'); source.select(['body']);
  const copy = source.copySelection()!, original = [0, 0.5, 1].map(time => outline(source, time));
  // The target reuses the same bone IDs, has a same-named clip of another length, and places its root differently.
  const base = scene(), target = new ArtworkDocument({ ...base, root: { ...base.root, transform: multiply(transform(7, 3), [2, 0, 0, 2, 0, 0]) } });
  target.createBone(null, { x: 0, y: 0 }, { x: 5, y: 0 }); target.createBone('bone-1', { x: 5, y: 0 }, { x: 9, y: 0 });
  target.select(['a']); target.bindRigid('bone-2');
  target.setAnimating(true); target.createClip('Walk'); target.setClipDuration('clip-1', 5); target.setMode('setup');
  const before = target.projectState();
  assert.equal(target.pasteLayers(copy), 'placed');
  assert.deepEqual(target.clips.map(clip => clip.name), ['Walk', 'Walk copy']); assert.equal(target.clips[1]!.events?.length, 1);
  assert.equal(target.bindings.get('a')!.boneId, 'bone-2');
  assert.deepEqual(target.rig.bones.map(bone => bone.id), ['bone-1', 'bone-2', 'bone-3', 'bone-4']);
  // The keyed group keeps its own coordinates inside a placement group.
  const holder = target.nodes.get(target.selection[0]!) as GroupNode, body = holder.children[0]!.id;
  for (const [index, time] of [0, 0.5, 1].entries()) {
    const frame = evaluateAnimationPreview(target.scene, target.rig, target.bindings, target.weightedBindings, target.clips[1]!, time);
    const parent = multiply(target.scene.root.transform, multiply(frame.artwork.get(holder.id)!.transform, frame.artwork.get(body)!.transform));
    const [upper, lower, bar] = (target.nodes.get(body) as GroupNode).children.map(child => child.id);
    nearPoints([...[upper!, lower!].flatMap(id => [{ x: 0, y: 0 }, { x: 8, y: 8 }].map(point => transformPoint(multiply(parent, frame.artwork.get(id)!.transform), point))),
      ...frame.weighted.get(bar!)!.parts[0]!.contours.flat()], original[index]!);
  }
  encodeDocument(target);
  target.undo();
  assert.deepEqual({ ...target.projectState(), ids: null }, { ...before, ids: null });

  // A part arrives without bones; plain keyed artwork arrives complete.
  source.select(['lower']); assert.equal(target.pasteLayers(source.copySelection()!), 'unrigged'); assert.equal(target.rig.bones.length, 2); assert.equal(target.bindings.size, 1);
  source.select(['prop']); assert.equal(target.pasteLayers(source.copySelection()!), 'placed');
});

test('weighted gradients follow their re-identified definitions into another artboard', () => {
  const gradient = { id: 'grad', sourceId: 'grad', units: 'userSpaceOnUse' as const, transform: IDENTITY,
    x1: { value: 0, unit: 'number' as const }, y1: { value: 0, unit: 'number' as const }, x2: { value: 40, unit: 'number' as const }, y2: { value: 0, unit: 'number' as const },
    stops: [{ offset: 0, color: '#ff0000', opacity: 1 }, { offset: 1, color: '#0000ff', opacity: 1 }] };
  const doc = new ArtworkDocument({ ...scene([leaf('bar', { commands: parsePath('M0 0H40V10H0Z'), paint: { ...PAINT, fill: 'url(#grad)' } })]), linearGradients: [gradient] });
  doc.createBone(null, { x: 0, y: 5 }, { x: 40, y: 5 }); doc.select(['bar']); doc.bindWeighted(4);
  const target = new ArtworkDocument(scene());
  assert.equal(target.pasteLayers(doc.copySelection()!), 'placed');
  const part = target.weightedBindings.get(target.selection[0]!)!.parts[0]!;
  assert.equal(part.fill, `url(#${target.scene.linearGradients![0]!.id})`); assert.equal(part.gradient!.id, target.scene.linearGradients![0]!.id);
  encodeDocument(target);
});

test('editing the rest pose or resting artwork keeps the authored motion relative to it', () => {
  const doc = character(), motion = () => compileAnimation({ artboardId: 'root', defaults: animationDefaults(doc.scene, doc.rig), clips: doc.clips })[0]!.sample(1);
  const relative = (id: string) => { const rest = animationDefaults(doc.scene, doc.rig).bones[id]!, value = motion().bones[id]!; return [value.x - rest.x, value.y - rest.y, value.rotation - rest.rotation, value.scaleX / rest.scaleX]; };
  const close = (actual: number[], expected: number[]) => actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-9, `${actual} vs ${expected}`));
  const first = relative('bone-1'), second = relative('bone-2'), authored = doc.clips;
  doc.beginBoneGesture('bone-2', 'Turn'); doc.previewBone({ kind: 'endpoint', point: { x: 33, y: 45 } });
  doc.previewBone({ kind: 'endpoint', point: { x: 30, y: 45 } }); doc.commitGesture();
  close(relative('bone-2'), second); close(relative('bone-1'), first);
  doc.setBoneLength('bone-1', 35); close(relative('bone-2'), second);
  doc.undo(); doc.undo(); assert.equal(doc.clips, authored);
  doc.setMode('pose'); doc.setBoneLocal('bone-1', transform(1, 2, 1)); assert.equal(doc.clips, authored, 'Posing never touches keys');

  doc.setAnimating(true); doc.insertKey('clip-1', 'artwork', 'prop', 'x', 1, 30); doc.insertKey('clip-1', 'artwork', 'prop', 'opacity', 1, 0.5);
  doc.setMode('setup'); doc.select(['prop']); doc.transform(transform(4, 6));
  const keys = (property: string) => doc.clips[0]!.tracks.find(track => track.id === 'prop' && track.property === property)!.keys.map(key => key.value);
  assert.equal(keys('x').at(-1), 34); assert.equal(keys('opacity').at(-1), 0.5);
});

test('recording poses keys only what moves, yet every recorded pose is reproduced exactly', () => {
  const doc = document();
  doc.setMode('setup'); doc.createBone('bone-1', { x: 30, y: 20 }, { x: 50, y: 20 });
  const rest = Object.fromEntries(doc.rig.bones.map(bone => [bone.id, decomposeTransform(bone.restLocal).values]));
  const turned = (id: string, rotation: number): typeof rest => ({ ...rest, [id]: { ...rest[id]!, rotation } });
  const poses = [[0, turned('bone-1', 0.5)], [0.5, turned('bone-1', 0.5)], [1, rest], [2, turned('bone-2', 1)], [1.5, { ...rest, 'bone-2': { ...rest['bone-2']!, scaleX: 2 } }]] satisfies [number, typeof rest][];
  let clip = keyPose(doc.rig, { id: 'c', name: 'c', duration: 2, tracks: [] }, 0, poses[0]![1]);
  assert.deepEqual(clip.tracks.map(track => [track.id, track.property, track.keys.length]), [['bone-1', 'rotation', 1]]);
  for (const [time, pose] of poses.slice(1)) clip = keyPose(doc.rig, clip, time, pose);
  const sampler = compileAnimation({ artboardId: 'root', defaults: animationDefaults(doc.scene, doc.rig), clips: [clip] })[0]!;
  for (const [time, pose] of poses) for (const id of ['bone-1', 'bone-2']) for (const property of ['x', 'y', 'rotation', 'scaleX', 'scaleY'] as const) {
    assert.ok(Math.abs(sampler.sample(time).bones[id]![property] - pose[id]![property]) < 1e-9, `${id} ${property} at ${time}`);
  }
  // A rest pose leaves a key behind, so it still holds against a later one.
  clip = keyPose(doc.rig, { id: 'c', name: 'c', duration: 2, tracks: [] }, 1, rest);
  assert.ok(clip.tracks[0]!.keys.some(key => key.time === 1));
});

test('duplicating a clip copies keys, length and events beside the original as one undo step', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0.5, 2); doc.setClipDuration('clip-1', 3); doc.addClipEvent('clip-1', { time: 1, name: 'step' });
  doc.createClip('Run');
  assert.equal(doc.duplicateClip('clip-1'), true);
  assert.deepEqual(doc.clips.map(clip => clip.name), ['Walk', 'Walk copy', 'Run']);
  const [source, copy] = doc.clips;
  assert.deepEqual(copy, { ...source, id: copy!.id, name: 'Walk copy' }); assert.notEqual(copy!.id, source!.id);
  doc.insertKey(copy!.id, 'artwork', 'a', 'x', 1, 9); assert.deepEqual(doc.clips[0], source);
  doc.undo(); doc.undo(); assert.equal(doc.clips.length, 2);
});

test('a deleted layer pastes back into its group with attachment, stacking order and animation', () => {
  const doc = document(scene([leaf('a'), group('g', [leaf('b'), leaf('c'), leaf('d')], { transform: transform(5, 5) })]));
  doc.insertKey('clip-1', 'artwork', 'c', 'opacity', 0.5, 1);
  doc.setMode('setup'); doc.select(['c']); doc.bindRigid('bone-1'); doc.select(['d', 'c']);
  const world = (id: string) => evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup').world(id);
  const before = world('c'), copy = doc.copySelection()!;
  doc.remove();
  // The bone moves before the paste; art that is away behaves like art that stayed.
  doc.beginBoneGesture('bone-1', 'Move'); doc.previewBone({ kind: 'delta', delta: transform(3, 4) }); doc.commitGesture();
  assert.equal(doc.pasteLayers(copy), 'linked');
  const children = (doc.nodes.get('g') as GroupNode).children;
  assert.deepEqual(children.map(child => child.name), ['b', 'c', 'd']);
  assert.deepEqual(doc.selection, [children[2]!.id, children[1]!.id]);
  const pasted = children[1]!.id;
  assert.equal(doc.bindings.get(pasted)!.boneId, 'bone-1');
  nearMatrix(world(pasted), before);
  assert.deepEqual(doc.clips[0]!.tracks.map(track => track.id), [pasted]);
  doc.undo(); assert.equal(doc.bindings.size, 0);
  assert.deepEqual((doc.nodes.get('g') as GroupNode).children.map(child => child.id), ['b']);

  // Without its group a layer keeps its place on the artboard; a vanished fading group forces plain artwork.
  doc.select(['g']); doc.remove();
  assert.equal(doc.pasteLayers(copy), 'linked');
  assert.equal(doc.parentId(doc.selection[0]!), 'root');
  nearMatrix(world(doc.selection[0]!), transform(5, 5));
  const faded = document(scene([group('g', [leaf('b')], { opacity: 0.5 })]));
  faded.setMode('setup'); faded.select(['b']); const child = faded.copySelection()!;
  faded.select(['g']); faded.remove();
  assert.equal(faded.pasteLayers(child), 'placed');
  assert.equal(faded.nodes.get(faded.selection[0]!)!.opacity, 0.5);

  // Another artboard gets the layers themselves, not a wrapper group.
  const other = document();
  other.setMode('setup');
  assert.equal(other.pasteLayers(copy), 'placed');
  assert.deepEqual((other.nodes.get('root') as GroupNode).children.map(child => child.name), ['a', 'b', 'c', 'd']);
  // Everything attached to the bone was copied, so the bone came along beside this artboard's own.
  assert.deepEqual([...other.bindings.values()].map(binding => binding.boneId), ['bone-2']);
  // Locked homes stay protected.
  const guarded = document(scene([group('g', [leaf('b')])]));
  guarded.setMode('setup'); guarded.select(['b']); const inside = guarded.copySelection()!;
  guarded.setLocked('g', true);
  assert.throws(() => guarded.pasteLayers(inside), /locked/);
});

test('layers move beside siblings only, as one undoable step', () => {
  const doc = document(scene([leaf('a'), leaf('b'), group('g', [leaf('c')]), leaf('d')]));
  doc.setMode('setup');
  const order = () => (doc.nodes.get('root') as GroupNode).children.map(child => child.id).join('');
  assert.equal(doc.moveBeside('a', 'g', true), true); assert.equal(order(), 'bgad');
  assert.equal(doc.moveBeside('a', 'g', true), false);
  doc.select(['b', 'd']); doc.moveBeside('d', 'g', false); assert.equal(order(), 'bdga'); assert.deepEqual(doc.selection, ['b', 'd']);
  assert.throws(() => doc.moveBeside('c', 'a', true), /own group/);
  doc.undo(); assert.equal(order(), 'bgad'); doc.undo(); assert.equal(order(), 'abgd');
  doc.setLocked('a', true); assert.throws(() => doc.moveBeside('a', 'd', true), /locked/);
});

test('duplication copies artwork tracks, grouping preserves them and animated groups cannot be ungrouped', () => {
  const doc = document();
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 2);
  doc.setMode('setup');
  doc.select(['a']);
  doc.duplicate();
  const authored = doc.clips;
  const [original, copy] = authored[0]!.tracks;
  assert.equal(original!.id, 'a');
  assert.notEqual(copy!.id, 'a');
  assert.deepEqual(copy, { ...original, id: doc.selection[0] });
  doc.select(['a', 'b']);
  doc.group();
  const groupId = doc.selection[0]!;
  assert.equal(doc.clips, authored);
  doc.setAnimating(true);
  doc.insertKey('clip-1', 'artwork', groupId, 'rotation', 0, 1);
  const withGroup = doc.clips;
  doc.setMode('setup');
  assert.throws(() => doc.ungroup(), /animation/i);
  assert.equal(doc.clips, withGroup);
  assert.equal(doc.parentId('a'), groupId);
  doc.undo();
  assert.equal(doc.clips, authored);
});

test('QR decomposition reconstructs shear, reflection and rotation with signed scaleY', () => {
  for (const matrix of [
    [2, 1, 4, 3, 7, -9], [0, -2, -3, 5, -4, 11], [-2, 0, 1, 3, 0, 0],
    multiply(transform(8, 9, 0.7, 2, -3), [1, 0, 1.5, 1, 0, 0]),
  ] as Affine[]) {
    const { values, residual } = decomposeTransform(matrix);
    assert.ok(values.scaleX > 0);
    assert.equal(Math.sign(values.scaleY), Math.sign(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
    nearMatrix(multiply(transform(values.x, values.y, values.rotation, values.scaleX, values.scaleY), residual), matrix);
    assert.equal(Object.isFrozen(values), true);
    assert.equal(Object.isFrozen(residual), true);
  }
  assert.throws(() => decomposeTransform([1, 2, 2, 4, 0, 0]), /singular/);
  assert.throws(() => decomposeTransform([1, 0, 0, 1, NaN, 0]), /finite/);
});

test('rest defaults and compiled seeking ignore transient Pose and preserve shear through the residual adapter', () => {
  const sheared: Affine = Object.freeze([2, 1, 4, 3, 7, -9]);
  const doc = document(scene([leaf('a', { transform: sheared, opacity: 0.8 }), leaf('b')]));
  doc.setMode('pose');
  doc.setBoneLocal('bone-1', transform(100, 200, 1));
  doc.setAnimating(true);
  const defaults = animationDefaults(doc.scene, doc.rig);
  assert.equal(defaults.bones['bone-1']!.x, 10);
  assert.equal(defaults.bones['bone-1']!.y, 20);
  assert.equal(defaults.artwork['root']!.opacity, 1);
  assert.equal(Object.keys(defaults.artwork).length, 3);
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(Object.isFrozen(defaults.bones), true);
  assert.equal(Object.isFrozen(defaults.artwork['a']), true);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0, 0);
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 2, Math.PI);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 0, 7);
  doc.insertKey('clip-1', 'artwork', 'a', 'x', 2, 27);
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 0, 0.8, 'stepped');
  doc.insertKey('clip-1', 'artwork', 'a', 'opacity', 2, 0.2);
  const authored = doc.clips;
  const rig = doc.rig;
  const source = doc.scene;
  const evaluator = compileAnimation({ artboardId: 'root', defaults, clips: doc.clips })[0]!;
  const middle = evaluator.evaluate(1);
  nearMatrix(middle.bonePose['bone-1']!, transform(10, 20, Math.PI / 2));
  nearMatrix(multiply(middle.artwork['a']!.transform, decomposeTransform(sheared).residual), [2, 1, 4, 3, 17, -9]);
  assert.equal(middle.artwork['a']!.opacity, 0.8);
  assert.equal(evaluator.evaluate(2).artwork['a']!.opacity, 0.2);
  nearMatrix(evaluator.evaluate(0).bonePose['bone-1']!, transform(10, 20));
  assert.equal(doc.clips, authored);
  assert.equal(doc.rig, rig);
  assert.equal(doc.scene, source);
  assert.equal(middle.artwork['a']!.opacity, 0.8);
});

test('stage artwork gestures key absolute local values, selected roots only, without mutating rest or Pose', () => {
  const doc = document(scene([group('g', [leaf('a')], { transform: transform(10, 20, Math.PI / 2) })]));
  const rest = doc.scene, rig = doc.rig, original = doc.clips[0]!;
  const edited = stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, original, 1, ['g', 'a'], transform(12, -8));
  // A pure translation keys only the channels it changed.
  assert.deepEqual(edited.tracks.map(track => track.property).sort(), ['x', 'y']);
  assert.ok(edited.tracks.every(track => track.id === 'g' && track.keys[0]!.time === 0 && track.keys[1]!.time === 1));
  nearMatrix(evaluateAnimationPreview(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,edited,0).artwork.get('g')!.world,rest.root.children[0]!.transform);
  const frame = evaluateAnimationPreview(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, edited, 1);
  nearMatrix(frame.artwork.get('g')!.world, multiply(transform(12, -8), rest.root.children[0]!.transform));
  doc.setClipKeys(edited);
  assert.equal(doc.scene, rest); assert.equal(doc.rig, rig);
  assert.equal(doc.undoLabel, 'Set animation keys');
  doc.undo(); assert.equal(doc.clips[0], original);
  doc.redo(); assert.equal(doc.clips[0]!.tracks.length, 2);
});

test('clip gesture previews are cumulative, unsavable while active, cancel/no-op preserve redo and commits validate atomically', () => {
  const doc = document(), clip = doc.clips[0]!;
  doc.insertKey(clip.id, 'artwork', 'a', 'x', 0, 3); doc.undo();
  const before = doc.clips;
  doc.beginClipGesture(clip.id, 'Stage');
  assert.throws(() => doc.projectState(), /gesture/);
  for (const x of [5, 10, 15]) doc.previewClip(stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(x, 0)));
  assert.equal(doc.clips[0]!.tracks.find(track => track.property === 'x')!.keys.at(-1)!.value, 15);
  doc.cancelGesture(); assert.equal(doc.clips, before); assert.equal(doc.canRedo, true);
  doc.beginClipGesture(clip.id, 'Stage'); doc.previewClip(clip);
  assert.equal(doc.commitGesture(), false); assert.equal(doc.canRedo, true);
  doc.setCommitValidator(() => { throw new Error('Project capacity'); });
  assert.throws(() => doc.setClipKeys(stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(5, 0))), /capacity/);
  assert.equal(doc.clips, before); assert.equal(doc.canRedo, true);
  doc.setCommitValidator(null);
  assert.equal(doc.setClipKeys(stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(5, 0))), true);
  assert.equal(doc.canRedo, false);
});

test('first clip gesture preserves redo on cancel, no-op or rejection, then commits clip and keys together', () => {
  const doc = document();
  doc.undo();
  const before = doc.clips;
  const seed = doc.beginClipGesture(null, 'Stage');
  const moved = stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, seed, 0, ['a'], transform(20, 0));
  doc.previewClip(moved);
  doc.cancelGesture();
  assert.equal(doc.clips, before);
  assert.equal(doc.canRedo, true);
  doc.beginClipGesture(null, 'Stage');
  doc.previewClip(moved);
  doc.previewClip(seed);
  assert.equal(doc.commitGesture(), false);
  assert.equal(doc.canRedo, true);
  doc.setCommitValidator(() => { throw new Error('Project capacity'); });
  assert.throws(() => doc.setClipKeys(moved), /capacity/);
  assert.equal(doc.clips, before);
  assert.equal(doc.canRedo, true);
  doc.setCommitValidator(null);
  assert.equal(doc.setClipKeys(moved), true);
  assert.equal(doc.canRedo, false);
  assert.equal(doc.clips[0]!.tracks[0]!.keys[0]!.value, 20);
  doc.undo();
  assert.equal(doc.clips, before);
  doc.redo();
  assert.equal(doc.clips[0]!.id, seed.id);
  doc.createClip('Next');
  assert.notEqual(doc.clips[1]!.id, seed.id);
});

test('unchanged channel and transform keys preserve motion on both sides of the split', () => {
  for (const easing of ['stepped', {kind:'cubic', x1:.42, y1:0, x2:.58, y2:1}, {kind:'cubic', x1:.25, y1:1, x2:.65, y2:0},
    {kind:'cubic', x1:.34, y1:1.56, x2:.64, y2:1}, {kind:'cubic', x1:.68, y1:-.6, x2:.32, y2:1.6}, {kind:'cubic', x1:.3, y1:2, x2:.7, y2:-1}, {kind:'cubic', x1:1, y1:2, x2:0, y2:2}] as const) {
    const doc = document(), id = doc.clips[0]!.id;
    doc.insertKey(id,'artwork','a','x',0,0,easing);
    doc.insertKey(id,'artwork','a','x',1,100);
    const original = doc.clips[0]!.tracks[0]!.keys;
    doc.insertKey(id,'artwork','a','x',.25,sampleTrack(original,.25));
    doc.setClipKeys(captureTransformKeys(doc.scene,doc.rig,doc.clips[0]!,.5,[{target:'artwork',id:'a'}]));
    const edited = doc.clips[0]!.tracks[0]!.keys;
    for (const time of [.25,.5]) assert.ok(edited.some(key => sameKeyTime(key.time, time)));
    for (let frame = 0; frame <= 48; frame++) {
      assert.ok(Math.abs(sampleTrack(original,frame/48) - sampleTrack(edited,frame/48)) < 1e-8, `frame ${frame}`);
    }
  }
});

test('splitting any overshooting curve keeps its motion and stays savable', () => {
  let seed = 7; const random = (): number => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let trial = 0; trial < 300; trial++) {
    const easing = { kind: 'cubic' as const, x1: random(), y1: random() * 3 - 1, x2: random(), y2: random() * 3 - 1 };
    const original = [{ time: 0, value: 5, easing }, { time: 1, value: 12 }], at = Math.round(random() * 23 + 0.5) / 24;
    const edited = insertSample(original, { time: at, value: sampleTrack(original, at) });
    for (const key of edited) if (typeof key.easing === 'object') {
      assert.ok([key.easing.x1, key.easing.x2].every(v => v >= 0 && v <= 1) && [key.easing.y1, key.easing.y2].every(v => v >= -1 && v <= 2), JSON.stringify(key));
    }
    for (let i = 0; i <= 60; i++) assert.ok(Math.abs(sampleTrack(original, i / 60) - sampleTrack(edited, i / 60)) < 1e-6, `${JSON.stringify(easing)} split at ${at}, sample ${i}`);
  }
});

test('overshoot applies to every selected key, while opacity settles', () => {
  const doc = document(), overshoot = { kind: 'cubic' as const, x1: 0.34, y1: 1.56, x2: 0.64, y2: 1 };
  for (const [property, value] of [['x', 10], ['opacity', 0.2]] as const) { doc.insertKey('clip-1', 'artwork', 'a', property, 0, value); doc.insertKey('clip-1', 'artwork', 'a', property, 1, value / 2); }
  doc.updateKeys('clip-1', [{ track: 0, time: 0 }, { track: 1, time: 0 }], { easing: overshoot });
  assert.deepEqual(doc.clips[0]!.tracks.map(track => track.keys[0]!.easing), [overshoot, { ...overshoot, y1: 1 }]);
  encodeDocument(doc);
});

test('Set key preserves signed X scale and rotation at existing and interpolated frames for artwork and bones', () => {
  const doc = document();
  const targets = [{ target: 'artwork', id: 'a' }, { target: 'bone', id: 'bone-1' }] as const;
  for (const { target, id } of targets) {
    doc.insertKey('clip-1', target, id, 'scaleX', 0, -1);
    doc.insertKey('clip-1', target, id, 'scaleX', 2, -3);
    doc.insertKey('clip-1', target, id, 'rotation', 0, 4 * Math.PI);
  }
  for (const time of [0, 1]) {
    const keyed = captureTransformKeys(doc.scene, doc.rig, doc.clips[0]!, time, targets);
    doc.setClipKeys(keyed);
    const sample = compileAnimation({ artboardId: 'root', defaults: animationDefaults(doc.scene, doc.rig), clips: doc.clips })[0]!.sample(time);
    for (const values of [sample.artwork['a']!, sample.bones['bone-1']!]) {
      assert.equal(values.scaleX, -1 - time);
      assert.equal(values.scaleY, 1);
      assert.equal(values.rotation, 4 * Math.PI);
    }
  }
});

test('stage rotations retain full-turn clip channels and explicit Set key preserves an unwrapped sample', () => {
  const doc = document(), id = doc.clips[0]!.id;
  doc.insertKey(id, 'artwork', 'a', 'rotation', 0, Math.PI * 4);
  const clip = doc.clips[0]!;
  const set = captureTransformKeys(doc.scene, doc.rig, clip, 1, [{ target: 'artwork', id: 'a' }]);
  assert.equal(set.tracks.find(track => track.property === 'rotation')!.keys.at(-1)!.value, Math.PI * 4);
  const rotated = stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(0, 0, Math.PI / 4));
  assert.ok(Math.abs(rotated.tracks.find(track => track.property === 'rotation')!.keys.at(-1)!.value - Math.PI * 4.25) < 1e-9);
});

test('bone stage endpoint stretching authors clip channels only and reaches the target with a fixed rest shear', () => {
  const doc = new ArtworkDocument(scene());
  doc.createBone(null, { x: 10, y: 20 }, { x: 30, y: 20 });
  doc.setBoneLocal('bone-1', [1, 0, 0.4, 1, 10, 20]);
  doc.setAnimating(true); doc.createClip('Reach');
  const sceneBefore = doc.scene, rigBefore = doc.rig, clip = doc.clips[0]!;
  const edited = stageBoneKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, 'bone-1', { kind: 'endpoint', point: { x: 50, y: 60 } });
  const frame = evaluateAnimationPreview(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, edited, 1);
  const bone = evaluateRig(frame.rig, 'pose')[0]!;
  assert.ok(Math.hypot(bone.end.x - 50, bone.end.y - 60) < 1e-9);
  doc.setClipKeys(edited);
  assert.equal(doc.scene, sceneBefore); assert.equal(doc.rig, rigBefore);
  assert.equal(doc.rig.bones[0]!.length, 20);
});

test('stage edits reject unrepresentable new artwork shear and protected targets atomically', () => {
  const doc = document(scene([group('g', [leaf('a')], { transform: transform(0, 0, 0, 2, 1) })]));
  const clip = doc.clips[0]!, before = doc.clips;
  assert.throws(() => stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, 1, ['a'], transform(0, 0, Math.PI / 4)), /shear/);
  assert.equal(doc.clips, before);
  const locked = document(scene([leaf('a', { locked: true })]));
  const edited = stageArtworkKeys(locked.scene, locked.rig, locked.bindings, locked.weightedBindings, locked.clips[0]!, 1, ['a'], transform(5, 0));
  assert.throws(() => locked.setClipKeys(edited), /locked/);
  assert.equal(locked.clips[0]!.tracks.length, 0);
});
