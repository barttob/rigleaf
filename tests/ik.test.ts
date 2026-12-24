import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { blendClipValues } from '../src/animation/clips.ts';
import { evaluateAnimationPreview, sampleAnimation } from '../src/animation/preview.ts';
import { keyPose } from '../src/animation/stage-authoring.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { transform, type Affine, type Point } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { createRigBone, createRigIk, editRigBone, EMPTY_RIG, evaluateRig, reparentRigBone, setRigIk, setRigLocal } from '../src/rig/authoring.ts';
import type { EvaluatedRigBone, RigState } from '../src/rig/authoring.ts';
import type { IkBend } from '../src/rig/ik.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';

function near(actual: Point, expected: Point, tolerance = 1e-9): void {
  assert.ok(Math.hypot(actual.x - expected.x, actual.y - expected.y) <= tolerance, JSON.stringify({ actual, expected }));
}
function bone(rig: RigState, id: string, mode: 'setup' | 'pose' = 'pose'): EvaluatedRigBone {
  return evaluateRig(rig, mode).find(item => item.id === id)!;
}
const size = (item: EvaluatedRigBone): number => Math.hypot(item.end.x - item.start.x, item.end.y - item.start.y);
/** Sign of the on-screen turn from the thigh to the shin; positive is clockwise. */
function turn(rig: RigState): number {
  const a = bone(rig, 'thigh'), b = bone(rig, 'shin');
  return Math.sign((a.end.x - a.start.x) * (b.end.y - b.start.y) - (a.end.y - a.start.y) * (b.end.x - b.start.x));
}
function move(rig: RigState, id: string, point: Point): RigState {
  const { start } = bone(rig, id);
  return editRigBone(rig, id, 'pose', { kind: 'delta', delta: [1, 0, 0, 1, point.x - start.x, point.y - start.y] });
}
/** Hip → thigh (50) → shin (40) → foot, straight down, steered by `goal`. */
function leg(): RigState {
  let rig = createRigBone(EMPTY_RIG, 'hip', null, { x: 100, y: 20 }, { x: 100, y: 50 });
  rig = createRigBone(rig, 'thigh', 'hip', { x: 100, y: 50 }, { x: 100, y: 100 });
  rig = createRigBone(rig, 'patch', 'thigh', { x: 100, y: 100 }, { x: 110, y: 100 });
  rig = createRigBone(rig, 'shin', 'thigh', { x: 100, y: 100 }, { x: 100, y: 140 });
  rig = createRigBone(rig, 'foot', 'shin', { x: 100, y: 140 }, { x: 115, y: 140 });
  return createRigIk(rig, 'shin', 'goal');
}

test('the tip reaches the target on the chosen side, and attached bones follow the solved limb', () => {
  for (const bend of [1, -1] as const) for (const goal of [{ x: 130, y: 110 }, { x: 60, y: 90 }, { x: 105, y: 15 }]) {
    const rig = move(setRigIk(leg(), 'shin', { targetId: 'goal', bend }), 'goal', goal);
    near(bone(rig, 'shin').end, goal);
    near(bone(rig, 'thigh').start, { x: 100, y: 50 });
    near(bone(rig, 'shin').start, bone(rig, 'thigh').end);
    near(bone(rig, 'foot').start, goal);
    // Listed between the two limb bones, so it must still see the solved thigh.
    near(bone(rig, 'patch').start, bone(rig, 'thigh').end);
    assert.ok(Math.abs(size(bone(rig, 'thigh')) - 50) < 1e-9 && Math.abs(size(bone(rig, 'shin')) - 40) < 1e-9);
    assert.equal(turn(rig), bend);
  }
});

