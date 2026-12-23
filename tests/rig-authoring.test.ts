import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, inverse, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Affine, Point } from '../src/math/affine.ts';
import { createRigBone, editRigBone, EMPTY_RIG, evaluateRig, reparentRigBone, rigDescendants, rigLocal, setRigLength, setRigLocal } from '../src/rig/authoring.ts';
import type { RigBone, RigMode, RigState } from '../src/rig/authoring.ts';
import type { PaintStyle, SvgScene } from '../src/scene/types.ts';

const PAINT: PaintStyle = Object.freeze({
  fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
});
function document(): ArtworkDocument {
  const scene: SvgScene = {
    width: 400, height: 300, viewBox: { minX: 0, minY: 0, width: 400, height: 300 },
    preserveAspectRatio: 'none', title: 'Source', description: 'Unmodified', clipPaths: [],
    root: {
      id: 'root', sourceId: null, name: 'Root', kind: 'group', transform: IDENTITY,
      opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
      children: [{
        id: 'art', sourceId: 'original', name: 'Artwork', kind: 'path', sourceKind: 'path', transform: IDENTITY,
        opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
        commands: [{ type: 'M', x: 0, y: 0 }, { type: 'L', x: 20, y: 10 }],
      }],
    },
  };
  return new ArtworkDocument(scene);
}
function near(actual: Affine, expected: Affine): void {
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-9, `${value} != ${expected[index]}`));
}
function nearPoint(actual: Point, expected: Point): void {
  assert.ok(Math.abs(actual.x - expected.x) < 1e-9, `${actual.x} != ${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) < 1e-9, `${actual.y} != ${expected.y}`);
}
function chain(doc: ArtworkDocument): readonly [string, string] {
  doc.createBone(null, { x: 10, y: 20 }, { x: 50, y: 20 });
  const root = doc.rigSelection!.id;
  doc.createBone(root, { x: -900, y: -900 }, { x: 80, y: 20 });
  return [root, doc.rigSelection!.id];
}
function worlds(rig: RigState, mode: RigMode): ReadonlyMap<string, Affine> {
  return new Map(evaluateRig(rig, mode).map(bone => [bone.id, bone.world]));
}

test('a connected child still follows length changes after a rounding reparent round-trip', () => {
  // These angles leave the round-tripped child origin a few ulps away from the parent tip.
  for (const angle of [0.7, 2.3]) {
    let rig = createRigBone(EMPTY_RIG, 'a', null, { x: 10, y: 20 }, { x: 10 + 40 * Math.cos(angle), y: 20 + 40 * Math.sin(angle) });
    const tip = evaluateRig(rig, 'setup')[0]!.end;
    rig = createRigBone(rig, 'b', 'a', tip, { x: tip.x + 30, y: tip.y + 5 });
    rig = setRigLength(reparentRigBone(reparentRigBone(rig, 'b', null), 'b', 'a'), 'a', 55);
    const bones = evaluateRig(rig, 'setup');
    nearPoint(bones.find(bone => bone.id === 'b')!.start, bones.find(bone => bone.id === 'a')!.end);
  }
});

test('empty state is immutable and creation connects children at the rest tip, independently of pointer start', () => {
  assert.ok(Object.isFrozen(EMPTY_RIG) && Object.isFrozen(EMPTY_RIG.bones) && Object.isFrozen(EMPTY_RIG.pose));
  assert.deepEqual(evaluateRig(EMPTY_RIG, 'setup'), []);
  const doc = document(), artwork = doc.scene;
  assert.equal(doc.rig, EMPTY_RIG);
  assert.equal(doc.mode, 'setup');
  const [root, child] = chain(doc);
  assert.equal(root, 'bone-1');
  assert.equal(child, 'bone-2');
  assert.deepEqual(doc.selection, []);
  assert.deepEqual(doc.rigSelection, { id: child, part: 'bone' });
  const rest = evaluateRig(doc.rig, 'setup');
  nearPoint(rest[0]!.start, { x: 10, y: 20 });
  nearPoint(rest[0]!.end, rest[1]!.start);
  nearPoint(rest[1]!.end, { x: 80, y: 20 });
  near(rigLocal(doc.rig, child, 'setup'), [1, 0, 0, 1, 40, 0]);
  assert.equal(doc.scene, artwork);
  assert.ok(Object.isFrozen(doc.rig.bones[0]!.restLocal));
  assert.ok(Object.isFrozen(doc.rig.pose));
  doc.undo();
  doc.createBone(null, { x: 1, y: 1 }, { x: 2, y: 1 });
  assert.equal(doc.rigSelection!.id, 'bone-3', 'undo never recycles IDs');
});

test('authoring order compiles to parent-first FK and malformed hierarchies reject', () => {
  const root: RigBone = { id: 'r', name: 'Root', parentId: null, length: 10, restLocal: transform(3, 5, Math.PI / 2) };
  const child: RigBone = { id: 'c', name: 'Child', parentId: 'r', length: 5, restLocal: transform(10, 0) };
  const rig: RigState = { bones: Object.freeze([child, root]), pose: { r: root.restLocal, c: child.restLocal } };
  const evaluated = evaluateRig(rig, 'setup');
  assert.deepEqual(evaluated.map(bone => bone.id), ['r', 'c']);
  nearPoint(evaluated[1]!.start, { x: 3, y: 15 });
  nearPoint(evaluated[1]!.end, { x: 3, y: 20 });
  assert.deepEqual([...rigDescendants(rig, 'r')], ['c']);
  assert.deepEqual([...rigDescendants(rig, 'c')], []);
  for (const bones of [
    [root, { ...child, parentId: 'missing' }],
    [{ ...root, parentId: 'c' }, child],
    [root, root],
    [{ ...root, length: 0 }],
    [{ ...root, restLocal: [1, 0, 0, 0, 0, 0] as Affine }],
  ]) {
    const invalid = { ...rig, bones };
    assert.throws(() => evaluateRig(invalid, 'setup'));
    assert.throws(() => rigDescendants(invalid, 'r'));
  }
  assert.throws(() => evaluateRig({ ...rig, pose: {} }, 'pose'), /pose/);
});

test('pose changes reuse compiled rest worlds, preserve artwork and do not overwrite rest on mode changes', () => {
  const doc = document();
  const [root, child] = chain(doc);
  const scene = doc.scene, bones = doc.rig.bones, baseline = doc.rig;
  const restWorld = evaluateRig(doc.rig, 'setup')[0]!.world;
  doc.setMode('pose');
  assert.equal(doc.rig, baseline);
  doc.setBoneLocal(root, transform(10, 20, Math.PI / 2));
  assert.equal(doc.rig.bones, bones);
  assert.equal(evaluateRig(doc.rig, 'setup')[0]!.world, restWorld, 'compiled rest skeleton remains cached');
  nearPoint(evaluateRig(doc.rig, 'pose')[1]!.start, { x: 10, y: 60 });
  nearPoint(evaluateRig(doc.rig, 'pose')[1]!.end, { x: 10, y: 90 });
  const posed = rigLocal(doc.rig, child, 'pose');
  doc.setMode('setup');
  assert.equal(doc.rig.bones, bones);
  assert.equal(rigLocal(doc.rig, child, 'pose'), posed);
  doc.setMode('pose');
  const beforeReset = doc.rig;
  assert.equal(doc.resetPose(), true);
  assert.equal(doc.rig.bones, bones);
  for (const bone of bones) near(rigLocal(doc.rig, bone.id, 'pose'), bone.restLocal);
  assert.equal(doc.resetPose(), false);
  doc.undo();
  assert.equal(doc.rig, beforeReset);
  assert.equal(doc.mode, 'pose', 'mode is view state, not undo state');
  assert.equal(doc.scene, scene);
});

test('setup local edits retain the right-local pose delta and new children follow the posed parent tip', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.setMode('pose');
  doc.setBoneLocal(root, transform(20, 40, Math.PI / 3));
  doc.setBoneLocal(child, transform(40, 3, Math.PI / 4));
  const oldRest = rigLocal(doc.rig, child, 'setup'), oldPose = rigLocal(doc.rig, child, 'pose');
  doc.setMode('setup');
  const changedRest = transform(50, 7, Math.PI / 6);
  doc.setBoneLocal(child, changedRest);
  near(rigLocal(doc.rig, child, 'pose'), multiply(multiply(changedRest, inverse(oldRest)), oldPose));
  doc.createBone(root, { x: 0, y: 0 }, { x: 90, y: 20 });
  const fresh = doc.rigSelection!.id;
  assert.equal(rigLocal(doc.rig, fresh, 'pose'), rigLocal(doc.rig, fresh, 'setup'));
  const evaluated = evaluateRig(doc.rig, 'pose');
  const posedParent = evaluated.find(bone => bone.id === root)!;
  const posedChild = evaluated.find(bone => bone.id === fresh)!;
  nearPoint(posedChild.start, posedParent.end);
  nearPoint(posedChild.start, { x: 40, y: 74.64101615137754 });
  nearPoint(posedChild.end, { x: 60, y: 109.28203230275508 });
});

test('length changes move only connected child origins and retain their local pose deltas', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.createBone(root, { x: 0, y: 0 }, { x: 60, y: 50 });
  const offset = doc.rigSelection!.id;
  doc.setBoneLocal(offset, transform(41, 2, Math.PI / 6));
  doc.setMode('pose');
  doc.setBoneLocal(child, transform(40, 4, Math.PI / 3));
  const delta = multiply(inverse(rigLocal(doc.rig, child, 'setup')), rigLocal(doc.rig, child, 'pose'));
  const offsetRest = rigLocal(doc.rig, offset, 'setup'), offsetPose = rigLocal(doc.rig, offset, 'pose');
  doc.setMode('setup');
  doc.setBoneLength(root, 70);
  near(rigLocal(doc.rig, child, 'setup'), transform(70, 0));
  near(multiply(inverse(rigLocal(doc.rig, child, 'setup')), rigLocal(doc.rig, child, 'pose')), delta);
  assert.equal(rigLocal(doc.rig, offset, 'setup'), offsetRest);
  assert.equal(rigLocal(doc.rig, offset, 'pose'), offsetPose);
  nearPoint(evaluateRig(doc.rig, 'setup')[1]!.start, evaluateRig(doc.rig, 'setup')[0]!.end);
});

test('reparenting preserves rest and posed world configurations of the whole subtree, even with later parents', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.createBone(child, { x: 0, y: 0 }, { x: 100, y: 30 });
  const grandchild = doc.rigSelection!.id;
  doc.createBone(null, { x: 120, y: 80 }, { x: 140, y: 110 });
  const other = doc.rigSelection!.id;
  doc.setMode('pose');
  doc.setBoneLocal(root, transform(10, 20, 0.6));
  doc.setBoneLocal(other, transform(90, 60, -0.5));
  doc.setMode('setup');
  const rest = worlds(doc.rig, 'setup'), pose = worlds(doc.rig, 'pose');
  assert.equal(doc.reparentBone(child, other), true);
  for (const mode of ['setup', 'pose'] as const) {
    const expected = mode === 'setup' ? rest : pose;
    for (const bone of evaluateRig(doc.rig, mode)) near(bone.world, expected.get(bone.id)!);
  }
  assert.deepEqual(new Set(rigDescendants(doc.rig, other)), new Set([child, grandchild]));
  assert.equal(doc.reparentBone(child, null), true);
  near(worlds(doc.rig, 'setup').get(child)!, rest.get(child)!);
  near(worlds(doc.rig, 'pose').get(grandchild)!, pose.get(grandchild)!);
});

test('invalid structure and numeric commands are atomic and preserve redo', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.renameBone(child, 'Changed');
  doc.undo();
  const baseline = doc.rig, scene = doc.scene, selection = doc.rigSelection;
  for (const command of [
    () => doc.reparentBone(root, root), () => doc.reparentBone(root, child),
    () => doc.reparentBone(child, 'missing'), () => doc.deleteBone('missing'),
    () => doc.renameBone(root, ' '), () => doc.setBoneLength(root, 0),
    () => doc.setBoneLength(root, NaN), () => doc.setBoneLength(root, Infinity),
    () => doc.setBoneLocal(root, [1, 0, 0, 0, 0, 0]),
    () => doc.setBoneLocal(root, [1, 0, 0, 1, Infinity, 0]),
    () => doc.setBoneLocal(root, [1e-320, 0, 0, 1e-320, 0, 0]),
    () => doc.createBone(null, { x: 1, y: 1 }, { x: 1, y: 1 }),
    () => doc.createBone('missing', { x: 0, y: 0 }, { x: 10, y: 1 }),
    () => doc.createBone(null, { x: NaN, y: 0 }, { x: 10, y: 1 }),
  ]) {
    assert.throws(command);
    assert.equal(doc.rig, baseline);
    assert.equal(doc.scene, scene);
    assert.equal(doc.rigSelection, selection);
    assert.equal(doc.canRedo, true);
  }
  assert.equal(doc.renameBone(child, baseline.bones[1]!.name), false);
  assert.equal(doc.setBoneLength(root, 40), false);
  assert.equal(doc.reparentBone(child, root), false);
  assert.equal(doc.setBoneLocal(root, rigLocal(doc.rig, root, 'setup')), false);
  assert.equal(doc.canRedo, true);
});

test('subtree delete and mixed artwork, rig, and pose commands share exact undo snapshots and exclusive selection', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.select(['art']);
  assert.equal(doc.rigSelection, null);
  const originalScene = doc.scene;
  doc.rename('art', 'Renamed art');
  const artworkScene = doc.scene, initialRig = doc.rig;
  doc.selectBone({ id: root, part: 'joint' });
  assert.deepEqual(doc.selection, []);
  doc.renameBone(root, 'Renamed root');
  const renamedRig = doc.rig;
  doc.setMode('pose');
  doc.setBoneLocal(root, transform(10, 20, 1));
  const posedRig = doc.rig;
  doc.setMode('setup');
  doc.selectBone({ id: child, part: 'tip' });
  doc.deleteBone(root);
  assert.equal(doc.rig.bones.length, 0);
  assert.deepEqual(doc.rig.pose, {});
  assert.equal(doc.rigSelection, null);
  doc.undo();
  assert.equal(doc.rig, posedRig);
  assert.deepEqual(doc.rigSelection, { id: child, part: 'tip' });
  doc.undo();
  assert.equal(doc.rig, renamedRig);
  assert.deepEqual(doc.rigSelection, { id: root, part: 'joint' });
  doc.undo();
  assert.equal(doc.rig, initialRig);
  assert.equal(doc.scene, artworkScene);
  doc.undo();
  assert.equal(doc.scene, originalScene);
  assert.deepEqual(doc.selection, ['art']);
  assert.equal(doc.rigSelection, null);
  doc.redo(); doc.redo(); doc.redo(); doc.redo();
  assert.equal(doc.rig.bones.length, 0);
  assert.equal(doc.scene, artworkScene);
});

test('bone gestures are cumulative, conjugate world deltas, and cancel/no-op retains redo', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.setBoneLocal(root, transform(10, 20, Math.PI / 2, 2, 3));
  doc.renameBone(child, 'Redo name');
  doc.undo();
  const baseline = doc.rig, scene = doc.scene;
  const parent = worlds(baseline, 'setup').get(root)!;
  doc.beginBoneGesture(child, 'Move child');
  doc.previewBone({ kind: 'delta', delta: transform(6, 9) });
  near(rigLocal(doc.rig, child, 'setup'), multiply(multiply(multiply(inverse(parent), transform(6, 9)), parent), rigLocal(baseline, child, 'setup')));
  const firstPreview = doc.rig;
  doc.previewBone({ kind: 'delta', delta: transform(6, 9) });
  near(rigLocal(doc.rig, child, 'setup'), rigLocal(firstPreview, child, 'setup'));
  assert.equal(doc.scene, scene);
  for (const command of [
    () => doc.setMode('pose'), () => doc.select(['art']), () => doc.selectBone(null),
    () => doc.beginGesture('Other'), () => doc.beginBoneGesture(root, 'Other'),
    () => doc.renameBone(child, 'Other'), () => doc.undo(), () => doc.redo(),
  ]) assert.throws(command, /active bone gesture/);
  assert.throws(() => doc.previewTransform(IDENTITY), /No artwork gesture/);
  doc.previewBone({ kind: 'delta', delta: IDENTITY });
  assert.equal(doc.rig, baseline);
  assert.equal(doc.commitGesture(), false);
  assert.equal(doc.canRedo, true);
  doc.beginBoneGesture(child, 'Cancel');
  doc.previewBone({ kind: 'length', length: 60 });
  doc.cancelGesture();
  assert.equal(doc.rig, baseline);
  assert.equal(doc.canRedo, true);
  doc.beginBoneGesture(child, 'Move child');
  doc.previewBone({ kind: 'local', local: transform(45, 4) });
  const valid = doc.rig;
  assert.throws(() => doc.previewBone({ kind: 'length', length: -1 }));
  assert.equal(doc.rig, valid);
  assert.equal(doc.commitGesture(), true);
  assert.equal(doc.undoLabel, 'Move child');
  assert.equal(doc.canRedo, false);
  doc.undo();
  assert.equal(doc.rig, baseline);
  doc.select(['art']);
  doc.beginGesture('Artwork drag');
  assert.throws(() => doc.beginBoneGesture(root, 'Bone drag'), /active artwork gesture/);
  assert.throws(() => doc.previewBone({ kind: 'local', local: IDENTITY }), /No bone gesture/);
  doc.cancelGesture();
});

test('endpoint edits use parent space, keep the joint, and pose stretching never changes rest', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.setBoneLocal(root, transform(10, 20, Math.PI / 2, 2, 3));
  const parent = worlds(doc.rig, 'setup').get(root)!;
  const endpoint = transformPoint(parent, { x: 40, y: 20 });
  const start = evaluateRig(doc.rig, 'setup')[1]!.start;
  doc.beginBoneGesture(child, 'Endpoint');
  doc.previewBone({ kind: 'endpoint', point: endpoint });
  nearPoint(evaluateRig(doc.rig, 'setup')[1]!.start, start);
  nearPoint(evaluateRig(doc.rig, 'setup')[1]!.end, endpoint);
  assert.ok(Math.abs(doc.rig.bones[1]!.length - 20) < 1e-9);
  doc.commitGesture();
  const bones = doc.rig.bones, rest = worlds(doc.rig, 'setup');
  doc.setMode('pose');
  const poseParent = worlds(doc.rig, 'pose').get(root)!;
  doc.beginBoneGesture(child, 'Pose endpoint');
  const posedEndpoint = transformPoint(poseParent, { x: 140, y: 0 });
  doc.previewBone({ kind: 'endpoint', point: posedEndpoint });
  assert.equal(doc.rig.bones, bones);
  near(rigLocal(doc.rig, child, 'pose'), transform(40, 0, 0, 5, 1));
  nearPoint(evaluateRig(doc.rig, 'pose')[1]!.end, posedEndpoint);
  for (const bone of evaluateRig(doc.rig, 'setup')) near(bone.world, rest.get(bone.id)!);
  doc.commitGesture();
});

test('endpoint extension and shortening keep connected descendants at tips without snapping offset children', () => {
  for (const mode of ['setup', 'pose'] as const) {
    const doc = document(), [root, child] = chain(doc);
    doc.createBone(child, { x: 0, y: 0 }, { x: 110, y: 20 });
    const grandchild = doc.rigSelection!.id;
    doc.createBone(child, { x: 0, y: 0 }, { x: 90, y: 40 });
    const offset = doc.rigSelection!.id;
    doc.setBoneLocal(offset, transform(33, 4, 0.2));
    doc.select(['art']); doc.bindRigid(child);
    doc.setBoneLocal(root, transform(12, 18, 0.6, 1.3, 0.8));
    doc.setMode(mode);
    if (mode === 'pose') doc.setBoneLocal(root, transform(5, 9, -0.3, 0.7, 1.8));
    const baseline = doc.rig, bindings = doc.bindings, bones = baseline.bones;
    const parent = worlds(baseline, mode).get(root)!;
    const local = rigLocal(baseline, child, mode), offsetLocal = rigLocal(baseline, offset, mode);
    const start = evaluateRig(baseline, mode).find(bone => bone.id === child)!.start;
    doc.beginBoneGesture(child, 'Stretch endpoint');
    for (const distance of [75, 12]) {
      const endpoint = transformPoint(parent, { x: local[4] + distance * 0.6, y: local[5] + distance * 0.8 });
      doc.previewBone({ kind: 'endpoint', point: endpoint });
      const evaluated = evaluateRig(doc.rig, mode);
      const stretched = evaluated.find(bone => bone.id === child)!;
      nearPoint(stretched.start, start); nearPoint(stretched.end, endpoint);
      nearPoint(evaluated.find(bone => bone.id === grandchild)!.start, stretched.end);
      assert.equal(rigLocal(doc.rig, offset, mode), offsetLocal);
      nearPoint(evaluated.find(bone => bone.id === offset)!.start,
        transformPoint(stretched.world, { x: offsetLocal[4], y: offsetLocal[5] }));
      if (mode === 'pose') {
        assert.equal(doc.rig.bones, bones);
        assert.equal(doc.bindings, bindings, 'Pose must not rebind artwork');
        assert.equal(rigLocal(doc.rig, grandchild, mode), rigLocal(baseline, grandchild, mode));
      }
    }
    const stretched = doc.rig;
    assert.equal(doc.commitGesture(), true);
    doc.undo(); assert.equal(doc.rig, baseline); assert.equal(doc.bindings, bindings);
    doc.redo(); assert.equal(doc.rig, stretched);
  }
});

test('numeric Pose length scales only the local x column and shares cumulative gesture history', () => {
  const doc = document(), [root, child] = chain(doc);
  doc.select(['art']); doc.bindRigid(root);
  doc.setMode('pose');
  doc.setBoneLocal(root, [1.5, 0.5, 0.4, -2, 10, 20]);
  const baseline = doc.rig, bones = baseline.bones, bindings = doc.bindings;
  const local = rigLocal(baseline, root, 'pose'), oldLength = bones[0]!.length * Math.hypot(local[0], local[1]);
  doc.beginBoneGesture(root, 'Pose length');
  doc.previewBone({ kind: 'length', length: oldLength });
  assert.equal(doc.rig, baseline, 'the current length is a no-op');
  for (const distance of [90, 15]) {
    doc.previewBone({ kind: 'length', length: distance });
    near(rigLocal(doc.rig, root, 'pose'), [local[0] * distance / oldLength, local[1] * distance / oldLength,
      local[2], local[3], local[4], local[5]]);
    const evaluated = evaluateRig(doc.rig, 'pose');
    nearPoint(evaluated.find(bone => bone.id === child)!.start, evaluated[0]!.end);
    assert.equal(doc.rig.bones, bones); assert.equal(doc.bindings, bindings);
  }
  const valid = doc.rig;
  for (const invalid of [0, -1, NaN, Infinity]) {
    assert.throws(() => doc.previewBone({ kind: 'length', length: invalid }));
    assert.equal(doc.rig, valid);
  }
  doc.cancelGesture(); assert.equal(doc.rig, baseline);
  doc.beginBoneGesture(root, 'Pose length');
  doc.previewBone({ kind: 'length', length: 90 });
  const stretched = doc.rig;
  assert.equal(doc.commitGesture(), true);
  doc.undo(); assert.equal(doc.rig, baseline);
  doc.redo(); assert.equal(doc.rig, stretched);
  doc.resetPose();
  for (const bone of bones) near(rigLocal(doc.rig, bone.id, 'pose'), bone.restLocal);
});

test('Pose disables artwork and structural commands but allows selection, posing, and history', () => {
  const doc = document();
  const [root] = chain(doc);
  doc.setMode('pose');
  doc.select(['art']);
  assert.equal(doc.canEditSelection(), false);
  const rig = doc.rig, scene = doc.scene;
  for (const command of [
    () => doc.transform(transform(3, 4)), () => doc.beginGesture('Drag'),
    () => doc.rename('art', 'New'), () => doc.duplicate(), () => doc.remove(),
    () => doc.group(), () => doc.ungroup(), () => doc.reorder('front'),
    () => doc.setVisible('art', false), () => doc.setLocked('art', true),
    () => doc.createBone(null, { x: 0, y: 0 }, { x: 20, y: 0 }),
    () => doc.renameBone(root, 'New'), () => doc.setBoneLength(root, 50),
    () => doc.reparentBone(root, null), () => doc.deleteBone(root),
  ]) assert.throws(command, /Setup/);
  assert.equal(doc.rig, rig);
  assert.equal(doc.scene, scene);
  doc.selectBone({ id: root, part: 'bone' });
  doc.setBoneLocal(root, transform(10, 20, 0.5));
  assert.equal(doc.undo(), true);
  assert.equal(doc.rig, rig);
});

test('one shared history limit bounds interleaved artwork and rig commands', () => {
  const doc = document();
  const [root] = chain(doc);
  for (let index = 0; index < 105; index++) {
    if (index % 2) doc.rename('art', `Art ${index}`);
    else doc.renameBone(root, `Bone ${index}`);
  }
  for (let index = 0; index < 100; index++) assert.equal(doc.undo(), true);
  assert.equal(doc.undo(), false);
  assert.equal(doc.rig.bones[0]!.name, 'Bone 4');
  assert.equal(doc.nodes.get('art')!.name, 'Art 3');
});

test('unposed setup edits stay exactly unposed and endpoint no-ops preserve redo', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.setBoneLocal(root, transform(17, 23, 0.7, 1.4, 0.8));
  doc.setBoneLength(root, 55);
  doc.createBone(root, { x: -1, y: -1 }, { x: 120, y: 80 });
  assert.equal(doc.resetPose(), false);
  doc.renameBone(child, 'Redo');
  doc.undo();
  const baseline = doc.rig;
  const endpoint = evaluateRig(baseline, 'setup').find(bone => bone.id === child)!.end;
  doc.beginBoneGesture(child, 'Endpoint no-op');
  doc.previewBone({ kind: 'endpoint', point: endpoint });
  assert.equal(doc.rig, baseline);
  assert.equal(doc.commitGesture(), false);
  assert.equal(doc.canRedo, true);
});

test('pose gesture deltas apply in world space under a posed, scaled parent', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.setMode('pose');
  doc.setBoneLocal(root, transform(5, 15, 0.8, 2, 0.5));
  doc.selectBone({ id: child, part: 'joint' });
  const baseline = doc.rig, bones = doc.rig.bones, scene = doc.scene;
  const before = worlds(baseline, 'pose').get(child)!;
  const delta = transform(7, -4, 0.2);
  doc.beginBoneGesture(child, 'Pose drag');
  doc.previewBone({ kind: 'delta', delta });
  // The scaled parent's pose scale is not inherited, so compare worlds rather than raw locals.
  near(worlds(doc.rig, 'pose').get(child)!, multiply(delta, before));
  assert.equal(doc.rig.bones, bones);
  assert.equal(doc.scene, scene);
  doc.cancelGesture();
  assert.equal(doc.rig, baseline);
  assert.deepEqual(doc.rigSelection, { id: child, part: 'joint' });
});

test('reparent undo and redo restore the parent link with unchanged rest and posed worlds', () => {
  const doc = document();
  const [root, child] = chain(doc);
  doc.setMode('pose');
  doc.setBoneLocal(root, transform(10, 20, 0.4));
  doc.setMode('setup');
  const before = doc.rig, setup = worlds(before, 'setup'), pose = worlds(before, 'pose');
  assert.equal(doc.reparentBone(child, null), true);
  const after = doc.rig;
  assert.equal(after.bones.find(bone => bone.id === child)!.parentId, null);
  for (const [id, world] of worlds(after, 'setup')) near(world, setup.get(id)!);
  for (const [id, world] of worlds(after, 'pose')) near(world, pose.get(id)!);
  assert.equal(doc.undoLabel, 'Reparent bone');
  assert.equal(doc.undo(), true);
  assert.equal(doc.rig, before, 'Undo restores the exact previous rig');
  assert.equal(doc.rig.bones.find(bone => bone.id === child)!.parentId, root);
  assert.equal(doc.redo(), true);
  assert.equal(doc.rig, after, 'Redo restores the exact reparented rig');
});

test('aiming a child tip under a stretched parent preserves transverse scale', () => {
  let rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 100, y: 0 });
  rig = createRigBone(rig, 'b', 'a', { x: 100, y: 0 }, { x: 150, y: 0 });
  rig = editRigBone(rig, 'a', 'pose', { kind: 'endpoint', point: { x: 200, y: 0 } });
  rig = editRigBone(rig, 'b', 'pose', { kind: 'endpoint', point: { x: 200, y: 75 } });
  near(worlds(rig, 'pose').get('b')!, [0, 1.5, -1, 0, 200, 0]);
});

test('pose stretch and scale of a parent move children with its tip but never stretch or shear them', () => {
  let rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 100, y: 0 });
  rig = createRigBone(rig, 'b', 'a', { x: 100, y: 0 }, { x: 170, y: 70 });
  const rest = evaluateRig(rig, 'setup').find(bone => bone.id === 'b')!;
  for (const posed of [editRigBone(rig, 'a', 'pose', { kind: 'endpoint', point: { x: 200, y: 0 } }),
    setRigLocal(rig, 'a', transform(0, 0, 0.4, 3, 0.5), 'pose')]) {
    const a = evaluateRig(posed, 'pose').find(bone => bone.id === 'a')!, b = evaluateRig(posed, 'pose').find(bone => bone.id === 'b')!;
    nearPoint(b.start, a.end);
    const m = b.world;
    for (const [actual, expected] of [[Math.hypot(b.end.x - b.start.x, b.end.y - b.start.y), rest.length],
      [m[0] * m[2] + m[1] * m[3], 0], [Math.hypot(m[0], m[1]), 1], [Math.hypot(m[2], m[3]), 1]] as const) {
      assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
    }
  }
});
