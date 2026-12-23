import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, inverse, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Affine, Point } from '../src/math/affine.ts';
import { evaluateRig } from '../src/rig/authoring.ts';
import type { RigMode, RigState } from '../src/rig/authoring.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import type { RigidBindings } from '../src/rig/binding.ts';
import { automaticWeightSettings, automaticWeightedBinding, evaluateWeighted } from '../src/rig/weighted.ts';
import type { WeightedBinding, WeightedBindings } from '../src/rig/weighted.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgScene } from '../src/scene/types.ts';

interface CapturedDocument {
  readonly scene: SvgScene;
  readonly rig: RigState;
  readonly bindings: RigidBindings;
  readonly weighted: WeightedBindings;
  readonly selection: readonly string[];
  readonly undo: string | null;
  readonly redo: string | null;
}

const PAINT: PaintStyle = {
  fill: '#fa8020', stroke: null, fillRule: 'nonzero', fillOpacity: 0.8, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
};
function path(id: string, patch: Partial<PathNode> = {}): PathNode {
  return {
    id, sourceId: id, name: id, kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
    commands: [
      { type: 'M', x: 0, y: -5 }, { type: 'L', x: 80, y: -5 },
      { type: 'L', x: 80, y: 5 }, { type: 'L', x: 0, y: 5 }, { type: 'Z' },
    ],
    ...patch,
  };
}
function group(id: string, children: readonly SceneNode[], patch: Partial<GroupNode> = {}): GroupNode {
  return {
    id, sourceId: id, name: id, kind: 'group', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null, children, ...patch,
  };
}
function scene(children: readonly SceneNode[] = [group('g', [path('a'), path('b', { transform: transform(0, 20) })]), path('outside')]): SvgScene {
  return {
    width: 200, height: 160, viewBox: { minX: 0, minY: 0, width: 200, height: 160 },
    preserveAspectRatio: 'none', title: '', description: '', clipPaths: [], root: group('root', children),
  };
}
function chain(doc: ArtworkDocument): readonly [string, string] {
  doc.createBone(null, { x: 0, y: 0 }, { x: 40, y: 0 });
  const first = doc.rigSelection!.id;
  doc.createBone(first, { x: 40, y: 0 }, { x: 80, y: 0 });
  return [first, doc.rigSelection!.id];
}
function bind(doc: ArtworkDocument, selection: readonly string[] = ['a'], spacing = 8): WeightedBinding {
  doc.select(selection);
  assert.equal(doc.bindWeighted(spacing), true);
  return doc.weightedBindings.get('a')!;
}
function restPoints(binding: WeightedBinding): readonly Point[] {
  return binding.parts.flatMap(part => part.contours.flatMap(contour => contour.map(sample => sample.point)));
}
function points(doc: ArtworkDocument, id = 'a', mode: RigMode = doc.mode): readonly Point[] {
  return evaluateWeighted(doc.weightedBindings.get(id)!, doc.rig, mode).parts.flatMap(part => part.contours.flatMap(contour => contour));
}
function near(actual: readonly Point[], expected: readonly Point[]): void {
  assert.equal(actual.length, expected.length);
  actual.forEach((point, index) => {
    const other = expected[index]!;
    assert.ok(Math.abs(point.x - other.x) < 1e-8 * Math.max(1, Math.abs(other.x)), `x[${index}]: ${point.x} != ${other.x}`);
    assert.ok(Math.abs(point.y - other.y) < 1e-8 * Math.max(1, Math.abs(other.y)), `y[${index}]: ${point.y} != ${other.y}`);
  });
}
function authoredWorld(doc: ArtworkDocument, id = 'a'): Affine {
  return evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup').world(id);
}
/** Pose skinning recomputed from current rest/pose worlds, ignoring the stored inverse binds. */
function independentPose(doc: ArtworkDocument, id = 'a'): readonly Point[] {
  const binding = doc.weightedBindings.get(id)!;
  const rest = new Map(evaluateRig(doc.rig, 'setup').map(bone => [bone.id, bone.world]));
  const posed = new Map(evaluateRig(doc.rig, 'pose').map(bone => [bone.id, bone.world]));
  const palette = binding.boneIds.map(bone => multiply(posed.get(bone)!, inverse(rest.get(bone)!)));
  return binding.parts.flatMap(part => part.contours.flatMap(contour => contour.map(sample => {
    let x = 0, y = 0;
    for (const influence of sample.influences) {
      const point = transformPoint(palette[influence.bone]!, sample.point);
      x += point.x * influence.weight;
      y += point.y * influence.weight;
    }
    return { x, y };
  })));
}
/** The outside of every bend in these fixtures is plain blending; the inside corner is covered in weighted-binding.test.ts. */
function outer(doc: ArtworkDocument, values: readonly Point[]): readonly Point[] {
  const rest = restPoints(doc.weightedBindings.get('a')!);
  return values.filter((_, index) => rest[index]!.y < 0);
}
function capture(doc: ArtworkDocument): CapturedDocument {
  return { scene: doc.scene, rig: doc.rig, bindings: doc.bindings, weighted: doc.weightedBindings,
    selection: doc.selection, undo: doc.undoLabel, redo: doc.redoLabel };
}
function unchanged(doc: ArtworkDocument, before: CapturedDocument): void {
  assert.equal(doc.scene, before.scene);
  assert.equal(doc.rig, before.rig);
  assert.equal(doc.bindings, before.bindings);
  assert.equal(doc.weightedBindings, before.weighted);
  assert.equal(doc.selection, before.selection);
  assert.equal(doc.undoLabel, before.undo);
  assert.equal(doc.redoLabel, before.redo);
}

