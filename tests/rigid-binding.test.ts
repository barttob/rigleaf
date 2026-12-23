import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, inverse, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Affine } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, setRigLocal } from '../src/rig/authoring.ts';
import type { RigMode, RigState } from '../src/rig/authoring.ts';
import { EMPTY_BINDINGS, evaluateRigid, rebindRigidRest } from '../src/rig/binding.ts';
import type { RigidBinding, RigidBindings } from '../src/rig/binding.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgScene } from '../src/scene/types.ts';

const PAINT: PaintStyle = Object.freeze({
  fill: '#f80', stroke: '#124', fillRule: 'evenodd', fillOpacity: 0.8, strokeOpacity: 0.7,
  strokeWidth: 3, lineCap: 'round', lineJoin: 'bevel', miterLimit: 4, dashArray: [2, 4], dashOffset: 1,
});
function path(id: string, local: Affine): PathNode {
  return {
    id, sourceId: id, name: id, kind: 'path', sourceKind: 'path', transform: local,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: id === 'leaf' ? 'clip' : null,
    commands: [{ type: 'M', x: -3, y: 7 }, { type: 'L', x: 17, y: 23 }],
  };
}
function group(id: string, local: Affine, children: readonly SceneNode[]): GroupNode {
  return {
    id, sourceId: id, name: id, kind: 'group', transform: local,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null, children,
  };
}
function scene(): SvgScene {
  return {
    width: 400, height: 300, viewBox: { minX: -20, minY: 10, width: 200, height: 150 },
    preserveAspectRatio: 'none', title: 'Source', description: 'Unmodified',
    clipPaths: [{
      id: 'clip', sourceId: 'original-clip', units: 'userSpaceOnUse', display: true, transform: transform(2, 3),
      shapes: [{ transform: IDENTITY, visible: true, clipRule: 'nonzero', commands: [{ type: 'M', x: 0, y: 0 }, { type: 'L', x: 50, y: 50 }] }],
    }],
    root: group('root', transform(40, -20, 0.1, 2, 1.5), [
      group('outer', transform(12, 30, 0.4, 1.7, 0.6), [
        group('branch', transform(-7, 9, -0.3, 0.8, 1.2), [
          path('leaf', transform(11, -4, 0.2, 0.9, 1.3)),
          path('independent', transform(-20, 8, -0.6, 1.2, 0.7)),
        ]),
        path('sibling', transform(25, 16, -0.2)),
      ]),
      path('outside', transform(-30, 70, 0.7)),
    ]),
  };
}
function near(actual: Affine, expected: Affine): void {
  actual.forEach((value, index) => assert.ok(
    Math.abs(value - expected[index]!) < 1e-8 * Math.max(1, Math.abs(expected[index]!)),
    `matrix[${index}]: ${value} != ${expected[index]}`,
  ));
}
function chain(doc: ArtworkDocument): readonly [string, string] {
  doc.createBone(null, { x: 10, y: 20 }, { x: 55, y: 35 });
  const first = doc.rigSelection!.id;
  doc.createBone(first, { x: 0, y: 0 }, { x: 80, y: 65 });
  return [first, doc.rigSelection!.id];
}
function boneWorld(rig: RigState, id: string, mode: RigMode): Affine {
  return evaluateRig(rig, mode).find(bone => bone.id === id)!.world;
}
function evaluation(doc: ArtworkDocument, mode: RigMode = doc.mode) {
  return evaluateRigid(doc.scene, doc.rig, doc.bindings, mode);
}
function attach(doc: ArtworkDocument, id: string, bone: string): void {
  doc.select([id]);
  assert.equal(doc.bindRigid(bone), true);
}
function captured(scene: SvgScene, rig: RigState, id: string, boneId: string): RigidBinding {
  return Object.freeze({
    nodeId: id, boneId, inverseBind: Object.freeze(inverse(boneWorld(rig, boneId, 'setup'))),
    bindWorld: Object.freeze(evaluateRigid(scene, rig, EMPTY_BINDINGS, 'setup').world(id)),
  });
}

