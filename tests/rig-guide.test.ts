import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { ArtworkWorkspace } from '../src/editor/workspace.ts';
import { IDENTITY, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Affine } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { evaluateRig } from '../src/rig/authoring.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import { MAX_RIG_GUIDE_BONES, MAX_RIG_GUIDE_BYTES } from '../src/rig/guide.ts';
import type { GroupNode, PaintStyle, PathNode, SvgScene } from '../src/scene/types.ts';

const paint: PaintStyle = { fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0 };
interface TestGuide {
  format: string;
  version: number;
  character: string;
  coordinate_system: string;
  viewBox: number[];
  notes: string;
  bones: { name: string; parent: string | null; start: number[]; end: number[]; target: string | null }[];
}
function part(id: string): PathNode {
  return { id, sourceId: id, name: 'Renamed layer', kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint, clipPath: null,
    commands: [{ type: 'M', x: 0, y: 0 }, { type: 'L', x: 30, y: 0 }, { type: 'L', x: 30, y: 10 },
      { type: 'L', x: 0, y: 10 }, { type: 'Z' }] };
}
function scene(rootTransform: Affine = IDENTITY): SvgScene {
  const character: GroupNode = { id: 'character', sourceId: 'fixture-artwork', name: 'Renamed layer', kind: 'group',
    transform: IDENTITY, opacity: 1, visible: true, locked: false, paint, clipPath: null,
    children: [part('piece'), part('spare'), part('weighted')] };
  return { width: 200, height: 100, viewBox: { minX: 0, minY: 0, width: 200, height: 100 },
    preserveAspectRatio: 'none', title: '', description: '', clipPaths: [],
    root: { ...character, id: 'root', sourceId: null, transform: rootTransform, children: [character] } };
}
function guide(): TestGuide {
  return { format: 'rigleaf-rig-guide', version: 1, character: 'fixture', coordinate_system: 'svg-user',
    viewBox: [0, 0, 200, 100], notes: '<img src=x onerror=alert(1)> __proto__ raw notes', bones: [
      { name: 'branch', parent: 'root', start: [25, 30], end: [45, 50], target: 'piece' },
      { name: 'root', parent: null as string | null, start: [10, 10], end: [10, 25], target: null as string | null },
    ] };
}
function near(actual: readonly number[], expected: readonly number[]): void {
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-8, `${actual} != ${expected}`));
}

test('absolute offset branches sort parents, map root exactly once and drive rigid art without changing authored geometry', () => {
  const root = transform(240, 240, 0.2, 1.5, 0.75), doc = new ArtworkDocument(scene(root));
  const before = doc.scene, report = doc.importRigGuide(JSON.stringify(guide()));
  assert.deepEqual(report, { bones: 2, rigidTargets: 1, skeletonOnly: 1, notes: guide().notes });
  assert.equal(doc.scene, before);
  assert.equal(doc.undoLabel, 'Import rig guide');
  const evaluated = evaluateRig(doc.rig, 'setup');
  for (const input of guide().bones) {
    const bone = evaluated.find(bone => bone.name === input.name)!;
    const start = transformPoint(root, { x: input.start[0]!, y: input.start[1]! });
    const end = transformPoint(root, { x: input.end[0]!, y: input.end[1]! });
    near([bone.start.x, bone.start.y, bone.end.x, bone.end.y], [start.x, start.y, end.x, end.y]);
  }
  const binding = doc.bindings.get('piece')!;
  const setup = evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup');
  near(setup.world('piece'), root);
  const branch = doc.rig.bones.find(bone => bone.name === 'branch')!;
  doc.setMode('pose');
  doc.setBoneLocal(branch.id, multiply(branch.restLocal, transform(0, 0, 0.7)));
  const posed = evaluateRigid(doc.scene, doc.rig, doc.bindings, 'pose');
  const bone = evaluateRig(doc.rig, 'pose').find(bone => bone.id === branch.id)!;
  near(posed.world('piece'), multiply(multiply(bone.world, binding.inverseBind), binding.bindWorld));
  near(posed.world('spare'), setup.world('spare'));
  assert.equal(doc.scene, before);
});