test('weighted bind recursively selects distinct leaves without replacing authored commands', () => {
  const doc = new ArtworkDocument(scene());
  chain(doc);
  const source = doc.scene, a = doc.nodes.get('a') as PathNode;
  bind(doc, ['g', 'a', 'g']);
  assert.deepEqual([...doc.weightedBindings.keys()], ['a', 'b']);
  assert.equal(doc.scene, source);
  assert.equal(doc.nodes.get('a'), a);
  assert.equal((doc.nodes.get('a') as PathNode).commands, a.commands);
  for (const binding of doc.weightedBindings.values()) {
    for (const part of binding.parts) for (const contour of part.contours) for (const sample of contour) {
      assert.ok(sample.influences.length > 0 && sample.influences.length <= 4);
      assert.ok(Math.abs(sample.influences.reduce((sum, influence) => sum + influence.weight, 0) - 1) < 1e-12);
      assert.ok(sample.influences.every(influence => influence.bone >= 0 && influence.bone < binding.boneIds.length));
    }
  }
  near(points(doc), restPoints(doc.weightedBindings.get('a')!));
  const bindings = doc.weightedBindings;
  assert.equal(doc.bindWeighted(8), false);
  assert.equal(doc.weightedBindings, bindings);
  assert.equal(doc.bindWeighted(4), true);
  assert.ok(restPoints(doc.weightedBindings.get('a')!).length > restPoints(bindings.get('a')!).length);
  doc.undo();
  assert.equal(doc.weightedBindings, bindings);
  doc.undo();
  assert.equal(doc.weightedBindings.size, 0);
  doc.redo();
  assert.equal(doc.weightedBindings, bindings);
});

test('bind, bend and reset consume unchanged binding samples with numerical skinning', () => {
  const doc = new ArtworkDocument(scene());
  const [, child] = chain(doc);
  const binding = bind(doc), rest = points(doc), authored = doc.scene;
  const bindings = doc.weightedBindings;
  doc.setMode('pose');
  doc.setBoneLocal(child, transform(40, 0, Math.PI / 2));
  assert.equal(doc.weightedBindings, bindings, 'pose does not rebind');
  assert.equal(doc.scene, authored);
  const boneWorlds = new Map(evaluateRig(doc.rig, 'pose').map(bone => [bone.id, bone.world]));
  const palette = binding.boneIds.map((id, index) => multiply(boneWorlds.get(id)!, binding.inverseBinds[index]!));
  const expected = binding.parts.flatMap(part => part.contours.flatMap(contour => contour.map(sample => {
    let x = 0, y = 0;
    for (const influence of sample.influences) {
      const point = transformPoint(palette[influence.bone]!, sample.point);
      x += point.x * influence.weight;
      y += point.y * influence.weight;
    }
    return { x, y };
  })));
  const bent = points(doc);
  near(outer(doc, bent), outer(doc, expected));
  assert.ok(bent.some((point, index) => Math.hypot(point.x - rest[index]!.x, point.y - rest[index]!.y) > 1));
  doc.resetPose();
  assert.equal(doc.weightedBindings, bindings);
  near(points(doc), rest);
  doc.undo(); near(points(doc), bent);
  doc.redo(); near(points(doc), rest);
});

test('every rest-edit transaction preserves weighted Setup points and authored worlds', () => {
  const doc = new ArtworkDocument(scene());
  const [first, child] = chain(doc);
  doc.createBone(null, { x: 100, y: 20 }, { x: 130, y: 30 });
  const other = doc.rigSelection!.id;
  doc.select(['g']); doc.bindRigid(first);
  bind(doc);
  const expected = points(doc), world = authoredWorld(doc);
  const edits = [
    () => doc.setBoneLocal(first, transform(10, -20, 0.7, 1.2, 0.8)),
    () => doc.setBoneLength(first, 65),
    () => doc.reparentBone(child, other),
    () => doc.renameBone(first, 'Rest root'),
    () => doc.createBone(null, { x: 30, y: 80 }, { x: 60, y: 80 }),
  ];
  for (const edit of edits) {
    const before = capture(doc);
    assert.equal(edit(), true);
    const after = capture(doc);
    near(points(doc), expected);
    near([transformPoint(authoredWorld(doc), { x: 1, y: 1 })], [transformPoint(world, { x: 1, y: 1 })]);
    doc.undo();
    assert.equal(doc.scene, before.scene);
    assert.equal(doc.rig, before.rig);
    assert.equal(doc.weightedBindings, before.weighted);
    near(points(doc), expected);
    doc.redo();
    assert.equal(doc.scene, after.scene);
    assert.equal(doc.rig, after.rig);
    assert.equal(doc.weightedBindings, after.weighted);
    near(points(doc), expected);
  }
});