test('targets out of reach straighten or fold the limb without stretching it', () => {
  const far = move(leg(), 'goal', { x: 400, y: 50 });
  near(bone(far, 'shin').end, { x: 190, y: 50 });
  const close = move(leg(), 'goal', { x: 104, y: 50 });
  near(bone(close, 'shin').end, { x: 110, y: 50 }, 1e-6);
  for (const goal of [{ x: 100, y: 50 }, { x: 100 + 1e-13, y: 50 }]) {
    const rig = move(leg(), 'goal', goal);
    for (const item of evaluateRig(rig, 'pose')) assert.ok(item.world.every(Number.isFinite));
    assert.ok(Math.abs(size(bone(rig, 'shin')) - 40) < 1e-9);
    assert.ok(Math.abs(Math.hypot(bone(rig, 'shin').end.x - 100, bone(rig, 'shin').end.y - 50) - 10) < 1e-6);
  }
  // Equal bones can fold exactly onto the shoulder.
  let equal = createRigBone(EMPTY_RIG, 'thigh', null, { x: 0, y: 0 }, { x: 10, y: 0 });
  equal = createRigIk(createRigBone(equal, 'shin', 'thigh', { x: 10, y: 0 }, { x: 20, y: 0 }), 'shin', 'goal');
  near(bone(move(equal, 'goal', { x: 0, y: 0 }), 'shin').end, { x: 0, y: 0 });
});

test('adding IK keeps the rest exactly and the current pose, taking the bend from the limb', () => {
  const straight = leg();
  assert.equal(straight.bones.find(item => item.id === 'shin')!.ik!.bend, 1);
  assert.deepEqual(evaluateRig(straight, 'pose'), evaluateRig(straight, 'setup'));
  for (const side of [1, -1] as const) {
    let rig = createRigBone(EMPTY_RIG, 'thigh', null, { x: 0, y: 0 }, { x: 30, y: 0 });
    rig = createRigBone(rig, 'shin', 'thigh', { x: 30, y: 0 }, { x: 55, y: 20 * side });
    rig = setRigLocal(rig, 'shin', transform(30, 0, 1.2 * side), 'pose');
    const before = evaluateRig(rig, 'pose').map(item => item.world), solved = createRigIk(rig, 'shin', 'goal');
    assert.equal(solved.bones.find(item => item.id === 'shin')!.ik!.bend, side);
    for (const [index, id] of ['thigh', 'shin'].entries()) {
      bone(solved, id).world.forEach((value, k) => assert.ok(Math.abs(value - before[index]![k]!) < 1e-7));
      assert.deepEqual(bone(solved, id, 'setup').world, bone(rig, id, 'setup').world);
    }
  }
});

test('a planted target holds the foot while the body moves, and mirroring or stretching a parent carries through', () => {
  const planted = move(leg(), 'goal', { x: 110, y: 125 });
  const lowered = editRigBone(planted, 'hip', 'pose', { kind: 'delta', delta: [1, 0, 0, 1, -15, 12] });
  near(bone(lowered, 'thigh').start, { x: 85, y: 62 });
  near(bone(lowered, 'shin').end, { x: 110, y: 125 });
  assert.equal(turn(lowered), 1);
  // The hip points down (+x is down the screen), so flipping its y axis mirrors the character left to right.
  const flip = (rig: RigState): RigState => setRigLocal(rig, 'hip', [0, 1, 1, 0, 100, 20] as Affine, 'pose');
  const mirrored = flip(move(leg(), 'goal', { x: 90, y: 125 }));
  near(bone(mirrored, 'shin').end, { x: 90, y: 125 });
  assert.equal(turn(mirrored), -1);
  near(bone(mirrored, 'thigh').end, { x: 200 - bone(planted, 'thigh').end.x, y: bone(planted, 'thigh').end.y });
  const stretched = move(editRigBone(leg(), 'thigh', 'pose', { kind: 'length', length: 70 }), 'goal', { x: 150, y: 110 });
  near(bone(stretched, 'shin').end, { x: 150, y: 110 });
  assert.ok(Math.abs(size(bone(stretched, 'thigh')) - 70) < 1e-9 && Math.abs(size(bone(stretched, 'shin')) - 40) < 1e-9);
});