test('rigid evaluator preserves nested nonuniform authored worlds and follows FK without double motion', () => {
  const artwork = scene();
  let rig = createRigBone(EMPTY_RIG, 'a', null, { x: 13, y: 17 }, { x: 33, y: 37 });
  rig = createRigBone(rig, 'b', 'a', { x: 0, y: 0 }, { x: 65, y: 30 });
  const original = evaluateRigid(artwork, rig, EMPTY_BINDINGS, 'setup');
  const outerBinding = captured(artwork, rig, 'outer', 'a');
  const childBinding = captured(artwork, rig, 'independent', 'b');
  const bindings = new Map([['outer', outerBinding], ['independent', childBinding]]);
  const setup = evaluateRigid(artwork, rig, bindings, 'setup');
  for (const id of ['root', 'outer', 'branch', 'leaf', 'independent', 'sibling', 'outside']) near(setup.world(id), original.world(id));
  rig = setRigLocal(rig, 'a', transform(21, 32, 1.1, 1.4, 0.7), 'pose');
  rig = setRigLocal(rig, 'b', transform(28, -5, -0.8, 0.7, 1.6), 'pose');
  const posed = evaluateRigid(artwork, rig, bindings, 'pose');
  const outerWorld = multiply(multiply(boneWorld(rig, 'a', 'pose'), outerBinding.inverseBind), outerBinding.bindWorld);
  const independentWorld = multiply(multiply(boneWorld(rig, 'b', 'pose'), childBinding.inverseBind), childBinding.bindWorld);
  near(posed.world('outer'), outerWorld);
  near(posed.world('independent'), independentWorld);
  near(multiply(posed.world('branch'), posed.local('independent')), independentWorld);
  const outer = artwork.root.children[0] as GroupNode;
  const branch = outer.children[0] as GroupNode;
  near(posed.world('leaf'), multiply(multiply(outerWorld, branch.transform), branch.children[0]!.transform));
  near(posed.world('outside'), original.world('outside'));
  assert.equal(posed.world('leaf'), posed.world('leaf'), 'world evaluation memoizes within a pose');
  assert.equal(posed.local('outer'), posed.local('outer'), 'local overrides memoize within a pose');
  assert.equal(posed.local('leaf'), branch.children[0]!.transform, 'unbound authored locals are reused');
  const pivot = { x: 3, y: -7 };
  const actualPivot = transformPoint(posed.world('independent'), pivot);
  const expectedPivot = transformPoint(independentWorld, pivot);
  assert.ok(Math.abs(actualPivot.x - expectedPivot.x) < 1e-8);
  assert.ok(Math.abs(actualPivot.y - expectedPivot.y) < 1e-8);
  assert.equal(artwork.root.children[0], outer);
});

test('binding representation rejects broken references and every needed invalid affine before publication', () => {
  const artwork = scene();
  const rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 10, y: 0 });
  const valid = captured(artwork, rig, 'leaf', 'a');
  for (const [key, binding] of [
    ['missing', { ...valid, nodeId: 'missing' }],
    ['leaf', { ...valid, nodeId: 'outer' }],
    ['root', { ...valid, nodeId: 'root' }],
    ['leaf', { ...valid, boneId: 'missing' }],
    ['leaf', { ...valid, inverseBind: [1, 0, 0, 0, 0, 0] }],
    ['leaf', { ...valid, bindWorld: [1, 0, 0, 1, Infinity, 0] }],
    ['leaf', { ...valid, bindWorld: [1e200, 0, 0, 1e200, 0, 0] }],
    ['leaf', { ...valid, inverseBind: [1, 0, 0, 1, 0] }],
  ] as readonly (readonly [string, RigidBinding])[]) {
    assert.throws(() => evaluateRigid(artwork, rig, new Map([[key, binding]]), 'setup'));
  }
  const singular = { ...artwork, root: { ...artwork.root, transform: [1, 0, 0, 0, 0, 0] as Affine } };
  assert.throws(() => evaluateRigid(singular, rig, new Map([['leaf', valid]]), 'setup'), /singular/);
  const evaluated = evaluateRigid(artwork, rig, EMPTY_BINDINGS, 'setup');
  assert.throws(() => evaluated.world('missing'), /Unknown artwork/);
  assert.throws(() => evaluated.local('missing'), /Unknown artwork/);
  assert.equal(EMPTY_BINDINGS.size, 0);
  assert.ok(Object.isFrozen(EMPTY_BINDINGS));
});