test('rest rebinds refresh inverse binds so pose skinning matches independent LBS and reset reproduces Setup', () => {
  const doc = new ArtworkDocument(scene());
  const [first, child] = chain(doc);
  doc.createBone(null, { x: 100, y: 20 }, { x: 130, y: 30 });
  const other = doc.rigSelection!.id;
  bind(doc);
  const setup = points(doc, 'a', 'setup');
  doc.setMode('pose');
  doc.setBoneLocal(first, transform(0, 0, 0.3));
  doc.setBoneLocal(child, transform(40, 0, Math.PI / 3));
  doc.setBoneLocal(other, transform(100, 20, -0.4));
  near(outer(doc, points(doc, 'a', 'pose')), outer(doc, independentPose(doc)));
  doc.setMode('setup');
  const edits = [
    ['root length', () => doc.setBoneLength(first, 65)],
    ['child rest rotation', () => doc.setBoneLocal(child, transform(65, 0, 0.5))],
    ['reparent', () => doc.reparentBone(child, other)],
    ['deletion with surviving bones', () => doc.deleteBone(first)],
  ] as const;
  for (const [label, edit] of edits) {
    assert.equal(edit(), true, label);
    near(points(doc, 'a', 'setup'), setup);
    const posed = points(doc, 'a', 'pose');
    near(outer(doc, posed), outer(doc, independentPose(doc)));
    assert.ok(posed.some((point, index) => Math.hypot(point.x - setup[index]!.x, point.y - setup[index]!.y) > 1e-3), `${label}: pose deforms`);
  }
  assert.deepEqual(doc.rig.bones.map(bone => bone.id).sort(), [child, other].sort());
  doc.setMode('pose');
  assert.equal(doc.resetPose(), true);
  near(points(doc, 'a', 'pose'), setup);
  near(independentPose(doc), setup);
});

test('rest and pose gestures rebase from their baseline, cancel and return-to-start preserve redo', () => {
  const doc = new ArtworkDocument(scene());
  const [first, child] = chain(doc);
  doc.select(['g']); doc.bindRigid(first);
  bind(doc);
  const rest = points(doc), original = capture(doc);
  doc.rename('a', 'Renamed'); doc.undo();
  const baseline = capture(doc);
  doc.beginBoneGesture(first, 'Move rest');
  doc.previewBone({ kind: 'local', local: transform(12, 8, 0.4) });
  near(points(doc), rest);
  const preview = capture(doc);
  assert.throws(() => doc.previewBone({ kind: 'local', local: [1, 0, 0, 0, 0, 0] }));
  unchanged(doc, preview);
  assert.notEqual(doc.weightedBindings, baseline.weighted);
  doc.cancelGesture(); unchanged(doc, baseline);
  doc.beginBoneGesture(first, 'No rest movement');
  doc.previewBone({ kind: 'local', local: transform(4, 3) });
  doc.previewBone({ kind: 'local', local: IDENTITY });
  assert.equal(doc.commitGesture(), false);
  unchanged(doc, baseline);
  doc.beginBoneGesture(first, 'Move rest');
  doc.previewBone({ kind: 'local', local: transform(9, 7, 0.2) });
  assert.equal(doc.commitGesture(), true);
  const committed = doc.weightedBindings;
  assert.equal(doc.canRedo, false);
  doc.undo(); assert.equal(doc.weightedBindings, original.weighted);
  doc.redo(); assert.equal(doc.weightedBindings, committed);
  doc.setMode('pose');
  const poseBaseline = capture(doc);
  doc.beginBoneGesture(child, 'Bend');
  doc.previewBone({ kind: 'local', local: transform(40, 0, 1) });
  assert.equal(doc.weightedBindings, poseBaseline.weighted);
  doc.cancelGesture(); unchanged(doc, poseBaseline);
  doc.beginBoneGesture(child, 'Bend');
  doc.previewBone({ kind: 'local', local: transform(40, 0, 0.5) });
  assert.equal(doc.commitGesture(), true);
  assert.equal(doc.weightedBindings, poseBaseline.weighted);
});