test('impossible limbs reject without changing the rig, and one limb can steer another', () => {
  const rig = leg();
  for (const id of ['hip', 'goal']) assert.throws(() => createRigIk(rig, id, 'other'), /needs a parent bone/);
  for (const id of ['thigh', 'foot']) assert.throws(() => createRigIk(rig, id, 'other'), /already moved by another/);
  assert.throws(() => createRigIk(rig, 'patch', 'other'), /already moved by another/);
  for (const targetId of ['thigh', 'shin', 'foot', 'patch']) assert.throws(() => setRigIk(rig, 'shin', { targetId, bend: 1 }), /cannot follow the limb/);
  assert.throws(() => setRigIk(rig, 'shin', { targetId: 'none', bend: 1 }), /Unknown IK target/);
  assert.throws(() => setRigIk(rig, 'shin', { targetId: 'goal', bend: 0 as IkBend }), /bend/);
  assert.throws(() => reparentRigBone(rig, 'goal', 'foot'), /cannot follow the limb/);
  assert.throws(() => reparentRigBone(rig, 'shin', null), /needs a parent bone/);
  // The arm reaches for a point on the leg; the leg's own target listed last still resolves first.
  let both = createRigBone(rig, 'arm', null, { x: 100, y: 60 }, { x: 130, y: 60 });
  both = createRigBone(both, 'forearm', 'arm', { x: 130, y: 60 }, { x: 160, y: 70 });
  both = move(setRigIk(createRigIk(both, 'forearm', 'spare'), 'forearm', { targetId: 'patch', bend: 1 }), 'goal', { x: 130, y: 110 });
  near(bone(both, 'forearm').end, bone(both, 'thigh').end);
  assert.throws(() => setRigIk(both, 'shin', { targetId: 'forearm', bend: 1 }), /cannot follow the limb/);
});

test('IK blend runs from the bones’ own rotations to the target without stretching or folding the limb', () => {
  const direction = (rig: RigState, id: string): number => { const item = bone(rig, id); return Math.atan2(item.end.y - item.start.y, item.end.x - item.start.x); };
  const elbow = (rig: RigState): number => { const turn = direction(rig, 'shin') - direction(rig, 'thigh'); return Math.atan2(Math.sin(turn), Math.cos(turn)); };
  for (const bend of [1, -1] as const) {
    // Authored bent the other way, so the joint has to open through straight.
    let authored = setRigIk(leg(), 'shin', { targetId: 'goal', bend });
    authored = setRigLocal(authored, 'shin', transform(50, 0, -2.4 * bend), 'pose');
    authored = move(authored, 'goal', { x: 125, y: 80 });
    const at = (mix: number): RigState => setRigIk(authored, 'shin', { targetId: 'goal', bend, mix });
    near(bone(at(0), 'shin').end, bone(setRigIk(authored, 'shin', null), 'shin').end);
    near(bone(at(1), 'shin').end, { x: 125, y: 80 });
    near(bone(at(1 - 1e-9), 'shin').end, { x: 125, y: 80 }, 1e-5);
    near(bone(at(1e-9), 'shin').end, bone(at(0), 'shin').end, 1e-5);
    const from = elbow(at(0)), to = elbow(at(1));
    for (let i = 0; i <= 20; i++) {
      const rig = at(i / 20);
      near(bone(rig, 'thigh').start, { x: 100, y: 50 });
      near(bone(rig, 'shin').start, bone(rig, 'thigh').end);
      assert.ok(Math.abs(size(bone(rig, 'thigh')) - 50) < 1e-9 && Math.abs(size(bone(rig, 'shin')) - 40) < 1e-9);
      assert.ok(Math.abs(elbow(rig) - (from + (to - from) * i / 20)) < 1e-9);
    }
  }
  for (const mix of [-0.1, 1.1, NaN]) assert.throws(() => setRigIk(leg(), 'shin', { targetId: 'goal', bend: 1, mix }), /within 0–1/);
  // A frame's animated blend replaces the authored one.
  const moved = move(leg(), 'goal', { x: 130, y: 110 });
  assert.deepEqual(evaluateRig({ ...moved, ikMix: { shin: 0 } }, 'pose').find(item => item.id === 'shin')!.world, bone(setRigIk(moved, 'shin', null), 'shin').world);
});

function armDocument(): ArtworkDocument {
  const board = armProject().artboards[0]!;
  const doc = ArtworkDocument.fromProject({ ...board, document: { ...board.document, clips: [] } });
  doc.setAnimating(false); doc.setMode('setup');
  return doc;
}
const targetOf = (doc: ArtworkDocument): string => doc.rig.bones.find(item => item.ik)!.ik!.targetId;