test('bind, retarget and detach preserve visible Setup worlds and exact shared-history snapshots', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  const source = doc.scene, original = evaluation(doc).world('leaf');
  attach(doc, 'leaf', a);
  const first = doc.bindings;
  assert.equal(doc.scene, source);
  assert.deepEqual(doc.selection, ['leaf']);
  near(evaluation(doc).world('leaf'), original);
  assert.equal(doc.bindRigid(a), false);
  doc.transform(transform(20, -9, 0.3, 1.2, 0.8));
  const moved = evaluation(doc).world('leaf'), movedScene = doc.scene, movedBindings = doc.bindings;
  assert.equal(doc.bindRigid(b), true);
  const retargeted = doc.bindings;
  near(evaluation(doc).world('leaf'), moved);
  near(retargeted.get('leaf')!.bindWorld, moved);
  doc.undo();
  assert.equal(doc.bindings, movedBindings);
  doc.redo();
  assert.equal(doc.bindings, retargeted);
  assert.equal(doc.unbindRigid(), true);
  const detached = doc.scene, empty = doc.bindings;
  assert.equal(empty.size, 0);
  near(evaluation(doc).world('leaf'), moved);
  assert.equal(doc.unbindRigid(), false);
  doc.undo();
  assert.equal(doc.scene, movedScene);
  assert.equal(doc.bindings, retargeted);
  doc.undo();
  assert.equal(doc.bindings, movedBindings);
  doc.undo();
  assert.equal(doc.scene, source);
  assert.equal(doc.bindings, first);
  doc.redo(); doc.redo(); doc.redo();
  assert.equal(doc.scene, detached);
  assert.equal(doc.bindings, empty);
});

test('rest changes compensate attached descendants, length propagation and reparent without artwork drift', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  attach(doc, 'outer', a);
  attach(doc, 'independent', b);
  const artwork = doc.scene, worlds = evaluation(doc);
  const outer = worlds.world('outer'), leaf = worlds.world('leaf'), independent = worlds.world('independent');
  const before = doc.bindings;
  doc.setBoneLocal(a, transform(-13, 52, 0.9, 1.2, 0.8));
  assert.notEqual(doc.bindings, before);
  assert.equal(doc.scene, artwork);
  for (const [id, world] of [['outer', outer], ['leaf', leaf], ['independent', independent]] as const) near(evaluation(doc).world(id), world);
  near(doc.bindings.get('independent')!.inverseBind, inverse(boneWorld(doc.rig, b, 'setup')));
  const changed = doc.bindings;
  doc.undo();
  assert.equal(doc.bindings, before);
  doc.redo();
  assert.equal(doc.bindings, changed);
  doc.setBoneLength(a, 95);
  near(evaluation(doc).world('independent'), independent);
  const beforeRename = doc.bindings;
  doc.renameBone(a, 'Upper');
  assert.equal(doc.bindings, beforeRename, 'rename does not rebind');
  doc.reparentBone(b, null);
  assert.equal(doc.bindings, beforeRename, 'world-preserving reparent does not create inverse-bind noise');
  near(evaluation(doc).world('leaf'), leaf);
  near(evaluation(doc).world('independent'), independent);
  const restBinding = doc.bindings.get('outer')!;
  doc.setMode('pose');
  const bindingState = doc.bindings;
  doc.setBoneLocal(a, transform(70, 60, -0.4));
  assert.equal(doc.bindings, bindingState, 'pose-only edits leave binding state untouched');
  near(evaluation(doc).world('outer'), multiply(multiply(boneWorld(doc.rig, a, 'pose'), restBinding.inverseBind), restBinding.bindWorld));
  doc.resetPose();
  near(evaluation(doc).world('outer'), outer);
  near(evaluation(doc).world('independent'), independent);
});