test('artboard transforms move all descendant samples once and preserve gesture snapshots', () => {
  const doc = new ArtworkDocument(scene());
  const [first] = chain(doc);
  doc.select(['g']); doc.bindRigid(first);
  bind(doc, ['g']);
  const before = capture(doc), a = points(doc, 'a'), b = points(doc, 'b');
  const commands = (doc.nodes.get('a') as PathNode).commands;
  const delta = transform(17, -9, 0.35, 1.3, 0.7);
  doc.select(['g', 'a']);
  doc.beginGesture('Move weighted group');
  doc.previewTransform(delta);
  near(points(doc, 'a'), a.map(point => transformPoint(delta, point)));
  near(points(doc, 'b'), b.map(point => transformPoint(delta, point)));
  doc.previewTransform(transform(5, 6));
  near(points(doc, 'a'), a.map(point => transformPoint(transform(5, 6), point)));
  doc.previewTransform(IDENTITY);
  assert.equal(doc.commitGesture(), false);
  assert.equal(doc.scene, before.scene);
  assert.equal(doc.weightedBindings, before.weighted);
  doc.transform(delta);
  const moved = capture(doc);
  assert.equal((doc.nodes.get('a') as PathNode).commands, commands);
  near(points(doc, 'a'), a.map(point => transformPoint(delta, point)));
  doc.undo(); assert.equal(doc.weightedBindings, before.weighted);
  doc.redo(); assert.equal(doc.weightedBindings, moved.weighted);
  doc.undo();
  const canceled = capture(doc);
  doc.beginGesture('Cancel weighted movement'); doc.previewTransform(delta); doc.cancelGesture();
  unchanged(doc, canceled);
  assert.equal(doc.transform(IDENTITY), false);
  assert.equal(doc.canRedo, true);
});

test('rigid to weighted to rigid switches compensate authored placement without direct overlap', () => {
  const doc = new ArtworkDocument(scene());
  const [first, child] = chain(doc);
  doc.select(['g']); doc.bindRigid(first);
  doc.select(['a']); doc.bindRigid(child);
  doc.transform(transform(12, -8, 0.2));
  doc.setBoneLocal(first, transform(8, 2, 0.4));
  const world = authoredWorld(doc), commands = (doc.nodes.get('a') as PathNode).commands;
  bind(doc);
  const weightedScene = doc.scene, weighted = doc.weightedBindings;
  assert.equal(doc.bindings.has('a'), false);
  assert.equal(doc.bindings.has('g'), true);
  near([transformPoint(authoredWorld(doc), { x: 1, y: 1 })], [transformPoint(world, { x: 1, y: 1 })]);
  assert.equal((doc.nodes.get('a') as PathNode).commands, commands);
  const setup = points(doc);
  doc.setBoneLocal(first, transform(-20, 7, -0.5));
  near(points(doc), setup);
  doc.bindRigid(first);
  assert.equal(doc.weightedBindings.has('a'), false);
  assert.equal(doc.bindings.has('a'), true);
  near([transformPoint(authoredWorld(doc), { x: 0, y: -5 })], [transformPoint(world, { x: 0, y: -5 })]);
  doc.undo(); assert.equal(doc.weightedBindings.size, 1);
  doc.undo(); assert.equal(doc.weightedBindings, weighted); assert.equal(doc.scene, weightedScene);
  doc.unbindWeighted();
  assert.equal(doc.weightedBindings.size, 0);
  assert.equal((doc.nodes.get('a') as PathNode).commands, commands);
  near([transformPoint(authoredWorld(doc), { x: 0, y: -5 })], [setup[0]!]);
  assert.equal(doc.unbindWeighted(), false);
});

test('duplication, grouping, ungrouping and deletion retain independent weighted identities', () => {
  const doc = new ArtworkDocument(scene());
  chain(doc);
  bind(doc, ['g']);
  const original = doc.weightedBindings, setup = points(doc);
  doc.select(['g']); doc.duplicate();
  const copyGroup = doc.nodes.get(doc.selection[0]!) as GroupNode;
  const copyA = copyGroup.children[0]!.id;
  assert.equal(doc.weightedBindings.size, 4);
  assert.equal(doc.weightedBindings.get(copyA)!.nodeId, copyA);
  // A whole character's copy has the same weights on its own bones.
  const influences = (id: string) => { const binding = doc.weightedBindings.get(id)!; return binding.parts.flatMap(part => part.contours.flat(2)).map(sample =>
    sample.influences.map(influence => [binding.boneIds[influence.bone], influence.weight])); };
  const copied: Record<string, string> = { 'bone-1': 'bone-3', 'bone-2': 'bone-4' };
  assert.deepEqual(influences(copyA), influences('a').map(sample => sample.map(([bone, weight]) => [copied[bone as string], weight])));
  assert.equal(original.get('a')!.boneIds.length, 2);
  near(points(doc, copyA), setup);
  doc.transform(transform(20, 10));
  near(points(doc, copyA), setup.map(point => transformPoint(transform(20, 10), point)));
  near(points(doc), setup);
  doc.select(['a', 'b']); doc.group();
  const groupedId = doc.selection[0]!, groupedBindings = doc.weightedBindings;
  doc.ungroup();
  assert.equal(doc.weightedBindings, groupedBindings);
  assert.deepEqual(doc.selection, ['a', 'b']);
  near(points(doc), setup);
  doc.undo(); assert.equal(doc.nodes.has(groupedId), true);
  doc.redo();
  doc.select([copyGroup.id]);
  const beforeDelete = doc.weightedBindings;
  doc.remove();
  assert.equal(doc.weightedBindings.size, 2);
  assert.equal(doc.weightedBindings.has(copyA), false);
  for (const id of doc.weightedBindings.keys()) assert.equal(doc.nodes.has(id), true);
  doc.undo(); assert.equal(doc.weightedBindings, beforeDelete);
  doc.redo(); assert.equal(doc.weightedBindings.has(copyA), false);
});