test('IK commands share history, and deleting the target frees the limb', () => {
  const doc = armDocument(), before = doc.rig;
  assert.equal(doc.addIkTarget('bone-2'), true);
  const goal = targetOf(doc);
  assert.equal(doc.rig.bones.find(item => item.id === goal)!.name, 'forearm target');
  doc.undo(); assert.equal(doc.rig, before);
  doc.redo(); assert.equal(targetOf(doc), goal);
  doc.setMode('pose');
  assert.equal(doc.setIkBend('bone-2', -1), true);
  assert.equal(doc.setIkBend('bone-2', -1), false);
  assert.throws(() => doc.removeIk('bone-2'), /Setup/);
  doc.setMode('setup');
  // Lengthening the forearm leaves its target behind until it is moved back.
  doc.setBoneLength('bone-2', 100);
  assert.equal(doc.moveIkTargetToTip('bone-2'), true);
  near(bone(doc.rig, goal, 'setup').start, bone(doc.rig, 'bone-2', 'setup').end);
  assert.equal(doc.moveIkTargetToTip('bone-2'), false);
  near(bone(doc.rig, 'bone-2').start, bone(doc.rig, 'bone-2', 'setup').start);
  near(bone(doc.rig, 'bone-2').end, bone(doc.rig, 'bone-2', 'setup').end);
  doc.deleteBone(goal);
  assert.ok(doc.rig.bones.every(item => !item.ik));
  doc.undo(); assert.equal(targetOf(doc), goal);
});

test('blend keys need IK, survive rest edits and leave with it', () => {
  const doc = armDocument();
  doc.addIkTarget('bone-2');
  doc.setMode('pose'); assert.equal(doc.setIkMix('bone-2', 0.25), true); assert.equal(doc.setIkBend('bone-2', -1), true);
  assert.equal(doc.rig.bones.find(item => item.ik)!.ik!.mix, 0.25);
  doc.setAnimating(true); doc.createClip('Reach');
  const clip = doc.clips[0]!.id;
  assert.throws(() => doc.insertKey(clip, 'bone', 'bone-1', 'ikMix', 1, 1), /no IK/);
  assert.throws(() => doc.insertKey(clip, 'artwork', 'node-1', 'ikMix', 1, 1), /Artwork has no IK/);
  assert.throws(() => doc.insertKey(clip, 'bone', 'bone-2', 'ikMix', 1, 1.2), /IK blend must be within/);
  doc.insertKey(clip, 'bone', 'bone-2', 'ikMix', 1, 1, { kind: 'cubic', x1: 0.3, y1: -0.5, x2: 0.6, y2: 1.5 });
  const [track] = doc.clips[0]!.tracks;
  assert.deepEqual(track!.keys.map(key => [key.time, key.value]), [[0, 0.25], [1, 1]]);
  assert.deepEqual(track!.keys[1]!.easing, { kind: 'cubic', x1: 0.3, y1: 0, x2: 0.6, y2: 1 });
  // A recorded pose holds an animated blend too.
  const values = sampleAnimation(doc.scene, doc.rig, doc.clips[0]!, 0.5).bones;
  const keyed = keyPose(doc.rig, doc.clips[0]!, 1.5, values).tracks.find(item => item.property === 'ikMix')!;
  assert.equal(keyed.keys.at(-1)!.value, values['bone-2']!.ikMix);
  doc.setAnimating(false); doc.setMode('setup');
  doc.select(['node-1', 'node-2']); doc.transform([-2, 0, 0, 2, 300, 0], 'Flip and resize', true);
  const shared = doc.clips[0]!.tracks.find(item => item.property === 'ikMix')!;
  assert.deepEqual(shared.keys.map(key => key.value), [0.25, 1]);
  doc.duplicate();
  assert.equal(doc.clips[0]!.tracks.filter(item => item.property === 'ikMix').length, 2);
  doc.removeIk('bone-2');
  assert.equal(doc.clips[0]!.tracks.filter(item => item.property === 'ikMix').length, 1);
  doc.undo();
  assert.equal(doc.clips[0]!.tracks.filter(item => item.property === 'ikMix').length, 2);
});