test('rest gestures use cumulative begin snapshots, cancel exactly and commit rig plus binding in one entry', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  attach(doc, 'outer', a);
  attach(doc, 'leaf', b);
  const beforeRig = doc.rig, beforeBindings = doc.bindings, beforeScene = doc.scene;
  const leaf = evaluation(doc).world('leaf');
  doc.beginBoneGesture(a, 'Rest gesture');
  doc.previewBone({ kind: 'delta', delta: transform(30, 10, 0.4) });
  near(evaluation(doc).world('leaf'), leaf);
  doc.previewBone({ kind: 'delta', delta: transform(-15, 5, -0.2) });
  near(evaluation(doc).world('leaf'), leaf);
  near(boneWorld(doc.rig, a, 'setup'), multiply(transform(-15, 5, -0.2), boneWorld(beforeRig, a, 'setup')));
  doc.cancelGesture();
  assert.equal(doc.rig, beforeRig);
  assert.equal(doc.bindings, beforeBindings);
  assert.equal(doc.scene, beforeScene);
  doc.beginBoneGesture(a, 'Rest gesture');
  doc.previewBone({ kind: 'length', length: 85 });
  doc.previewBone({ kind: 'length', length: 110 });
  near(evaluation(doc).world('leaf'), leaf);
  assert.equal(doc.commitGesture(), true);
  const afterRig = doc.rig, afterBindings = doc.bindings;
  assert.equal(doc.undoLabel, 'Rest gesture');
  doc.undo();
  assert.equal(doc.rig, beforeRig);
  assert.equal(doc.bindings, beforeBindings);
  doc.redo();
  assert.equal(doc.rig, afterRig);
  assert.equal(doc.bindings, afterBindings);
  doc.beginBoneGesture(a, 'No-op rest');
  doc.previewBone({ kind: 'delta', delta: IDENTITY });
  assert.equal(doc.commitGesture(), false);
  assert.equal(doc.bindings, afterBindings);
});

test('bone deletion detaches every removed target and bakes evaluated Setup locals even through protected artwork', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  doc.createBone(null, { x: 100, y: 100 }, { x: 150, y: 100 });
  const survivor = doc.rigSelection!.id;
  attach(doc, 'outer', a);
  attach(doc, 'leaf', b);
  attach(doc, 'independent', survivor);
  doc.setLocked('outer', true);
  doc.setVisible('outer', false);
  const beforeScene = doc.scene, beforeRig = doc.rig, beforeBindings = doc.bindings;
  const worlds = new Map(['outer', 'branch', 'leaf', 'independent', 'sibling', 'outside'].map(id => [id, evaluation(doc).world(id)]));
  assert.equal(doc.deleteBone(a), true);
  assert.deepEqual([...doc.bindings.keys()], ['independent']);
  assert.deepEqual(doc.rig.bones.map(bone => bone.id), [survivor]);
  for (const [id, world] of worlds) near(evaluation(doc).world(id), world);
  assert.equal(doc.nodes.get('outer')!.locked, true);
  assert.equal(doc.nodes.get('outer')!.visible, false);
  const afterScene = doc.scene, afterBindings = doc.bindings;
  doc.undo();
  assert.equal(doc.scene, beforeScene);
  assert.equal(doc.rig, beforeRig);
  assert.equal(doc.bindings, beforeBindings);
  doc.redo();
  assert.equal(doc.scene, afterScene);
  assert.equal(doc.bindings, afterBindings);
});

test('pure rest rebind handles nested deletions and ignores pose-only changes without mutating its inputs', () => {
  const artwork = scene();
  const oldRig = createRigBone(EMPTY_RIG, 'a', null, { x: 2, y: 3 }, { x: 12, y: 3 });
  const outerBinding = captured(artwork, oldRig, 'outer', 'a');
  const leafBinding = captured(artwork, oldRig, 'leaf', 'a');
  const bindings: RigidBindings = new Map([
    ['outer', { ...outerBinding, bindWorld: multiply(transform(13, -9, 0.3), outerBinding.bindWorld) }],
    ['leaf', { ...leafBinding, bindWorld: multiply(transform(-17, 21, -0.5), leafBinding.bindWorld) }],
  ]);
  const before = evaluateRigid(artwork, oldRig, bindings, 'setup');
  const posed = setRigLocal(oldRig, 'a', transform(20, 50, 0.7), 'pose');
  const poseOnly = rebindRigidRest(artwork, oldRig, posed, bindings);
  assert.equal(poseOnly.scene, artwork);
  assert.equal(poseOnly.bindings, bindings);
  const detached = rebindRigidRest(artwork, oldRig, EMPTY_RIG, bindings);
  assert.equal(detached.bindings.size, 0);
  const after = evaluateRigid(detached.scene, EMPTY_RIG, detached.bindings, 'setup');
  for (const id of ['outer', 'branch', 'leaf', 'independent']) near(after.world(id), before.world(id));
  assert.equal(bindings.size, 2);
});