test('ungrouping a rigid parent never introduces a direct rigid binding on a weighted child', () => {
  const doc = new ArtworkDocument(scene());
  const [first, child] = chain(doc);
  doc.select(['g']); doc.bindRigid(first);
  bind(doc);
  const expected = points(doc);
  doc.setBoneLocal(first, transform(5, 20, 0.5));
  doc.select(['g']); doc.ungroup();
  assert.equal(doc.bindings.has('g'), false);
  assert.equal(doc.bindings.has('a'), false);
  assert.equal(doc.bindings.has('b'), true);
  near(points(doc), expected);
  doc.setMode('pose'); doc.setBoneLocal(child, transform(40, 0, 0.7));
  assert.ok(points(doc).some((point, index) => Math.hypot(point.x - expected[index]!.x, point.y - expected[index]!.y) > 1));
  doc.setMode('setup'); doc.unbindWeighted();
  assert.equal(doc.weightedBindings.size, 0);
  near([transformPoint(authoredWorld(doc), { x: 0, y: -5 })], [expected[0]!]);
});

test('bone deletion remaps surviving influences, last-bone deletion detaches, undo restores maps', () => {
  const doc = new ArtworkDocument(scene());
  const [first, child] = chain(doc);
  doc.createBone(null, { x: 120, y: 0 }, { x: 160, y: 0 });
  const survivor = doc.rigSelection!.id;
  const binding = bind(doc), setup = points(doc), before = doc.weightedBindings;
  doc.deleteBone(child);
  const afterChild = doc.weightedBindings;
  assert.equal(doc.weightedBindings.get('a')!.boneIds.includes(child), false);
  near(points(doc), setup);
  doc.deleteBone(first);
  assert.deepEqual(doc.weightedBindings.get('a')!.boneIds, [survivor]);
  near(points(doc), setup);
  for (const part of doc.weightedBindings.get('a')!.parts) for (const contour of part.contours) for (const sample of contour) {
    assert.deepEqual(sample.influences, [{ bone: 0, weight: 1 }]);
  }
  const commands = (doc.nodes.get('a') as PathNode).commands;
  doc.deleteBone(survivor);
  assert.equal(doc.rig.bones.length, 0);
  assert.equal(doc.weightedBindings.size, 0);
  assert.equal((doc.nodes.get('a') as PathNode).commands, commands);
  doc.undo(); near(points(doc), setup);
  doc.undo(); assert.equal(doc.weightedBindings, afterChild);
  doc.undo(); assert.equal(doc.weightedBindings, before);
  assert.equal(doc.weightedBindings.get('a'), binding);
});

test('binding protection is atomic for hidden, locked and clipped leaves or ancestors', () => {
  for (const patch of [{ visible: false }, { locked: true }, { clipPath: 'clip' }]) {
    for (const inherited of [false, true]) {
      const protectedBranch = inherited
        ? group('protected', [path('blocked')], patch)
        : group('protected', [path('blocked', patch)]);
      const doc = new ArtworkDocument(scene([path('a'), protectedBranch]));
      chain(doc);
      doc.select(['a']); doc.rename('a', 'Temporary'); doc.undo();
      doc.select(['a', 'protected']);
      const before = capture(doc);
      if ('clipPath' in patch) {
        // Clipped layers are left out by name; the rest of the selection still binds, in one step.
        const report = { bound: 0, attached: 0, skipped: [] as string[] };
        assert.equal(doc.bindWeighted(8, report), true);
        assert.deepEqual(report, { bound: 1, attached: 0, skipped: ['blocked'] });
        assert.deepEqual([...doc.weightedBindings.keys()], ['a']);
        doc.undo(); assert.equal(doc.weightedBindings.size, 0);
      } else {
        assert.throws(() => doc.bindWeighted(8), /hidden|locked/);
        unchanged(doc, before);
      }
      const unbound = capture(doc);
      assert.throws(() => doc.unbindWeighted(), /hidden|locked|clip/);
      unchanged(doc, unbound);
      doc.select(['blocked']);
      const leafBefore = capture(doc);
      assert.throws(() => doc.bindWeighted(8), /hidden|locked|clip/);
      unchanged(doc, leafBefore);
    }
  }
});

test('binding a whole character keeps parts attached to bones and binds only the loose ones', () => {
  const doc = new ArtworkDocument(scene([group('g', [path('a'), group('shoe', [path('sole')]), path('b', { transform: transform(0, 20) })])]));
  const [first] = chain(doc);
  doc.select(['shoe']); doc.bindRigid(first);
  const attached = doc.bindings.get('shoe');
  doc.select(['g']);
  const report = { bound: 0, attached: 0, skipped: [] as string[] };
  assert.equal(doc.bindWeighted(8, report), true);
  assert.deepEqual(report, { bound: 2, attached: 1, skipped: [] });
  assert.deepEqual([...doc.weightedBindings.keys()], ['a', 'b']);
  assert.equal(doc.bindings.get('shoe'), attached);
  // Select all picks flat layers one by one; an attached one still stays attached beside loose ones.
  doc.undo(); doc.select(['a', 'shoe']);
  const mixed = { bound: 0, attached: 0, skipped: [] as string[] };
  assert.equal(doc.bindWeighted(8, mixed), true);
  assert.deepEqual(mixed, { bound: 1, attached: 1, skipped: [] });
  // Selecting the attached part itself is an explicit wish to make it bend.
  doc.select(['shoe']); assert.equal(doc.bindWeighted(8), true); assert.ok(doc.weightedBindings.has('sole'));
  doc.undo(); doc.undo();
  doc.select(['a', 'b']); doc.bindRigid(first); doc.select(['g']);
  const before = capture(doc);
  assert.throws(() => doc.bindWeighted(8), /already attached to a bone/);
  unchanged(doc, before);
});