test('guide import appends to existing rigs, rigid/weighted bindings and clips with one history entry and fresh IDs', () => {
  const doc = new ArtworkDocument(scene());
  doc.createBone(null, { x: 0, y: 0 }, { x: 30, y: 0 });
  doc.select(['spare']); doc.bindRigid('bone-1');
  doc.select(['weighted']); doc.bindWeighted(5);
  doc.setAnimating(true); doc.createClip('Existing');
  doc.insertKey('clip-1', 'bone', 'bone-1', 'rotation', 0.5, 0.4);
  doc.setMode('setup');
  const old = doc.projectState(), oldWeighted = doc.weightedBindings, oldClips = doc.clips;
  doc.importRigGuide(JSON.stringify(guide()));
  assert.equal(doc.rig.bones[0], old.rig.bones[0]);
  assert.equal(doc.bindings.get('spare'), old.bindings[0]);
  assert.equal(doc.weightedBindings, oldWeighted); assert.equal(doc.clips, oldClips);
  const firstIds = doc.rig.bones.slice(1).map(bone => bone.id);
  const imported = doc.projectState();
  doc.undo();
  assert.equal(doc.rig, old.rig); assert.equal(doc.bindings.size, 1);
  assert.equal(doc.weightedBindings, oldWeighted); assert.equal(doc.clips, oldClips);
  doc.redo(); assert.deepEqual(doc.projectState(), imported);
  doc.undo(); doc.importRigGuide(JSON.stringify(guide()));
  assert.ok(doc.rig.bones.slice(1).every(bone => !firstIds.includes(bone.id)));
});

test('workspace history and save/reopen retain imported bones, attachments and normalized source frame', () => {
  const doc = new ArtworkDocument(scene()), workspace = new ArtworkWorkspace();
  workspace.add(doc, 'Guide', { filename: 'fixture.svg', originalSource: '<svg/>' });
  doc.importRigGuide(JSON.stringify(guide())); workspace.observe();
  const state = doc.projectState();
  assert.equal(workspace.undoLabel, 'Import rig guide');
  workspace.undo(); assert.equal(doc.rig.bones.length, 0); assert.equal(doc.bindings.size, 0);
  workspace.redo(); assert.deepEqual(doc.projectState(), state);
  const reopened = ArtworkDocument.fromProject(decodeProject(encodeProject(workspace.capture())).artboards[0]!);
  assert.deepEqual(reopened.projectState(), state);
});

test('commit validator failure rolls back every guide domain, allocator and redo', () => {
  const doc = new ArtworkDocument(scene());
  doc.createBone(null, { x: 0, y: 0 }, { x: 10, y: 0 }); doc.undo();
  const before = doc.projectState();
  let calls = 0;
  doc.setCommitValidator(() => { calls++; throw new Error('Rejected project limit'); });
  assert.throws(() => doc.importRigGuide(JSON.stringify(guide())), /Rejected project limit/);
  assert.equal(calls, 1); assert.deepEqual(doc.projectState(), before); assert.equal(doc.canRedo, true);
  doc.setCommitValidator(null); doc.redo(); assert.equal(doc.rig.bones.length, 1);
});