test('artwork transforms move bound selected roots and independent bound descendants exactly once', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  attach(doc, 'outer', a);
  attach(doc, 'independent', b);
  const beforeScene = doc.scene, beforeBindings = doc.bindings;
  const before = evaluation(doc);
  const originalLeaf = doc.nodes.get('leaf');
  const ids = ['outer', 'branch', 'leaf', 'independent', 'sibling'];
  const worlds = new Map(ids.map(id => [id, before.world(id)]));
  const outside = before.world('outside');
  doc.select(['outer', 'independent']);
  const delta = multiply(transform(8, -13), multiply(transform(20, 30, 0.6, 1.2, 0.7), transform(-20, -30)));
  doc.beginGesture('Move attached subtree');
  doc.previewTransform(transform(300, -90));
  doc.previewTransform(delta);
  for (const [id, world] of worlds) near(evaluation(doc).world(id), multiply(delta, world));
  near(evaluation(doc).world('outside'), outside);
  near(doc.nodes.get('outer')!.transform, multiply(multiply(inverse(before.world('root')), delta), worlds.get('outer')!));
  assert.equal(doc.nodes.get('leaf'), originalLeaf, 'live transforms preserve geometry nodes below the target');
  doc.previewTransform(IDENTITY);
  assert.equal(doc.scene, beforeScene);
  assert.equal(doc.bindings, beforeBindings);
  assert.equal(doc.commitGesture(), false);
  doc.transform(delta);
  const afterScene = doc.scene, afterBindings = doc.bindings;
  doc.undo();
  assert.equal(doc.scene, beforeScene);
  assert.equal(doc.bindings, beforeBindings);
  doc.redo();
  assert.equal(doc.scene, afterScene);
  assert.equal(doc.bindings, afterBindings);
  doc.beginGesture('Cancelled move');
  doc.previewTransform(transform(99, 32));
  doc.cancelGesture();
  assert.equal(doc.scene, afterScene);
  assert.equal(doc.bindings, afterBindings);
});

test('transforms use evaluated bound parent matrices and move bindings below an unbound selected ancestor', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  attach(doc, 'branch', a);
  attach(doc, 'independent', b);
  doc.select(['outer']);
  const old = evaluation(doc), delta = transform(-17, 26, -0.25, 1.1, 0.9);
  const worlds = new Map(['outer', 'branch', 'leaf', 'independent'].map(id => [id, old.world(id)]));
  doc.transform(delta);
  for (const [id, world] of worlds) near(evaluation(doc).world(id), multiply(delta, world));
  doc.select(['leaf']);
  const parent = evaluation(doc).world('branch'), leaf = evaluation(doc).world('leaf');
  const next = transform(7, -4, 0.45);
  doc.transform(next);
  near(evaluation(doc).world('leaf'), multiply(next, leaf));
  near(doc.nodes.get('leaf')!.transform, multiply(multiply(inverse(parent), next), leaf));
});

test('duplicate copies subtree attachments and delete removes only subtree bindings with undo restoration', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  attach(doc, 'outer', a);
  attach(doc, 'leaf', b);
  const originalBindings = doc.bindings, originalScene = doc.scene;
  const original = evaluation(doc);
  doc.select(['outer']);
  doc.duplicate();
  const copy = doc.nodes.get(doc.selection[0]!) as GroupNode;
  const branch = copy.children[0] as GroupNode;
  const leaf = branch.children[0] as PathNode;
  assert.notEqual(copy.id, 'outer');
  assert.notEqual(leaf.id, 'leaf');
  assert.equal(doc.bindings.size, 4);
  // The whole skeleton's artwork was copied, so the copy has its own bones.
  assert.equal(doc.bindings.get(copy.id)!.boneId, 'bone-3');
  assert.equal(doc.bindings.get(leaf.id)!.boneId, 'bone-4');
  assert.equal(doc.bindings.get('outer')!.boneId, a);
  assert.equal(doc.bindings.get('leaf')!.boneId, b);
  assert.equal(doc.bindings.get(copy.id)!.inverseBind, originalBindings.get('outer')!.inverseBind);
  assert.equal(leaf.commands, (doc.nodes.get('leaf') as PathNode).commands);
  assert.equal(leaf.paint, PAINT);
  assert.equal(leaf.clipPath, 'clip');
  assert.equal(doc.scene.clipPaths, originalScene.clipPaths);
  near(evaluation(doc).world(copy.id), original.world('outer'));
  near(evaluation(doc).world(leaf.id), original.world('leaf'));
  const duplicatedBindings = doc.bindings;
  doc.remove();
  assert.equal(doc.bindings.size, 2);
  assert.equal(doc.bindings.has(copy.id), false);
  assert.equal(doc.bindings.has(leaf.id), false);
  doc.undo();
  assert.equal(doc.bindings, duplicatedBindings);
  doc.undo();
  assert.equal(doc.bindings, originalBindings);
  assert.equal(doc.scene, originalScene);
  doc.redo(); doc.redo();
  assert.equal(doc.bindings.size, 2);
});