test('unsupported geometry and numerical validation never publish a broken binding', () => {
  const invalidPaths = [
    path('bad', { paint: { ...PAINT, stroke: '#000', dashArray: [2, 2] } }),
    path('bad', { commands: [{ type: 'M', x: 0, y: 0 }, { type: 'L', x: 5, y: 5 }] }),
    path('bad', { transform: [1, 0, 0, 0, 0, 0] }),
  ];
  for (const invalid of invalidPaths) {
    const doc = new ArtworkDocument(scene([path('a'), invalid]));
    chain(doc);
    doc.select(['a', 'bad']);
    const report = { bound: 0, attached: 0, skipped: [] as string[] };
    assert.equal(doc.bindWeighted(8, report), true);
    assert.deepEqual(report, { bound: 1, attached: 0, skipped: ['bad'] });
    assert.deepEqual([...doc.weightedBindings.keys()], ['a']);
    doc.undo(); doc.select(['bad']);
    const before = capture(doc);
    assert.throws(() => doc.bindWeighted(8));
    unchanged(doc, before);
  }
  const doc = new ArtworkDocument(scene());
  doc.select(['a']);
  const emptyRig = capture(doc);
  assert.throws(() => doc.bindWeighted(8), /bone/);
  unchanged(doc, emptyRig);
  chain(doc); bind(doc);
  doc.rename('a', 'Temporary'); doc.undo();
  for (const spacing of [0, -1, NaN, Infinity, 0.5, 129]) {
    const before = capture(doc);
    assert.throws(() => doc.bindWeighted(spacing));
    unchanged(doc, before);
  }
  const beforeTransform = capture(doc);
  assert.throws(() => doc.transform([1, 0, 0, 0, 0, 0]));
  unchanged(doc, beforeTransform);
  doc.beginGesture('Invalid preview');
  assert.throws(() => doc.previewTransform([1, 0, 0, 1, Infinity, 0]));
  doc.cancelGesture(); unchanged(doc, beforeTransform);
  const first = doc.rig.bones[0]!.id;
  doc.beginBoneGesture(first, 'Invalid rest');
  assert.throws(() => doc.previewBone({ kind: 'local', local: [1, 0, 0, 0, 0, 0] }));
  doc.cancelGesture(); unchanged(doc, beforeTransform);
});

test('weighted commands honor mode, root protection and empty-selection no-ops without consuming redo', () => {
  const doc = new ArtworkDocument(scene());
  chain(doc); bind(doc);
  doc.rename('a', 'Temporary'); doc.undo();
  const before = capture(doc);
  assert.equal(doc.bindWeighted(8), false);
  unchanged(doc, before);
  doc.select([]);
  const empty = capture(doc);
  assert.equal(doc.bindWeighted(8), false);
  assert.equal(doc.unbindWeighted(), false);
  unchanged(doc, empty);
  doc.select(['root']);
  const root = capture(doc);
  assert.throws(() => doc.bindWeighted(8), /root/);
  assert.throws(() => doc.unbindWeighted(), /root/);
  unchanged(doc, root);
  doc.select(['a']); doc.setMode('pose');
  const posed = capture(doc);
  assert.throws(() => doc.bindWeighted(8), /Setup/);
  assert.throws(() => doc.unbindWeighted(), /Setup/);
  unchanged(doc, posed);
});

test('fixed-sample candidates preserve manual weights, saved state and redo until one explicit Apply command', () => {
  const doc = new ArtworkDocument(scene());
  const [first] = chain(doc), source = bind(doc);
  doc.setVertexWeight('a', first, [{ part: 0, contour: 0, vertex: 0 }], 0.123);
  const manual = doc.weightedBindings.get('a')!;
  doc.rename('a', 'temporary'); doc.undo();
  const before = capture(doc), saved = doc.projectState();
  const settings = automaticWeightSettings(doc.rig, source.spacing, 'smooth');
  const preview = automaticWeightedBinding(doc.automaticWeightSource('a', 1), doc.rig, settings);
  unchanged(doc, before);
  assert.deepEqual(doc.projectState(), saved, 'candidate weights are not serialized');
  assert.equal(preview.spacing, manual.spacing, 'preview ignores new spacing on an existing binding');
  assert.deepEqual(restPoints(preview), restPoints(manual));
  assert.notDeepEqual(preview.parts, manual.parts);
  assert.equal(doc.canRedo, true, 'cancelling a view-only candidate leaves redo untouched');
  assert.equal(doc.applyAutomaticWeights('a', settings, 1), true);
  assert.equal(doc.undoLabel, 'Apply automatic weights');
  assert.deepEqual(doc.weightedBindings.get('a'), preview);
  doc.undo(); assert.equal(doc.weightedBindings.get('a'), manual);
  doc.redo(); assert.deepEqual(doc.weightedBindings.get('a'), preview);
});

