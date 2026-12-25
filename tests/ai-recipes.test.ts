import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { applyAnimation } from '../src/ai/animation-recipe.ts';
import type { AnimationResult } from '../src/ai/animation-recipe.ts';
import { sampleTrack } from '../src/animation/clips.ts';
import type { Keyframe } from '../src/animation/clips.ts';
import { describeArtboard } from '../src/ai/layers.ts';
import { buildRig } from '../src/ai/rig-recipe.ts';
import { inverse, multiply, transformPoint } from '../src/math/affine.ts';
import type { Affine, Point } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { evaluateRig } from '../src/rig/authoring.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';
import type { SvgScene } from '../src/scene/types.ts';

// The drawing is shown at twice its size and shifted, as a viewBox would do; the marker sits in a mirrored, sheared group.
const ROOT: Affine = [2, 0, 0, 2, 30, -10];
const base = armProject().artboards[0]!.document.scene, [marker, arm, hand] = base.root.children;
const scene: SvgScene = { ...base, root: { ...base.root, transform: ROOT, children: [
  { ...base.root, id: 'node-4', sourceId: 'mirror', name: 'mirror', transform: [-1, 0, 0.4, 1, 200, 5], children: [marker!] }, arm!, hand!] } };
const source = { filename: 'arm.svg', originalSource: '<svg/>' };
const recipe = {
  name: 'Arm',
  // Listed child first, and the forearm starts away from its parent's tip.
  bones: [{ name: 'forearm', parent: 'upper', start: [142, 111], end: [220, 110] }, { name: 'upper', start: [60, 110], end: [100, 150] },
    { name: 'other', parent: 'upper', start: [140, 100], end: [140, 40] }],
  attach: [{ bone: 'forearm', layers: ['hand'] }], bend: [{ bones: ['upper', 'forearm'], layers: ['arm'] }], still: ['mirror'],
};
const { project, warnings } = buildRig(scene, source, recipe);
const near = (a: Point, b: Point): void => assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 1e-4, `${JSON.stringify(a)} should be ${JSON.stringify(b)}`);
/** Where a drawing point carried by a layer ends up, in drawing coordinates. */
function carried(animated: typeof project, clipId: string, node: string, point: Point): Point {
  const asset = compileRuntimeAsset(animated), world = (id: string | null) => evaluateRuntimeClip(asset, 'artboard-1', id, 0).artwork.get(node)!.world;
  return transformPoint(multiply(inverse(ROOT), multiply(world(clipId), multiply(inverse(world(null)), ROOT))), point);
}

test('a rig recipe places bones in drawing coordinates and binds only the listed bones', () => {
  assert.deepEqual(warnings, []);
  const { rig, bindings, weightedBindings } = project.artboards[0]!.document, bones = evaluateRig(rig, 'setup');
  const forearm = bones.find(bone => bone.name === 'forearm')!, upper = bones.find(bone => bone.name === 'upper')!;
  assert.equal(forearm.parentId, upper.id);
  near(forearm.start, transformPoint(ROOT, { x: 142, y: 111 }));
  near(forearm.end, transformPoint(ROOT, { x: 220, y: 110 }));
  assert.deepEqual(bindings.map(binding => [binding.nodeId, binding.boneId]), [['node-2', forearm.id]]);
  const binding = weightedBindings[0]!;
  const used = new Set(binding.parts.flatMap(part => part.contours.flat().flatMap(sample => sample.influences.map(item => binding.boneIds[item.bone]))));
  assert.deepEqual([...used].sort(), [forearm.id, upper.id].sort());
  assert.deepEqual(decodeProject(encodeProject(project)), project);
});

test('rig mistakes are reported together, and forgotten layers are named', () => {
  assert.throws(() => buildRig(scene, source, { ...recipe, attach: [{ bone: 'nope', layers: ['hand'] }, { bone: 'upper', layers: ['missing'] }] }),
    (error: Error) => /Unknown bone "nope"/.test(error.message) && /Unknown layer "missing"/.test(error.message));
  assert.throws(() => buildRig(scene, source, { ...recipe, bones: [{ name: 'a', parent: 'b', start: [0, 0], end: [1, 0] }, { name: 'b', parent: 'a', start: [1, 0], end: [2, 0] }] }), /cycle/);
  const { still: _still, ...rest } = recipe;
  assert.match(buildRig(scene, source, rest).warnings.join(), /follow no bone.*: mirror\./);
});