test('group keeps direct bindings and ungroup transfers a neutral bound group only to unbound children', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  attach(doc, 'branch', b);
  attach(doc, 'outer', a);
  const oldBinding = doc.bindings.get('outer')!, independentBinding = doc.bindings.get('branch')!;
  const oldWorlds = evaluation(doc), branchWorld = oldWorlds.world('branch'), siblingWorld = oldWorlds.world('sibling');
  const siblingLocal = doc.nodes.get('sibling')!.transform;
  const originalScene = doc.scene, originalBindings = doc.bindings;
  doc.select(['outer']);
  doc.ungroup();
  assert.equal(doc.bindings.has('outer'), false);
  assert.equal(doc.bindings.get('branch'), independentBinding);
  const transferred = doc.bindings.get('sibling')!;
  assert.equal(transferred.boneId, a);
  assert.equal(transferred.inverseBind, oldBinding.inverseBind);
  near(transferred.bindWorld, multiply(oldBinding.bindWorld, siblingLocal));
  near(evaluation(doc).world('branch'), branchWorld);
  near(evaluation(doc).world('sibling'), siblingWorld);
  doc.setMode('pose');
  doc.setBoneLocal(a, transform(30, 50, 1.2));
  near(evaluation(doc).world('sibling'), multiply(multiply(boneWorld(doc.rig, a, 'pose'), oldBinding.inverseBind), multiply(oldBinding.bindWorld, siblingLocal)));
  doc.undo();
  doc.setMode('setup');
  doc.undo();
  assert.equal(doc.scene, originalScene);
  assert.equal(doc.bindings, originalBindings);
  doc.redo();
  const bindings = doc.bindings;
  doc.select(['branch', 'sibling']);
  doc.group();
  assert.equal(doc.bindings, bindings);
  near(evaluation(doc).world('branch'), branchWorld);
  near(evaluation(doc).world('sibling'), siblingWorld);
});

test('ungroup refuses clipping or opacity flattening atomically and preserves every attachment', () => {
  for (const override of [{ opacity: 0.5 }, { clipPath: 'clip' }]) {
    const artwork = scene(), outer = artwork.root.children[0] as GroupNode;
    const doc = new ArtworkDocument({ ...artwork, root: { ...artwork.root, children: [{ ...outer, ...override }, artwork.root.children[1]!] } });
    const [a] = chain(doc);
    attach(doc, 'outer', a);
    const beforeScene = doc.scene, beforeBindings = doc.bindings, label = doc.undoLabel;
    assert.throws(() => doc.ungroup(), /compositing/);
    assert.equal(doc.scene, beforeScene);
    assert.equal(doc.bindings, beforeBindings);
    assert.equal(doc.undoLabel, label);
  }
});

test('bind and detach reject hidden, locked, protected, root or Pose selections atomically', () => {
  for (const kind of ['hidden', 'locked', 'protected', 'root', 'pose']) {
    const doc = new ArtworkDocument(scene());
    const [a] = chain(doc);
    attach(doc, 'outside', a);
    if (kind === 'hidden') doc.setVisible('outer', false);
    if (kind === 'locked') doc.setLocked('outer', true);
    if (kind === 'protected') doc.setLocked('leaf', true);
    doc.select(kind === 'root' ? ['root'] : ['outside', 'outer']);
    if (kind === 'pose') doc.setMode('pose');
    const bindings = doc.bindings, artwork = doc.scene, rig = doc.rig, label = doc.undoLabel;
    assert.throws(() => doc.bindRigid(a));
    assert.throws(() => doc.unbindRigid());
    assert.equal(doc.bindings, bindings);
    assert.equal(doc.scene, artwork);
    assert.equal(doc.rig, rig);
    assert.equal(doc.undoLabel, label);
  }
});