test('settings-only automatic edits are undoable and retain config on duplicate and bone deletion', () => {
  const doc = new ArtworkDocument(scene());
  const [first, second] = chain(doc); bind(doc);
  const settings = { preset: 'balanced' as const, bones: [
    { boneId: first, range: 1000, softness: 0 }, { boneId: second, range: 1000, softness: 0 },
  ] };
  doc.applyAutomaticWeights('a', settings);
  const original = doc.weightedBindings.get('a')!;
  assert.equal(doc.applyAutomaticWeights('a', { ...settings, bones: settings.bones.map(bone => ({ ...bone, range: 2000 })) }), true);
  assert.deepEqual(doc.weightedBindings.get('a')!.parts, original.parts, 'hard envelope size can change settings without changing weights');
  doc.undo(); assert.equal(doc.weightedBindings.get('a'), original);
  doc.duplicate();
  const copy = doc.weightedBindings.get(doc.selection[0]!)!, own = doc.rig.bones.slice(2).map(bone => bone.id);
  assert.deepEqual(copy.automatic, { ...original.automatic, bones: original.automatic!.bones.map((bone, index) => ({ ...bone, boneId: own[index] })) });
  doc.deleteBone(own[1]!);
  assert.deepEqual(doc.weightedBindings.get(copy.nodeId)!.automatic!.bones.map(bone => bone.boneId), [own[0]]);
  assert.deepEqual(doc.weightedBindings.get('a')!.automatic, original.automatic);
  doc.undo(); assert.equal(doc.weightedBindings.get(copy.nodeId), copy);
});

test('initial automatic candidates do not bind until Apply and reject unsupported or protected artwork', () => {
  const doc = new ArtworkDocument(scene());
  chain(doc); doc.select(['a']);
  const before = capture(doc), candidate = doc.automaticWeightSource('a', 6);
  unchanged(doc, before); assert.equal(doc.weightedBindings.size, 0);
  doc.applyAutomaticWeights('a', candidate.automatic!, 6);
  assert.deepEqual(doc.weightedBindings.get('a'), candidate);
  doc.undo(); assert.equal(doc.weightedBindings.size, 0);
  doc.setMode('pose');
  assert.throws(() => doc.applyAutomaticWeights('a', candidate.automatic!, 6), /Setup/);
  const invalid = new ArtworkDocument(scene([path('bad', { paint: { ...PAINT, stroke: '#000', dashArray: [2, 2] } })]));
  chain(invalid);
  assert.throws(() => invalid.automaticWeightSource('bad'), /stroke/i);
});

test('artboard resize changes canvas extents only, validates atomically, and shares bounded undo history', () => {
  const doc = new ArtworkDocument({ ...scene(), viewBox: { minX: 12, minY: -10, width: 200, height: 160 } });
  chain(doc); bind(doc);
  const source = doc.scene, rig = doc.rig, weighted = doc.weightedBindings;
  assert.equal(doc.resizeArtboard(300, 240), true);
  assert.deepEqual(doc.scene.viewBox, { minX: 12, minY: -10, width: 300, height: 240 });
  assert.equal(doc.scene.root, source.root); assert.equal(doc.rig, rig); assert.equal(doc.weightedBindings, weighted);
  assert.equal(doc.undoLabel, 'Resize artboard');
  doc.undo(); assert.equal(doc.scene, source);
  doc.redo(); assert.equal(doc.scene.width, 300);
  for (const width of [0, -1, NaN, Infinity, 1e9 + 1]) assert.throws(() => doc.resizeArtboard(width, 10), /dimensions/);
  const valid = doc.scene;
  doc.setCommitValidator(() => { throw new Error('Rejected canvas'); });
  assert.throws(() => doc.resizeArtboard(400, 200), /Rejected canvas/);
  assert.equal(doc.scene, valid);
  doc.setCommitValidator(null); doc.setMode('pose');
  const poseRig = doc.rig;
  assert.equal(doc.resizeArtboard(20, 20), true, 'extent-only resize is safe in Pose');
  assert.equal(doc.rig, poseRig);
  assert.equal(doc.hasActiveGesture, false);
  doc.beginBoneGesture(doc.rig.bones[0]!.id, 'Pose gesture');
  assert.equal(doc.hasActiveGesture, true);
  assert.throws(() => doc.resizeArtboard(30, 30), /gesture/);
  doc.cancelGesture();
  assert.equal(doc.hasActiveGesture, false);
  doc.setAnimating(true);
  assert.equal(doc.resizeArtboard(30, 30), true, 'extent-only resize is safe in Animate');
  assert.equal(doc.rig, poseRig);
  doc.undo();
  const redo = doc.redoLabel;
  assert.equal(doc.resizeArtboard(20, 20), false);
  assert.equal(doc.redoLabel, redo, 'no-op resize preserves redo');
});