test('move, rotate and pivot mean the same on screen for turned bones and mirrored, sheared layers', () => {
  const clip = (name: string, content: object) => ({ name, duration: 1, loop: false, ...content });
  const { project: animated, clipIds } = applyAnimation(project, { clips: [
    clip('move bone', { bones: { forearm: { move: [[0, [7, -3]]] } } }),
    clip('move layer', { layers: { marker: { move: [[0, [7, -3]]] } } }),
    clip('turn layer', { layers: { marker: { pivot: [180, 35], rotate: [[0, 90]] } } }),
    clip('scale layer', { layers: { marker: { pivot: [180, 35], scale: [[0, [1.5, 0.5]]] } } }),
    clip('turn bone', { bones: { forearm: { rotate: [[0, 90]] } } }),
    clip('rest', { bones: { forearm: { rotate: [[0, 0]], move: [[0, [0, 0]]], scale: [[0, 1]] } }, layers: { marker: { rotate: [[0, 0]] } } }),
  ] });
  const [moveBone, moveLayer, turnLayer, scaleLayer, turnBone, rest] = clipIds as [string, string, string, string, string, string];
  near(carried(animated, moveBone, 'node-2', { x: 200, y: 100 }), { x: 207, y: 97 });
  near(carried(animated, moveLayer, 'node-3', { x: 180, y: 35 }), { x: 187, y: 32 });
  near(carried(animated, scaleLayer, 'node-3', { x: 180, y: 35 }), { x: 180, y: 35 });
  near(carried(animated, turnLayer, 'node-3', { x: 180, y: 35 }), { x: 180, y: 35 });
  near(carried(animated, turnBone, 'node-2', { x: 152, y: 111 }), { x: 142, y: 121 });
  near(carried(animated, rest, 'node-2', { x: 200, y: 100 }), { x: 200, y: 100 });
  // Inside the mirrored group a positive angle must still look clockwise: right of the pivot goes below it.
  const { project: flipped, clipIds: [id] } = applyAnimation(project, { clips: [clip('turn group', { layers: { marker: { pivot: [180, 35], rotate: [[0, 10]] } } })] });
  assert.ok(carried(flipped, id!, 'node-3', { x: 190, y: 35 }).y > 35);
});

test('IK recipes bend to the asked side, plant the tip and report keys and targets that cannot work', () => {
  const ik = (entry: object, bones: object[] = recipe.bones) => buildRig(scene, source, { ...recipe, bones, ik: [{ bone: 'forearm', target: 'grip', ...entry }] });
  const bent = ik({}), clip = (bones: object) => applyAnimation(bent.project, { clips: [{ name: 'A', duration: 1, loop: false, bones }] });
  assert.deepEqual(bent.warnings, []);
  assert.match(describeArtboard(bent.project.artboards[0]!), /forearm \| upper .*IK: this bone and upper reach for grip, bending counterclockwise, blend 1/);
  const tip = (result: AnimationResult, name: string) => {
    const pose = evaluateRuntimeClip(compileRuntimeAsset(result.project), 'artboard-1', result.clipIds[0]!, 0).rig;
    return evaluateRig(pose, 'pose').find(bone => bone.name === name)!;
  };
  // The body moves while the hand stays; then the target alone carries the hand.
  const planted = clip({ upper: { move: [[0, [5, 5]]] } });
  assert.deepEqual(planted.warnings, []);
  near(tip(planted, 'forearm').end, transformPoint(ROOT, { x: 220, y: 110 }));
  near(tip(clip({ grip: { move: [[0, [-20, 10]]] } }), 'forearm').end, transformPoint(ROOT, { x: 200, y: 120 }));
  assert.match(clip({ forearm: { rotate: [[0, 20]] } }).warnings.join(), /rotating "forearm" has no effect.*"grip"/);
  const blended = clip({ forearm: { rotate: [[0, 90]], ikBlend: [[0, 0]] } });
  assert.deepEqual(blended.warnings.filter(warning => /no effect|reach/.test(warning)), []);
  near(tip(blended, 'forearm').end, transformPoint(ROOT, { x: 143, y: 189 }));
  assert.match(clip({ grip: { move: [[0, [300, 0]]] } }).warnings.join(), /"forearm" cannot reach "grip"/);
  assert.throws(() => clip({ upper: { ikBlend: [[0, 1]] } }), /lower bone of an IK limb/);

  assert.match(ik({ bend: 'clockwise' }).warnings.join(), /drawn bending the other way/);
  const straight = [{ name: 'upper', start: [60, 110], end: [140, 110] }, { name: 'forearm', parent: 'upper', start: [140, 110], end: [220, 110] }];
  assert.match(ik({}, [...straight, { name: 'other', start: [0, 0], end: [1, 0] }]).warnings.join(), /drawn straight/);
  assert.throws(() => ik({ bone: 'upper' }), /needs a parent bone/);
  assert.throws(() => ik({ parent: 'forearm' }), /cannot follow the limb/);
  assert.throws(() => ik({ target: 'upper' }), /already named "upper"/);
  const held = ik({ parent: 'crate', blend: 0.5 }, [...recipe.bones, { name: 'crate', start: [250, 110], end: [280, 110] }]).project.artboards[0]!.document.rig.bones, grip = held.find(bone => bone.name === 'grip')!;
  assert.equal(grip.parentId, held.find(bone => bone.name === 'crate')!.id);
  assert.equal(held.find(bone => bone.name === 'forearm')!.ik!.mix, 0.5);
});