test('no-op bindings, identity gestures and invalid commands keep redo and metadata edits preserve bindings', () => {
  const doc = new ArtworkDocument(scene());
  const [a] = chain(doc);
  attach(doc, 'leaf', a);
  const bindings = doc.bindings;
  doc.rename('leaf', 'Renamed');
  doc.undo();
  assert.equal(doc.canRedo, true);
  assert.equal(doc.bindRigid(a), false);
  assert.equal(doc.transform(IDENTITY), false);
  assert.equal(doc.canRedo, true);
  assert.throws(() => doc.bindRigid('missing'), /Unknown bone/);
  assert.throws(() => doc.transform([1, 0, 0, 0, 0, 0]), /singular/);
  assert.equal(doc.canRedo, true);
  assert.equal(doc.bindings, bindings);
  doc.redo();
  doc.reorder('front');
  doc.setVisible('leaf', false);
  doc.setVisible('leaf', true);
  doc.setLocked('leaf', true);
  const rest = evaluation(doc).world('leaf');
  doc.setMode('pose');
  doc.setBoneLocal(a, transform(30, 70, 0.7));
  assert.notDeepEqual(evaluation(doc).world('leaf'), rest, 'locks protect authored edits, not playback');
  assert.equal(doc.bindings, bindings);
  doc.setMode('setup');
  doc.select(['branch']);
  assert.equal(doc.canEditSelection(), false);
  assert.throws(() => doc.transform(transform(3, 5)), /locked/);
  assert.equal(doc.bindings, bindings);
});

test('multiple selected roots bind atomically and inherited-only detach stays a no-op', () => {
  const doc = new ArtworkDocument(scene());
  const [a, b] = chain(doc);
  doc.select(['branch', 'outside', 'leaf']);
  const original = evaluation(doc);
  assert.equal(doc.bindRigid(a), true);
  assert.deepEqual([...doc.bindings.keys()], ['branch', 'outside']);
  assert.deepEqual(doc.selection, ['branch', 'outside', 'leaf']);
  near(evaluation(doc).world('leaf'), original.world('leaf'));
  near(evaluation(doc).world('outside'), original.world('outside'));
  const first = doc.bindings;
  doc.select(['leaf']);
  assert.equal(doc.unbindRigid(), false, 'a descendant cannot silently detach its bound ancestor');
  assert.equal(doc.bindings, first);
  assert.equal(doc.bindRigid(b), true, 'an inherited descendant can become independently bound');
  const independent = doc.bindings;
  doc.select(['branch', 'outside']);
  assert.equal(doc.unbindRigid(), true);
  assert.deepEqual([...doc.bindings.keys()], ['leaf']);
  near(evaluation(doc).world('leaf'), original.world('leaf'));
  doc.undo();
  assert.equal(doc.bindings, independent);
  doc.undo();
  assert.equal(doc.bindings, first);
});

test('ungroup transfers rigid motion through an unbound child group and keeps its clip and descendants intact', () => {
  const doc = new ArtworkDocument(scene());
  const [a] = chain(doc);
  attach(doc, 'outer', a);
  const old = evaluation(doc), originalBinding = doc.bindings.get('outer')!;
  const branch = doc.nodes.get('branch') as GroupNode, leaf = doc.nodes.get('leaf');
  const before = new Map(['branch', 'leaf', 'independent', 'sibling'].map(id => [id, old.world(id)]));
  doc.select(['outer']);
  assert.equal(doc.ungroup(), true);
  assert.deepEqual([...doc.bindings.keys()], ['branch', 'sibling']);
  assert.equal((doc.nodes.get('branch') as GroupNode).children, branch.children);
  assert.equal(doc.nodes.get('leaf'), leaf);
  assert.equal(doc.nodes.get('leaf')!.clipPath, 'clip');
  for (const [id, world] of before) near(evaluation(doc).world(id), world);
  doc.setMode('pose');
  doc.setBoneLocal(a, transform(-30, 60, 1.4, 1.3, 0.8));
  const boneDelta = multiply(boneWorld(doc.rig, a, 'pose'), originalBinding.inverseBind);
  for (const [id, world] of before) near(evaluation(doc).world(id), multiply(boneDelta, world));
});