test('gradient fill and overlapping stroke retain their bind material frames through corrections, rest edits and artwork history', () => {
  const definition = {
    id: 'gradient', sourceId: 'original', units: 'objectBoundingBox' as const, transform: [1, .2, -.1, 1, .1, -.2] as Affine,
    x1: { value: 0, unit: 'percent' as const }, y1: { value: 0, unit: 'number' as const },
    x2: { value: 100, unit: 'percent' as const }, y2: { value: 1, unit: 'number' as const },
    stops: [{ offset: 0, color: '#f80', opacity: .3 }, { offset: .4, color: 'blue', opacity: .7 }, { offset: 1, color: '#f0f', opacity: .5 }],
  };
  const leaf = path('a', { opacity: .7, paint: { ...PAINT, fill: 'url(#gradient)', stroke: 'url(#gradient)', strokeWidth: 12, strokeOpacity: .4 } });
  const artwork: SvgScene = { ...scene([group('nested', [leaf], { transform: transform(13, 27, .3, 1.4, .8) })]), linearGradients: [definition] };
  const doc = new ArtworkDocument(artwork), source = doc.scene;
  const [first, second] = chain(doc), binding = bind(doc, ['a'], 4);
  assert.deepEqual(binding.parts.map(part => part.layer), ['fill', 'stroke']);
  const expected = multiply(authoredWorld(doc), multiply([80,0,0,10,0,-5], definition.transform));
  for (const part of binding.parts) {
    assert.deepEqual(part.gradient!.transform, expected, 'authored path bbox excludes the twelve-unit stroke');
    assert.deepEqual(part.gradient!.stops, definition.stops);
  }
  const setup = evaluateWeighted(binding, doc.rig, 'setup');
  assert.deepEqual(setup.warnings, binding.warnings, 'fill/stroke overlap is legitimate compositing, not a fold');
  assert.ok(setup.parts.every(part => part.gradient!.patches.length === part.triangles.length / 3));
  const fixed = restPoints(binding);
  doc.setVertexWeight('a', second, [{ part: 0, contour: 0, vertex: 0 }], .25);
  const corrected = doc.weightedBindings.get('a')!;
  assert.equal(corrected.parts[0]!.gradient, binding.parts[0]!.gradient);
  assert.deepEqual(corrected.manual, ['0:0:0']);
  doc.applyAutomaticWeights('a', corrected.automatic!, 4, true);
  const automatic = doc.weightedBindings.get('a')!;
  assert.deepEqual(automatic.parts[0]!.contours[0]![0]!.influences, corrected.parts[0]!.contours[0]![0]!.influences);
  doc.setBoneLength(first, 47);
  const rebound = doc.weightedBindings.get('a')!;
  near(restPoints(rebound), fixed);
  assert.deepEqual(rebound.parts.map(part => part.gradient), binding.parts.map(part => part.gradient));
  doc.select(['a']);
  const delta = transform(8, -3, .2, 1.2, .9);
  doc.transform(delta);
  const moved = doc.weightedBindings.get('a')!;
  for (let i = 0; i < moved.parts.length; i++) assert.deepEqual(moved.parts[i]!.gradient!.transform, multiply(delta, expected));
  doc.undo(); assert.deepEqual(doc.weightedBindings.get('a')!.parts.map(part => part.gradient), rebound.parts.map(part => part.gradient));
  doc.redo(); assert.equal(doc.weightedBindings.get('a'), moved);
  doc.setMode('pose'); doc.setBoneLocal(second, transform(40, 0, .15));
  const posed = evaluateWeighted(doc.weightedBindings.get('a')!, doc.rig, 'pose');
  assert.ok(posed.parts.some(part => part.gradient!.patches.some(patch => patch.transform.some((value, i) => value !== setup.parts[0]!.gradient!.patches[0]!.transform[i]))));
  doc.resetPose();
  near(points(doc), restPoints(moved));
  assert.equal(doc.scene.root.children[0]!.kind, 'group');
  assert.equal(source.root.children[0]!.kind === 'group' && source.root.children[0]!.children[0], leaf, 'binding never replaces authored commands');
  // Pose scaling does not propagate into child bases; collapse every driving
  // palette explicitly instead of assuming the root also scales its children.
  for (const bone of doc.rig.bones) {
    const local = bone.restLocal;
    doc.setBoneLocal(bone.id, [local[0] * .001, local[1] * .001, local[2], local[3], local[4], local[5]]);
  }
  const pinched = evaluateWeighted(doc.weightedBindings.get('a')!, doc.rig, 'pose');
  assert.ok(pinched.warnings.some(warning => /squeezed almost flat/.test(warning)));
  assert.ok(pinched.parts.every(part => part.contours[0]!.length > 3 && part.triangles.length > 0 && part.gradient!.patches.length > 0),
    'Damaged poses warn but keep their gradient, never vanish or turn into a flat replacement color');
});