test('keys without an easing keep the motion going, also across the loop, and never pass a key', () => {
  const keysOf = (loop: boolean, rotate: unknown[]) => applyAnimation(project, { clips: [{ name: 'A', duration: 4, loop, bones: { upper: { rotate } } }] }).project.artboards[0]!.document.clips[0]!.tracks[0]!.keys;
  const speed = (keys: readonly Keyframe[], time: number) => Math.abs(sampleTrack(keys, time + 1e-3) - sampleTrack(keys, time - 1e-3)) / 2e-3 * 180 / Math.PI;
  const sway = [[0, 0], [1, 10], [2, 0], [3, -10], [4, 0]], keys = keysOf(true, sway);
  // Average speed is 10° a second; passing the centre must be faster than that and turning around must be still.
  assert.ok(speed(keys, 2) > 9.9, String(speed(keys, 2)));
  assert.ok(speed(keys, 1) < 0.1);
  assert.ok(Math.abs(speed(keys, 0.002) - speed(keys, 3.998)) < 0.1 && speed(keys, 0.002) > 9.5);
  assert.ok(speed(keysOf(false, sway), 0.002) < 0.5);
  assert.ok(speed(keysOf(true, sway.map(key => [...key, 'smooth'])), 2) < 0.1);
  const uneven = keysOf(false, [[0, 0], [0.1, 9], [3, 10], [4, 10]]);
  for (let time = 0, before = -1; time <= 4; time += 0.01) { const value = sampleTrack(uneven, time); assert.ok(value >= before - 1e-6 && value <= sampleTrack(uneven, 4) + 1e-6); before = value; }
  // A full turn repeats without slowing down.
  assert.ok(speed(keysOf(true, [[0, 0], [4, 360]]), 0.002) > 89);
});

test('animating again replaces the named clip, keeps the others and warns about loops that jump', () => {
  const first = applyAnimation(project, { clips: [{ name: 'A', duration: 1, bones: { upper: { rotate: [[0, 0], [1, 360]] } } }, { name: 'B', duration: 1, loop: false, events: [{ time: 0.5, name: 'hit' }] }] });
  assert.deepEqual(first.warnings.filter(warning => /loop jumps/.test(warning)), []);
  const second = applyAnimation(first.project, { clips: [{ name: 'A', duration: 2, bones: { upper: { rotate: [[0, 0], [2, 5]] } } }] });
  assert.match(second.warnings.join(), /loop jumps/);
  const before = first.project.artboards[0]!.document.clips, after = second.project.artboards[0]!.document.clips;
  assert.deepEqual(after.map(clip => [clip.id, clip.name, clip.duration]), [[before[0]!.id, 'A', 2], [before[1]!.id, 'B', 1]]);
  assert.deepEqual(after[1], before[1]);
  assert.throws(() => applyAnimation(project, { clips: [{ name: 'A', duration: 1, bones: { upper: { rotate: [[0, 0], [3, 1]] }, tail: {} }, layers: { marker: { spin: [] } } }] }),
    (error: Error) => /outside the clip's 1 s/.test(error.message) && /Unknown bone "tail"/.test(error.message) && /unknown field "spin"/.test(error.message));
});