test('invalid, malicious and resource-exhausting guides reject atomically without consuming history or IDs', () => {
  const mutations: ((value: TestGuide) => void)[] = [
    value => { value.version = 2; }, value => { value.format = 'other'; },
    value => { value.coordinate_system = 'local'; }, value => { value.character = 'wrong'; },
    value => { value.viewBox[0] = 1; }, value => { value.bones[0]!.parent = 'missing'; },
    value => { value.bones[0]!.parent = 'branch'; }, value => { value.bones[1]!.parent = 'branch'; },
    value => { value.bones[0]!.name = 'root'; }, value => { value.bones[1]!.target = 'piece'; },
    value => { value.bones[0]!.target = 'missing'; }, value => { value.bones[0]!.start = [1]; },
    value => { value.bones[0]!.start = [1e10, 0]; }, value => { value.bones[0]!.end = [...value.bones[0]!.start]; },
    value => { value.notes = 'x'.repeat(16_001); }, value => { value.bones = []; },
    value => { value.bones = Array.from({ length: MAX_RIG_GUIDE_BONES + 1 }, () => value.bones[0]!); },
  ];
  const doc = new ArtworkDocument(scene());
  doc.createBone(null, { x: 0, y: 0 }, { x: 10, y: 0 }); doc.undo();
  const state = doc.projectState();
  const sources = mutations.map(mutate => { const value = guide(); mutate(value); return JSON.stringify(value); });
  sources.push('{', 'null', '[]', JSON.stringify({ ...guide(), __proto__: null, constructor: {} }),
    JSON.stringify(guide()).replace('"version":1', '"version":1,"__proto__":{"polluted":true}'),
    JSON.stringify(guide()).replace('[25,30]', '[1e999,30]'),
    ' '.repeat(MAX_RIG_GUIDE_BYTES + 1), JSON.stringify({ ...guide(), notes: '💣'.repeat(MAX_RIG_GUIDE_BYTES / 4) }));
  for (const source of sources) {
    assert.throws(() => doc.importRigGuide(source));
    assert.deepEqual(doc.projectState(), state); assert.equal(doc.canRedo, true);
  }
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

test('source IDs cannot be ambiguous, foreign or already bound; layer labels never establish identity', () => {
  for (const conflict of ['rigid', 'weighted'] as const) {
    const doc = new ArtworkDocument(scene()); doc.createBone(null, { x: 0, y: 0 }, { x: 30, y: 0 });
    doc.select(['piece']); if (conflict === 'rigid') doc.bindRigid('bone-1'); else doc.bindWeighted(5);
    const before = doc.projectState();
    assert.throws(() => doc.importRigGuide(JSON.stringify(guide())), /already has a binding/);
    assert.deepEqual(doc.projectState(), before);
  }
  const original = scene(), character = original.root.children[0] as GroupNode;
  const duplicate = { ...part('duplicate'), sourceId: 'piece' };
  const ambiguous = new ArtworkDocument({ ...original, root: { ...original.root, children: [character, duplicate] } });
  assert.throws(() => ambiguous.importRigGuide(JSON.stringify(guide())), /resolve uniquely/);
  const wrongCharacter = new ArtworkDocument({ ...original, root: { ...original.root,
    children: [{ ...character, sourceId: 'other-artwork', name: 'fixture-artwork' }] } });
  assert.throws(() => wrongCharacter.importRigGuide(JSON.stringify(guide())), /character source ID/);
  const foreign = guide(); foreign.bones[0]!.target = 'outside';
  const outside = new ArtworkDocument({ ...original, root: { ...original.root, children: [character, part('outside')] } });
  assert.throws(() => outside.importRigGuide(JSON.stringify(foreign)), /within the character/);
});

test('Setup and idle guards protect imported state; prototype-like bone names are ordinary data', () => {
  const doc = new ArtworkDocument(scene()), source = JSON.stringify(guide());
  doc.setMode('pose'); assert.throws(() => doc.importRigGuide(source), /Setup/); doc.setMode('setup');
  doc.createBone(null, { x: 0, y: 0 }, { x: 10, y: 0 });
  doc.beginBoneGesture('bone-1', 'Moving'); assert.throws(() => doc.importRigGuide(source), /gesture/); doc.cancelGesture();
  const value = guide(); value.bones[1]!.name = '__proto__'; value.bones[0]!.parent = '__proto__';
  doc.importRigGuide(JSON.stringify(value));
  assert.ok(doc.rig.bones.some(bone => bone.name === '__proto__'));
});

test('empty placement adopts source normalization once without moving existing rig coordinates or keys', () => {
  const empty = scene(), doc = new ArtworkDocument({ ...empty, root: { ...empty.root, children: [] } });
  doc.createBone(null, { x: 2, y: 3 }, { x: 12, y: 3 });
  const oldRig = doc.rig;
  const imported = scene(transform(240, 240));
  doc.placeScene({ ...imported, viewBox: { minX: -240, minY: -240, width: 200, height: 100 } }, 'Fixture', true);
  assert.equal(doc.rig, oldRig);
  const value = guide(); value.viewBox = [-240, -240, 200, 100];
  doc.importRigGuide(JSON.stringify(value));
  const branch = evaluateRig(doc.rig, 'setup').find(bone => bone.name === 'branch')!;
  near([branch.start.x, branch.start.y], [265, 270]);
  const piece = [...doc.nodes.values()].find(node => node.sourceId === 'piece')!;
  near(evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup').world(piece.id), transform(240, 240));
});