test('targets take no automatic weight and travel with a moved, flipped or duplicated character', () => {
  const doc = armDocument();
  doc.addIkTarget('bone-2');
  const goal = targetOf(doc);
  doc.select(['node-1']); doc.unbindWeighted(); doc.bindWeighted();
  assert.deepEqual(doc.weightedBindings.get('node-1')!.automatic!.bones.map(item => item.boneId), ['bone-1', 'bone-2']);
  doc.select(['node-1', 'node-2']);
  assert.deepEqual(doc.followingSkeletons(), ['bone-1', goal]);
  doc.transform([1, 0, 0, 1, 10, 25], 'Move', true);
  near(bone(doc.rig, goal, 'setup').start, { x: 230, y: 135 });
  const bend = doc.rig.bones.find(item => item.ik)!.ik!.bend;
  doc.transform([-1, 0, 0, 1, 300, 0], 'Flip', true);
  assert.equal(doc.rig.bones.find(item => item.ik)!.ik!.bend, -bend);
  near(bone(doc.rig, 'bone-2').end, { x: 70, y: 135 });
  doc.duplicate();
  const limbs = doc.rig.bones.filter(item => item.ik);
  assert.equal(limbs.length, 2);
  assert.notEqual(limbs[0]!.ik!.targetId, limbs[1]!.ik!.targetId);
  near(bone(doc.rig, limbs[1]!.ik!.targetId).start, bone(doc.rig, limbs[1]!.id).end);
});

test('target keys drive the limb identically in the editor, a reopened project and the player', () => {
  const project = armProject(), board = project.artboards[0]!, rig = createRigIk(board.document.rig, 'bone-2', 'bone-3');
  const clips = [{ id: 'clip-1', name: 'Reach', duration: 2, tracks: [
    { target: 'bone' as const, id: 'bone-3', property: 'x' as const, keys: [{ time: 0, value: 220 }, { time: 2, value: 120 }] },
    { target: 'bone' as const, id: 'bone-3', property: 'y' as const, keys: [{ time: 0, value: 110 }, { time: 2, value: 170 }] },
  ] }, { id: 'clip-2', name: 'Release', duration: 2, tracks: [
    { target: 'bone' as const, id: 'bone-1', property: 'rotation' as const, keys: [{ time: 0, value: -0.6 }] },
    { target: 'bone' as const, id: 'bone-3', property: 'x' as const, keys: [{ time: 0, value: 150 }] },
    { target: 'bone' as const, id: 'bone-2', property: 'ikMix' as const, keys: [{ time: 0, value: 1 }, { time: 2, value: 0 }] },
  ] }];
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, rig, clips, ids: { ...board.document.ids, nextBone: 4 } } }] };
  const reopened = decodeProject(encodeProject(authored)), doc = reopened.artboards[0]!.document;
  assert.deepEqual(doc.rig, rig);
  const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(reopened)));
  const rigid = new Map(doc.bindings.map(item => [item.nodeId, item])), weighted = new Map(doc.weightedBindings.map(item => [item.nodeId, item]));
  for (const time of [0, 0.35, 1, 2]) {
    const editor = evaluateAnimationPreview(doc.scene, doc.rig, rigid, weighted, clips[0]!, time);
    const player = evaluateRuntimeClip(asset, board.id, 'clip-1', time);
    near(bone(editor.rig, 'bone-2').end, { x: 220 - 50 * time, y: 110 + 30 * time });
    assert.deepEqual(player.artwork, editor.artwork);
    assert.deepEqual([...player.weighted].map(([id, item]) => [id, item.parts.map(part => part.contours)]),
      [...editor.weighted].map(([id, item]) => [id, item.parts.map(part => part.contours)]));
    const released = evaluateAnimationPreview(doc.scene, doc.rig, rigid, weighted, clips[1]!, time);
    assert.deepEqual(evaluateRuntimeClip(asset, board.id, 'clip-2', time).artwork, released.artwork);
    if (time === 0) near(bone(released.rig, 'bone-2').end, { x: 150, y: 110 });
    if (time === 2) near(bone(released.rig, 'bone-2').end, { x: 60 + 160 * Math.cos(-0.6), y: 110 + 160 * Math.sin(-0.6) });
  }
  // Crossfades blend the IK blend too, before the limb is solved.
  const reach = sampleAnimation(doc.scene, doc.rig, clips[0]!, 2), release = sampleAnimation(doc.scene, doc.rig, clips[1]!, 2);
  assert.equal(blendClipValues(reach, release, 0.25).bones['bone-2']!.ikMix, 0.75);
});
