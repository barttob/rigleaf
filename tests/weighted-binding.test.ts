import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, multiply, transform, transformPoint } from '../src/math/affine.ts';
import type { Point } from '../src/math/affine.ts';
import { containsPoint, untangleRing } from '../src/geometry/contours.ts';
import { MAX_CONTOUR_SAMPLES, samplePathGeometry } from '../src/geometry/deformation.ts';
import { spreadLimbs } from '../src/rig/limb.ts';
import { createRigBone, deleteRigBone, EMPTY_RIG, evaluateRig, renameRigBone, resetRigPose, setRigLocal } from '../src/rig/authoring.ts';
import type { RigState } from '../src/rig/authoring.ts';
import { automaticWeightScale, automaticWeightSettings, automaticWeightedBinding, createFittedWeightedBinding, createWeightedBinding, evaluateWeighted, MAX_WEIGHTED_SPACING, MIN_WEIGHTED_SPACING,
  normalizeWeights, rebindWeightedRest, transformWeighted, transformWeightedEvaluation, withWeightedBones } from '../src/rig/weighted.ts';
import type { EvaluatedWeightedPart, WeightedBinding } from '../src/rig/weighted.ts';
import type { PaintStyle, PathNode } from '../src/scene/types.ts';

const PAINT: PaintStyle = {
  fill: '#f08020', stroke: null, fillRule: 'nonzero', fillOpacity: 0.7, strokeOpacity: 0.6,
  strokeWidth: 28, lineCap: 'round', lineJoin: 'round', miterLimit: 4, dashArray: [], dashOffset: 0,
};
function path(d = 'M0 0 H100 V40 H0 Z', paint: Partial<PaintStyle> = {}): PathNode {
  return { id: 'art', sourceId: null, name: 'Art', kind: 'path', sourceKind: 'path',
    transform: IDENTITY, opacity: 0.4, visible: true, locked: false, clipPath: null,
    paint: { ...PAINT, ...paint }, commands: parsePath(d) };
}
function oneBone(): RigState {
  return createRigBone(EMPTY_RIG, 'bone-z', null, { x: 12, y: 17 }, { x: 92, y: 37 });
}
function near(actual: Point, expected: Point): void {
  assert.ok(Math.hypot(actual.x - expected.x, actual.y - expected.y) < 1e-8,
    `${actual.x},${actual.y} != ${expected.x},${expected.y}`);
}
function points(binding: WeightedBinding): readonly Point[] {
  return binding.parts.flatMap(part => part.contours.flatMap(ring => ring.map(sample => sample.point)));
}
function triangleArea(part: EvaluatedWeightedPart): number {
  const vertices = part.contours.flat();
  let area = 0;
  for (let i = 0; i < part.triangles.length; i += 3) {
    const a = vertices[part.triangles[i]!]!, b = vertices[part.triangles[i + 1]!]!, c = vertices[part.triangles[i + 2]!]!;
    area += Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
  }
  return area;
}

test('normalization merges duplicates, prunes strongest four deterministically, and remains finite', () => {
  const weights = normalizeWeights([
    { bone: 4, weight: 4 }, { bone: 0, weight: 2 }, { bone: 1, weight: 4 },
    { bone: 2, weight: 4 }, { bone: 3, weight: 4 }, { bone: 0, weight: 2 },
    { bone: 5, weight: 1 }, { bone: 6, weight: Number.NaN }, { bone: 7, weight: Infinity },
    { bone: -1, weight: 20 }, { bone: 8, weight: 20 }, { bone: 1.5, weight: 20 }, { bone: 1, weight: -10 },
  ], 8, 7);
  assert.deepEqual(weights, [0, 1, 2, 3].map(bone => ({ bone, weight: 0.25 })));
  assert.deepEqual(normalizeWeights([
    { bone: 0, weight: Number.MAX_VALUE }, { bone: 0, weight: Number.MAX_VALUE },
    { bone: 1, weight: Number.MAX_VALUE },
  ], 2, 0), [{ bone: 0, weight: 2 / 3 }, { bone: 1, weight: 1 / 3 }]);
  assert.deepEqual(normalizeWeights([{ bone: 0, weight: 0 }], 3, 2), [{ bone: 2, weight: 1 }]);
  assert.deepEqual(normalizeWeights([], 3, Number.NaN), [{ bone: 0, weight: 1 }]);
  assert.deepEqual(normalizeWeights([], 0, 0), []);
});

test('single-bone skinning matches known bend under translated rotated nonuniform artwork transforms', () => {
  let rig = oneBone();
  const artworkWorld = multiply(transform(51, -12, 0.4, 1.7, 0.6), [1, 0.2, 0.3, 1, 0, 0]);
  const binding = createWeightedBinding(path(), artworkWorld, rig, 8);
  const original = points(binding);
  const setup = evaluateWeighted(binding, rig, 'setup');
  setup.parts.flatMap(part => part.contours.flat()).forEach((point, index) => near(point, original[index]!));
  const restWorld = evaluateRig(rig, 'setup')[0]!.world;
  rig = setRigLocal(rig, 'bone-z', transform(35, 29, Math.PI / 3, 1.2, 0.9), 'pose');
  const delta = multiply(evaluateRig(rig, 'pose')[0]!.world, inverse(restWorld));
  evaluateWeighted(binding, rig, 'pose').parts.flatMap(part => part.contours.flat())
    .forEach((point, index) => near(point, transformPoint(delta, original[index]!)));
  const reset = evaluateWeighted(binding, resetRigPose(rig), 'pose');
  reset.parts.flatMap(part => part.contours.flat()).forEach((point, index) => near(point, original[index]!));
  assert.ok(reset.parts[0]!.triangles.length > 0);
  assert.equal(binding.parts[0]!.opacity, PAINT.fillOpacity, 'node compositing opacity must not be baked into paint');
});

test('proximity uses segments and stable bone IDs, with at most four normalized influences', () => {
  let rig = EMPTY_RIG;
  for (const id of ['z', 'e', 'd', 'c', 'b', 'a']) rig = createRigBone(rig, id, null, { x: 0, y: 0 }, { x: 100, y: 0 });
  const binding = createWeightedBinding(path(), IDENTITY, rig, 12);
  assert.deepEqual(binding.boneIds, ['a', 'b', 'c', 'd', 'e', 'z']);
  for (const part of binding.parts) for (const ring of part.contours) for (const sample of ring) {
    assert.deepEqual(sample.influences, [0, 1, 2, 3].map(bone => ({ bone, weight: 0.25 })));
  }
  assert.deepEqual(createWeightedBinding(path(), IDENTITY, rig, 12), binding, 'binding is deterministic');
});

test('artwork beside one bone ignores a distant one, while limbs across the joint still blend', () => {
  let rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 60, y: 110 }, { x: 140, y: 110 });
  rig = createRigBone(rig, 'lower', 'upper', { x: 140, y: 110 }, { x: 220, y: 110 });
  const head = path('M40 60 A20 20 0 1 0 80 60 A20 20 0 1 0 40 60 Z', { stroke: '#222', strokeWidth: 8 });
  for (const preset of ['tight', 'balanced', 'smooth'] as const) {
    const bound = createWeightedBinding(head, IDENTITY, rig, 4);
    const binding = automaticWeightedBinding(bound, rig, automaticWeightSettings(rig, 4, preset, bound));
    const upper = binding.boneIds.indexOf('upper');
    for (const part of binding.parts) for (const sample of part.contours.flat()) assert.deepEqual(sample.influences, [{ bone: upper, weight: 1 }], preset);
    // Bending the elbow leaves the head exactly where it was.
    const bent = evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(80, 0, -1), 'pose'), 'pose');
    bent.parts.forEach((part, p) => part.contours.forEach((ring, c) => ring.forEach((point, v) => near(point, binding.parts[p]!.contours[c]![v]!.point))));
  }
  const limb = createWeightedBinding(path('M60 96 H220 V124 H60 Z'), IDENTITY, rig, 4);
  assert.ok(limb.parts[0]!.contours[0]!.some(sample => sample.influences.length === 2), 'the elbow still shares both bones');
});

test('artwork follows its own limb, never a neighbour that crosses or passes close by', () => {
  // Two hanging tentacles whose tips cross, and an unrelated bone lying right across the first one.
  let rig = createRigBone(EMPTY_RIG, 'a1', null, { x: 0, y: 0 }, { x: 0, y: 60 });
  rig = createRigBone(rig, 'a2', 'a1', { x: 0, y: 60 }, { x: 25, y: 120 });
  rig = createRigBone(rig, 'b1', null, { x: 30, y: 0 }, { x: 30, y: 60 });
  rig = createRigBone(rig, 'b2', 'b1', { x: 30, y: 60 }, { x: 5, y: 120 });
  rig = createRigBone(rig, 'across', null, { x: -40, y: 30 }, { x: 60, y: 30 });
  const line = (d: string) => createWeightedBinding(path(d, { fill: null, stroke: '#222', strokeWidth: 16 }), IDENTITY, rig, 4);
  const used = (binding: WeightedBinding) => [...new Set(binding.parts.flatMap(part => part.contours.flat().flatMap(sample => sample.influences.map(item => binding.boneIds[item.bone]!))))].sort();
  const first = line('M0 0 L0 60 L25 120'), second = line('M30 0 L30 60 L5 120');
  assert.deepEqual(used(first), ['a1', 'a2']);
  assert.deepEqual(used(second), ['b1', 'b2']);
  const bent = evaluateWeighted(second, setRigLocal(rig, 'a2', transform(60, 0, 1.2), 'pose'), 'pose');
  bent.parts.flatMap(part => part.contours.flat()).forEach((point, i) => near(point, points(second)[i]!)); // Bending a neighbour moves nothing.
  // One pair of trousers covers two separate legs, so it needs both.
  const trousers = createWeightedBinding(path('M-10 0 H40 V60 H22 V20 H8 V60 H-10 Z'), IDENTITY, deleteRigBone(rig, 'across'), 4);
  assert.deepEqual(used(trousers).filter(id => id.endsWith('1')), ['a1', 'b1']);
  // Artwork no bone runs through still follows what is nearest.
  assert.deepEqual(used(createWeightedBinding(path('M-30 40 H-20 V50 H-30 Z'), IDENTITY, deleteRigBone(rig, 'across'), 4)), ['a1']);
});

test('details smaller than the bones beside them stay in one piece on a joint', () => {
  const rig = elbow();
  for (const [x, y] of [[80, 0], [78, 8], [84, -6], [120, 0]]) {
    const dot = createWeightedBinding(path(`M${x! - 4} ${y} A4 4 0 1 0 ${x! + 4} ${y} A4 4 0 1 0 ${x! - 4} ${y} Z`), IDENTITY, rig, 1);
    assert.equal(dot.automatic!.bones.length, 1);
    const rest = points(dot), bent = evaluateWeighted(dot, setRigLocal(rig, 'lower', transform(80, 0, 1.2), 'pose'), 'pose').parts[0]!.contours[0]!;
    rest.forEach((point, i) => rest.forEach((other, j) => assert.ok(Math.abs(Math.hypot(point.x - other.x, point.y - other.y) - Math.hypot(bent[i]!.x - bent[j]!.x, bent[i]!.y - bent[j]!.y)) < 1e-9)));
  }
  assert.equal(createWeightedBinding(path('M20 -10 H140 V10 H20 Z'), IDENTITY, rig, 4).automatic!.bones.length, 2, 'a sleeve still bends');
});

/** A ring held by two chains that part at the bottom and meet, unconnected, at the top. */
function ringRig(): RigState {
  let rig = createRigBone(EMPTY_RIG, 'root', null, { x: 100, y: 210 }, { x: 100, y: 180 });
  for (const [side, sign] of [['left', -1], ['right', 1]] as const) {
    rig = createRigBone(rig, side, 'root', { x: 100, y: 180 }, { x: 100 + sign * 75, y: 120 });
    rig = createRigBone(rig, `${side}-top`, side, { x: 100 + sign * 75, y: 120 }, { x: 100 + sign * 25, y: 28 });
  }
  return rig;
}
const RING = 'M100 0 C160 0 206 50 206 125 C206 200 160 247 100 247 C40 247 -6 200 -6 125 C-6 50 40 0 100 0 Z M100 72 C70 72 55 95 55 125 C55 160 70 178 100 178 C130 178 145 160 145 125 C145 95 130 72 100 72 Z';

test('skin between two unconnected limbs stretches instead of tearing', () => {
  const rig = ringRig(), binding = createWeightedBinding(path(RING, { fillRule: 'evenodd', stroke: '#222', strokeWidth: 4 }), IDENTITY, rig, 6);
  for (const side of ['left', 'right']) for (const turn of [0.25, 0.45, -0.25, -0.45]) {
    const posed = setRigLocal(rig, side, multiply(rig.bones.find(bone => bone.id === side)!.restLocal, transform(0, 0, turn)), 'pose');
    assert.deepEqual(evaluateWeighted(binding, posed, 'pose').warnings, [], `${side} ${turn}`);
  }
  // Limbs of one chain are left exactly as automatic weighting made them.
  const arm = createWeightedBinding(path('M0 -10 H160 V10 H0 Z'), IDENTITY, elbow(), 4);
  assert.equal(spreadLimbs(arm.parts[0]!.contours[0]!, evaluateRig(elbow(), 'setup')), null);
});

test('several small tears are reported like one big one', () => {
  for (const count of [0, 1, 5]) {
    // A long edge with `count` small twists, each cutting off a 12-unit triangle.
    const twists = Array.from({ length: count }, (_, i) => [[10, 0], [18, 6], [10, 6], [18, 0]].map(([x, y]) => ({ x: x! + 30 * i, y: y! }))).flat();
    const { loopArea, loops } = untangleRing([{ x: 0, y: 0 }, ...twists, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }]);
    assert.equal(loops.length, count);
    assert.ok(Math.abs(loopArea - 12 * count) < 1e-9, `${count}: ${loopArea}`);
  }
});

test('changing the bones that bend artwork keeps hand corrections except for a removed bone', () => {
  const rig = createRigBone(elbow(), 'near', null, { x: 0, y: 30 }, { x: 160, y: 30 });
  const automatic = createWeightedBinding(path('M0 -10 H160 V10 H0 Z'), IDENTITY, rig, 8), index = (id: string) => automatic.boneIds.indexOf(id);
  assert.deepEqual(automatic.automatic!.bones.map(bone => bone.boneId), ['lower', 'upper']);
  const painted: WeightedBinding = { ...automatic, manual: ['0:0:0', '0:0:1'], parts: [{ ...automatic.parts[0]!, contours: [automatic.parts[0]!.contours[0]!.map((sample, i) => i > 1 ? sample
    : { ...sample, influences: i ? [{ bone: index('lower'), weight: 1 }] : [{ bone: index('upper'), weight: 0.6 }, { bone: index('lower'), weight: 0.4 }] })] }] };
  const added = withWeightedBones(painted, rig, new Set(['upper', 'lower', 'near']));
  assert.deepEqual(added.manual, painted.manual);
  assert.deepEqual(added.parts[0]!.contours[0]![0]!.influences, painted.parts[0]!.contours[0]![0]!.influences);
  const removed = withWeightedBones(painted, rig, new Set(['upper']));
  assert.deepEqual(removed.manual, ['0:0:0'], 'a point that belonged only to the removed bone becomes automatic again');
  for (const sample of removed.parts[0]!.contours[0]!) assert.deepEqual(sample.influences, [{ bone: index('upper'), weight: 1 }]);
});

test('an outline thinning to nothing at a point is not reported, a real fold is, once', () => {
  const rig = oneBone(), base = createWeightedBinding(path('M0 0 H60 V60 H0 Z', { stroke: '#222', strokeWidth: 4, lineJoin: 'miter' }), IDENTITY, rig, 4);
  // Move single points in the bone's frame by giving them a second bone that slides.
  const sliding = createRigBone(rig, 'slide', null, { x: 0, y: 0 }, { x: 10, y: 0 }), index = [...sliding.bones].map(bone => bone.id).sort().indexOf('slide');
  const bound = createWeightedBinding(path('M0 0 H60 V60 H0 Z', { stroke: '#222', strokeWidth: 4, lineJoin: 'miter' }), IDENTITY, sliding, 4);
  const pulled = (vertices: number, by: number) => {
    const binding: WeightedBinding = { ...bound, parts: bound.parts.map(part => ({ ...part, contours: part.contours.map((ring, c) => ring.map(sample => ({ ...sample,
      influences: [{ bone: part.layer === 'stroke' && c === 1 && Math.abs(sample.point.x - 2) < 1e-6 && Math.abs(sample.point.y - 30) < vertices ? index : 1 - index, weight: 1 }] }))) })) };
    return evaluateWeighted(binding, setRigLocal(sliding, 'slide', transform(-by, 0), 'pose'), 'pose').warnings;
  };
  assert.deepEqual(base.warnings, []);
  assert.deepEqual(pulled(3, 5), [], 'a speck of outline slipping past its edge');
  assert.match(pulled(25, 12).join(' '), /edges of this shape cross/);
  const limb = createWeightedBinding(path('M0 -14 H160 V14 H0 Z', { stroke: '#222', strokeWidth: 4 }), IDENTITY, elbow(), 4);
  const folded = evaluateWeighted(limb, setRigLocal(elbow(), 'lower', transform(80, 0, 3.05), 'pose'), 'pose').warnings;
  assert.equal(folded.length, 1, folded.join(' | '));
  assert.match(folded[0]!, /^This shape folds over itself/);
});

test('fitted spacing gets finer for thin lines and coarser for outlines beyond the sample budget', () => {
  const line = (width: number, length = 160) => path(`M0 0 H${length}`, { fill: null, stroke: '#222', strokeWidth: width, lineCap: 'butt' });
  assert.equal(createFittedWeightedBinding(line(28), IDENTITY, oneBone()).spacing, 4);
  for (const width of [8, 4]) {
    const binding = createFittedWeightedBinding(line(width), IDENTITY, oneBone());
    assert.ok(binding.spacing < width / 2 && binding.spacing >= MIN_WEIGHTED_SPACING);
    assert.deepEqual(binding.warnings, []);
  }
  assert.throws(() => createWeightedBinding(line(28, 4000), IDENTITY, oneBone(), 4), /increase contour spacing/);
  const long = createFittedWeightedBinding(line(28, 4000), IDENTITY, oneBone());
  assert.ok(long.spacing > 4 && long.parts[0]!.contours[0]!.length <= MAX_CONTOUR_SAMPLES);
});

test('collinear multi-segment round strokes bend sixty degrees without folding and reset without drift', () => {
  let rig = createRigBone(EMPTY_RIG, 'shoulder', null, { x: 60, y: 110 }, { x: 140, y: 110 });
  rig = createRigBone(rig, 'elbow', 'shoulder', { x: 140, y: 110 }, { x: 220, y: 110 });
  const artwork = path('M0 0 L80 0 L160 0', { stroke: '#4060e0' });
  const binding = createWeightedBinding(artwork, transform(60, 110), rig, 12);
  assert.equal(binding.parts.length, 1);
  assert.equal(binding.parts[0]!.fill, '#4060e0');
  assert.equal(binding.parts[0]!.layer, 'stroke');
  assert.equal(binding.parts[0]!.opacity, PAINT.strokeOpacity);
  const rest = evaluateWeighted(binding, rig, 'setup');
  rig = setRigLocal(rig, 'elbow', transform(80, 0, Math.PI / 3), 'pose');
  const bent = evaluateWeighted(binding, rig, 'pose');
  assert.equal(bent.parts[0]!.contours[0]!.length, rest.parts[0]!.contours[0]!.length);
  assert.ok(bent.parts[0]!.triangles.length > 0, 'valid posed contours must have an inspectable mesh');
  assert.ok(bent.parts[0]!.triangles.every(index => index >= 0 && index < bent.parts[0]!.contours[0]!.length));
  assert.deepEqual(bent.warnings, []);
  const reset = evaluateWeighted(binding, resetRigPose(rig), 'pose');
  reset.parts[0]!.contours[0]!.forEach((point, index) => near(point, rest.parts[0]!.contours[0]![index]!));
});

test('fill and stroke preserve independent overlapping paint layers in weighted evaluation', () => {
  const rig = oneBone();
  const artwork = path('M0 0 H100 V40 H0 Z', { stroke: '#4060e0', strokeWidth: 10, lineJoin: 'miter' });
  const binding = createWeightedBinding(artwork, IDENTITY, rig, 4);
  assert.deepEqual(binding.parts.map(part => part.layer), ['fill', 'stroke']);
  assert.equal(binding.parts[1]!.contours.length, 2, 'closed stroke retains its inner hole');
  for (const mode of ['setup', 'pose'] as const) {
    const evaluated = evaluateWeighted(binding, rig, mode);
    assert.ok(evaluated.parts.every(part => part.triangles.length > 0));
    assert.equal(evaluated.warnings.some(warning => /overlap|fold/.test(warning)), false, 'ordinary fill/stroke overlap is not a deformation fold');
  }
});

test('C Q and rotated A commands generate fixed closed samples and adjustable density', () => {
  const artwork = path('M0 0 C20 -20 40 -20 60 0 Q80 20 60 40 A30 20 15 0 1 0 40 Z');
  const coarse = createWeightedBinding(artwork, IDENTITY, oneBone(), 12);
  const fine = createWeightedBinding(artwork, IDENTITY, oneBone(), 2);
  assert.ok(points(fine).length > points(coarse).length);
  assert.ok(points(fine).length <= MAX_CONTOUR_SAMPLES);
  const evaluated = evaluateWeighted(fine, oneBone(), 'setup');
  assert.ok(evaluated.parts[0]!.triangles.length > 0);
  const ring = evaluated.parts[0]!.contours[0]!;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= 2 + 1e-8);
  }
});

test('evenodd holes, nested islands and disjoint outer rings resolve independent of subpath order', () => {
  const artwork = path('M20 20 H80 V80 H20 Z M0 0 H100 V100 H0 Z M35 35 H65 V65 H35 Z M120 0 H140 V20 H120 Z', { fillRule: 'evenodd' });
  const binding = createWeightedBinding(artwork, IDENTITY, oneBone(), 12);
  const evaluated = evaluateWeighted(binding, oneBone(), 'setup');
  assert.equal(evaluated.parts.length, 3);
  assert.deepEqual(evaluated.parts.map(part => part.contours.length), [2, 1, 1]);
  const totalArea = evaluated.parts.reduce((sum, part) => sum + triangleArea(part), 0);
  assert.ok(Math.abs(totalArea - (10000 - 3600 + 900 + 400)) < 1e-7);
  const outer = evaluated.parts[0]!, vertices = outer.contours.flat();
  for (let i = 0; i < outer.triangles.length; i += 3) {
    const a = vertices[outer.triangles[i]!]!, b = vertices[outer.triangles[i + 1]!]!, c = vertices[outer.triangles[i + 2]!]!;
    assert.equal(containsPoint(outer.contours[1]!, { x: (a.x + b.x + c.x) / 3, y: (a.y + b.y + c.y) / 3 }), false);
  }
});

test('nonzero fill honors winding rather than treating every nested ring as a hole', () => {
  const same = path('M0 0 H100 V100 H0 Z M20 20 H80 V80 H20 Z');
  const opposite = path('M0 0 H100 V100 H0 Z M20 20 V80 H80 V20 Z');
  const filled = evaluateWeighted(createWeightedBinding(same, IDENTITY, oneBone(), 12), oneBone(), 'setup');
  const holed = evaluateWeighted(createWeightedBinding(opposite, IDENTITY, oneBone(), 12), oneBone(), 'setup');
  assert.equal(filled.parts[0]!.contours.length, 1);
  assert.equal(holed.parts[0]!.contours.length, 2);
  assert.ok(Math.abs(triangleArea(filled.parts[0]!) - 10000) < 1e-7);
  assert.ok(Math.abs(triangleArea(holed.parts[0]!) - 6400) < 1e-7);
});

test('straight stroke caps preserve bounds; dashes and clipping still fail explicitly', () => {
  for (const lineCap of ['butt', 'square', 'round'] as const) {
    const geometry = samplePathGeometry(path('M10 20 L50 20 L90 20', { fill: null, stroke: '#123456', lineCap, strokeWidth: 10 }), 4);
    assert.equal(geometry.parts[0]!.layer, 'stroke');
    const ring = geometry.parts[0]!.contours[0]!;
    const low = Math.min(...ring.map(point => point.x)), high = Math.max(...ring.map(point => point.x));
    const extension = lineCap === 'butt' ? 0 : 5;
    assert.ok(Math.abs(low - (10 - extension)) < 0.3);
    assert.ok(Math.abs(high - (90 + extension)) < 0.3);
  }
  assert.throws(() => samplePathGeometry(path('M0 0 L50 0', { stroke: '#123456', dashArray: [2, 3] }), 4), /Dashed/);
  assert.throws(() => samplePathGeometry({ ...path(), clipPath: 'clip' }, 4), /Clipped/);
});

test('invalid rest rings and excessive geometry are rejected before triangulation', () => {
  assert.throws(() => createWeightedBinding(path('M0 0 L40 40 L0 40 L40 0 Z'), IDENTITY, oneBone(), 4), /folds|zero area/);
  assert.ok(createWeightedBinding(path('M0 0 H40 V40 H0'), IDENTITY, oneBone(), 4).parts[0]!.contours[0]!.length > 0, 'SVG fills implicitly close open subpaths');
  assert.throws(() => createWeightedBinding(path('M0 0 H100000 V100000 H0 Z'), IDENTITY, oneBone(), 1), /samples/);
  assert.throws(() => createWeightedBinding(path(), IDENTITY, oneBone(), MIN_WEIGHTED_SPACING / 2), /spacing/);
  assert.throws(() => createWeightedBinding(path(), IDENTITY, oneBone(), MAX_WEIGHTED_SPACING + 1), /spacing/);
  assert.throws(() => createWeightedBinding(path(), IDENTITY, EMPTY_RIG, 12), /at least one bone/);
  assert.match(createWeightedBinding(path(), IDENTITY, oneBone(), 128).warnings.join(' '), /Coarse/);
  // Thickness is measured in artboard space at any orientation, not as an axis-aligned local box.
  const diagonal = path('M0 0 L113 113', { fill: null, stroke: '#123456', strokeWidth: 28 });
  assert.match(createWeightedBinding(diagonal, IDENTITY, oneBone(), 32).warnings.join(' '), /Coarse/);
  const fineDiagonal = createWeightedBinding(diagonal, IDENTITY, oneBone(), 8);
  const coveredDiagonal = automaticWeightedBinding(fineDiagonal, oneBone(), {
    preset: 'balanced', bones: fineDiagonal.boneIds.map(boneId => ({ boneId, range: 200, softness: 0.5 })),
  });
  assert.deepEqual(coveredDiagonal.warnings, [], 'adequate spacing and envelope coverage need no warnings');
  const squashed = createWeightedBinding(path('M0 0 H100 V28 H0 Z'), [1, 0, 0, 0.25, 0, 0], oneBone(), 12);
  assert.match(squashed.warnings.join(' '), /Coarse/);
});

test('degenerate and folded poses warn but stay drawable', () => {
  const rig = oneBone(), binding = createWeightedBinding(path(), IDENTITY, rig, 8);
  const collapsed = setRigLocal(rig, 'bone-z', transform(12, 17, 0, 0.001, 1), 'pose');
  const pinched = evaluateWeighted(binding, collapsed, 'pose');
  assert.match(pinched.warnings.join(' '), /squeezed almost flat/);
  assert.ok(pinched.parts[0]!.triangles.length > 0);
  assert.equal(pinched.parts[0]!.contours[0]!.length, binding.parts[0]!.contours[0]!.length);
  const inverted = setRigLocal(rig, 'bone-z', transform(12, 17, 0, -1, 1), 'pose');
  const folded = evaluateWeighted(binding, inverted, 'pose');
  assert.match(folded.warnings.join(' '), /turned inside out/);
  assert.ok(folded.parts[0]!.triangles.length > 0);
  assert.ok(folded.parts[0]!.contours[0]!.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)));
});

test('rest rebind preserves Setup points and weights, updates inverses, and ignores pose or name-only changes', () => {
  const rig = oneBone(), binding = createWeightedBinding(path(), transform(8, 3, 0.2), rig, 8);
  const bindings = new Map([[binding.nodeId, binding]]);
  const edited = setRigLocal(rig, 'bone-z', transform(70, 30, -0.5), 'setup');
  const rebound = rebindWeightedRest(rig, edited, bindings).get(binding.nodeId)!;
  assert.deepEqual(points(rebound), points(binding));
  assert.deepEqual(rebound.parts[0]!.contours[0]!.map(sample => sample.influences), binding.parts[0]!.contours[0]!.map(sample => sample.influences));
  assert.notDeepEqual(rebound.inverseBinds, binding.inverseBinds);
  evaluateWeighted(rebound, edited, 'setup').parts.flatMap(part => part.contours.flat())
    .forEach((point, index) => near(point, points(binding)[index]!));
  const reset = evaluateWeighted(rebound, resetRigPose(edited), 'pose');
  reset.parts.flatMap(part => part.contours.flat()).forEach((point, index) => near(point, points(binding)[index]!));
  assert.equal(rebindWeightedRest(rig, setRigLocal(rig, 'bone-z', transform(1, 2, 1), 'pose'), bindings), bindings);
  assert.equal(rebindWeightedRest(rig, renameRigBone(rig, 'bone-z', 'Renamed'), bindings), bindings);
});

test('bone deletion renormalizes surviving stable IDs and falls back when all old influences disappear', () => {
  let rig = oneBone();
  const original = createWeightedBinding(path(), IDENTITY, rig, 8);
  const bindings = new Map([[original.nodeId, original]]);
  const extended = createRigBone(rig, 'bone-a', null, { x: 0, y: 100 }, { x: 100, y: 100 });
  const extendedBindings = rebindWeightedRest(rig, extended, bindings);
  assert.deepEqual(extendedBindings.get(original.nodeId)!.boneIds, ['bone-a', 'bone-z']);
  assert.equal(extendedBindings.get(original.nodeId)!.parts[0]!.contours[0]![0]!.influences[0]!.bone, 1);
  rig = deleteRigBone(extended, 'bone-z');
  const fallback = rebindWeightedRest(extended, rig, extendedBindings).get(original.nodeId)!;
  for (const part of fallback.parts) for (const ring of part.contours) for (const sample of ring) {
    assert.deepEqual(sample.influences, [{ bone: 0, weight: 1 }]);
  }
  assert.deepEqual(points(fallback), points(original));
  assert.equal(rebindWeightedRest(rig, deleteRigBone(rig, 'bone-a'), new Map([[fallback.nodeId, fallback]])).size, 0);
  const mixed = createWeightedBinding(path(), IDENTITY, extended, 8);
  const surviving = rebindWeightedRest(extended, rig, new Map([[mixed.nodeId, mixed]])).get(mixed.nodeId)!;
  assert.deepEqual(surviving.parts[0]!.contours[0]![0]!.influences, [{ bone: 0, weight: 1 }]);
});

test('artwork transforms move Setup samples by exactly the artboard delta without rewriting binds or influences', () => {
  const rig = oneBone(), binding = createWeightedBinding(path(), transform(30, 40, 0.3), rig, 8);
  const delta = transform(-17, 23, -0.6, 1.2, 0.8), moved = transformWeighted(binding, delta);
  points(moved).forEach((point, index) => near(point, transformPoint(delta, points(binding)[index]!)));
  assert.equal(moved.inverseBinds, binding.inverseBinds);
  assert.equal(moved.parts[0]!.contours[0]![0]!.influences, binding.parts[0]!.contours[0]![0]!.influences);
  assert.equal(transformWeighted(binding, IDENTITY), binding);
  assert.deepEqual(evaluateWeighted(moved, rig, 'setup').parts.flatMap(part => part.contours.flat()), points(moved));
});

test('formerly disjoint filled islands warn on overlap and stay drawable', () => {
  let rig = createRigBone(EMPTY_RIG, 'a', null, { x: 0, y: 0 }, { x: 20, y: 0 });
  rig = createRigBone(rig, 'b', null, { x: 80, y: 0 }, { x: 100, y: 0 });
  const binding = createWeightedBinding(path('M0 0 H20 V20 H0 Z M80 0 H100 V20 H80 Z'), IDENTITY, rig, 4);
  const bent = setRigLocal(rig, 'b', transform(5, 0), 'pose');
  const evaluated = evaluateWeighted(binding, bent, 'pose');
  assert.match(evaluated.warnings.join(' '), /overlap/);
  assert.equal(evaluated.parts.length, 2);
  assert.ok(evaluated.parts.every(part => part.triangles.length > 0 && part.contours[0]!.length > 0));
});

test('limbs bend to a clean inner corner without a notch, hole or warning', () => {
  for (const half of [4, 8, 14, 20, 30]) for (const angle of [20, 40, 60, 90, 110, 130]) for (const sign of [1, -1]) {
    let rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 0, y: 0 }, { x: 80, y: 0 });
    rig = createRigBone(rig, 'lower', 'upper', { x: 80, y: 0 }, { x: 160, y: 0 });
    const binding = createWeightedBinding(path(`M0 ${-half} H160 V${half} H0 Z`), IDENTITY, rig, 4);
    const radians = sign * angle * Math.PI / 180, posed = evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(80, 0, radians), 'pose'), 'pose');
    const label = `${half * 2} thick at ${sign * angle}°`;
    if (half * Math.tan(Math.abs(radians) / 2) < 70) assert.deepEqual(posed.warnings, binding.warnings, label);
    assert.ok(posed.parts[0]!.triangles.length > 0, label);
    // Every inner-edge sample lies on one of the limbs' straight edges, up to their meeting point.
    const co = Math.cos(radians), si = Math.sin(radians);
    if (half * Math.tan(Math.abs(radians) / 2) < 70) binding.parts[0]!.contours[0]!.forEach((sample, index) => {
      if (sample.point.y !== sign * half || sample.point.x < 5 || sample.point.x > 155) return;
      const p = posed.parts[0]!.contours[0]![index]!, x = p.x - 80;
      const upper = sign * p.y, lower = sign * (-si * x + co * p.y);
      assert.ok(Math.min(Math.abs(upper - half), Math.abs(lower - half)) < 1e-6 && upper > half - 1e-6 && lower > half - 1e-6, `${label}: inner sample ${index}`);
    });
  }
});

/** Straight two-bone arm, with a point's distance to a ring's outline. */
function elbow(): RigState {
  const rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 0, y: 0 }, { x: 80, y: 0 });
  return createRigBone(rig, 'lower', 'upper', { x: 80, y: 0 }, { x: 160, y: 0 });
}
function outlineDistance(p: Point, ring: readonly Point[]): number {
  return Math.min(...ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length]!, dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
    const t = length2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2)) : 0;
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
  }));
}

test('outlines of tapered and curvy limbs keep their thickness at the inner corner', () => {
  const rig = elbow();
  const shapes = { tapered: 'M0 -34 L160 -12 V12 L0 34 Z', widening: 'M0 -12 L160 -30 V30 L0 12 Z', calf: 'M0 -20 C40 -34 60 -14 80 -16 C110 -36 130 -20 160 -14 V14 H0 Z' };
  for (const [name, d] of Object.entries(shapes)) for (const angle of [30, 60, 90, 110]) for (const sign of [1, -1]) {
    const binding = createWeightedBinding(path(d, { stroke: '#222', strokeWidth: 4, lineJoin: 'miter' }), IDENTITY, rig, 4), index = binding.parts.findIndex(part => part.layer === 'stroke');
    const posed = evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(80, 0, sign * angle * Math.PI / 180), 'pose'), 'pose');
    assert.deepEqual(posed.warnings, binding.warnings);
    const [outer, inner] = posed.parts[index]!.contours as [readonly Point[], readonly Point[]];
    const rest = binding.parts[index]!.contours[1]!;
    const thinnest = Math.min(...inner.filter((_, i) => Math.sign(rest[i]!.point.y) === sign && rest[i]!.point.x > 6 && rest[i]!.point.x < 154).map(p => outlineDistance(p, outer)));
    assert.ok(thinnest > 3, `${name} at ${sign * angle}°: outline thins to ${thinnest.toFixed(2)} of 4`);
  }
});

test('painting the inside of a bend takes effect from the first percent, as it does outside', () => {
  const rig = elbow(), binding = createWeightedBinding(path('M0 -20 H160 V20 H0 Z'), IDENTITY, rig, 4), bent = setRigLocal(rig, 'lower', transform(80, 0, 1), 'pose');
  const upper = binding.boneIds.indexOf('upper'), lower = binding.boneIds.indexOf('lower'), ring = binding.parts[0]!.contours[0]!;
  for (const y of [20, -20]) {
    const vertex = ring.findIndex(sample => sample.point.y === y && sample.point.x === 72), share = ring[vertex]!.influences.find(item => item.bone === upper)!.weight;
    const at = (weight: number, manual = true) => evaluateWeighted({ ...binding, ...(manual ? { manual: [`0:0:${vertex}`] } : {}),
      parts: [{ ...binding.parts[0]!, contours: [ring.map((sample, i) => i === vertex ? { ...sample, influences: [{ bone: upper, weight }, { bone: lower, weight: 1 - weight }].filter(item => item.weight) } : sample)] }] }, bent, 'pose').parts[0]!.contours[0]![vertex]!;
    near(at(share), at(share, false)); // Touching a vertex without changing it moves nothing.
    let previous = at(share);
    for (let weight = share - 0.05; weight > 0; weight -= 0.05) {
      const next = at(weight), step = Math.hypot(next.x - previous.x, next.y - previous.y);
      assert.ok(step > 0.4 && step < 4, `y ${y} at ${weight.toFixed(2)}: step ${step.toFixed(2)}`);
      previous = next;
    }
  }
});

test('a joint pulled off its parent closes without a notch or a jump', () => {
  const rig = elbow(), binding = createWeightedBinding(path('M0 -14 H160 V14 H0 Z'), IDENTITY, rig, 4), ring = binding.parts[0]!.contours[0]!;
  const at = (x: number) => evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(x, 0, 1.4), 'pose'), 'pose');
  for (const x of [80, 84, 88]) {
    const posed = at(x), co = Math.cos(1.4), si = Math.sin(1.4);
    assert.deepEqual(posed.warnings, []);
    ring.forEach((sample, index) => {
      if (sample.point.y !== 14 || sample.point.x < 5 || sample.point.x > 155) return;
      const p = posed.parts[0]!.contours[0]![index]!, across = -si * (p.x - x) + co * p.y;
      assert.ok(Math.min(Math.abs(p.y - 14), Math.abs(across - 14)) < 1e-6 && p.y > 14 - 1e-6 && across > 14 - 1e-6, `joint at ${x}: inner sample ${index}`);
    });
  }
  for (let x = 72; x < 120; x += 0.5) {
    const after = at(x + 0.5).parts[0]!.contours[0]!;
    at(x).parts[0]!.contours[0]!.forEach((p, i) => assert.ok(Math.hypot(p.x - after[i]!.x, p.y - after[i]!.y) < 3, `jump at ${x}`));
  }
});

test('a limb drawn already bent creases only on the inside', () => {
  // Rest elbow of 60°, bent further and straightened: the outside and an unchanged pose stay plainly blended.
  const elbow = Math.PI / 3, end = { x: 80 + 80 * Math.cos(elbow), y: 80 * Math.sin(elbow) };
  let rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 0, y: 0 }, { x: 80, y: 0 });
  rig = createRigBone(rig, 'lower', 'upper', { x: 80, y: 0 }, end);
  const node = path(`M0 0 L80 0 L${end.x} ${end.y}`, { fill: null, stroke: '#000', strokeWidth: 20, lineCap: 'butt', lineJoin: 'round' });
  const binding = createWeightedBinding(node, IDENTITY, rig, 4), rest = binding.parts[0]!.contours[0]!;
  const local = evaluateRig(rig, 'setup').find(bone => bone.id === 'lower')!.world;
  for (const turn of [0, 0.6, -0.6]) {
    const posedRig = setRigLocal(rig, 'lower', multiply(local, transform(0, 0, turn)), 'pose'), posed = evaluateWeighted(binding, posedRig, 'pose');
    const bones = new Map(evaluateRig(posedRig, 'pose').map(bone => [bone.id, bone.world]));
    assert.deepEqual(posed.warnings, binding.warnings);
    rest.forEach((sample, index) => {
      const { x, y } = sample.point, outside = turn > 0 ? y < 0 || Math.sin(elbow) * (x - 80) - Math.cos(elbow) * y > 0 : true;
      if (turn < 0 || !outside) return;
      let expected = { x: 0, y: 0 };
      for (const { bone, weight } of sample.influences) {
        const p = transformPoint(multiply(bones.get(binding.boneIds[bone]!)!, binding.inverseBinds[bone]!), sample.point);
        expected = { x: expected.x + weight * p.x, y: expected.y + weight * p.y };
      }
      near(posed.parts[0]!.contours[0]![index]!, expected);
    });
  }
});

test('meshes cover everything the outline fills, however far a limb folds', () => {
  let rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 0, y: 0 }, { x: 80, y: 0 });
  rig = createRigBone(rig, 'lower', 'upper', { x: 80, y: 0 }, { x: 160, y: 0 });
  for (const half of [8, 14, 30]) for (const angle of [90, 120, 150, 165, 175]) {
    const binding = createWeightedBinding(path(`M0 ${-half} H160 V${half} H0 Z`), IDENTITY, rig, 4);
    const part = evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(80, 0, angle * Math.PI / 180), 'pose'), 'pose').parts[0]!;
    const ring = part.contours[0]!, side = (a: Point, b: Point, p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    let filled = 0, missed = 0;
    for (let x = -80.5; x < 170; x += 2) for (let y = -100.5; y < 170; y += 2) {
      const p = { x, y };
      if (!containsPoint(ring, p)) continue;
      filled++;
      let covered = false;
      for (let i = 0; i < part.triangles.length && !covered; i += 3) {
        const [a, b, c] = part.triangles.slice(i, i + 3).map(index => ring[index]!) as [Point, Point, Point];
        const sides = [side(a, b, p), side(b, c, p), side(c, a, p)];
        covered = sides.every(value => value >= -1e-6) || sides.every(value => value <= 1e-6);
      }
      if (!covered) missed++;
    }
    assert.ok(filled > 200 && missed <= filled * 0.01, `${half * 2} thick at ${angle}°: ${missed} of ${filled} points unpainted`);
  }
});

test('inner corners follow the bend smoothly and respect weights painted against their side', () => {
  let rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 0, y: 0 }, { x: 80, y: 0 });
  rig = createRigBone(rig, 'lower', 'upper', { x: 80, y: 0 }, { x: 160, y: 0 });
  const binding = createWeightedBinding(path('M0 -14 H160 V14 H0 Z'), IDENTITY, rig, 4);
  const at = (angle: number) => evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(80, 0, angle), 'pose'), 'pose').parts[0]!.contours[0]!;
  for (let angle = -2.4; angle < 2.4; angle += 0.02) {
    const before = at(angle), after = at(angle + 0.02);
    before.forEach((point, index) => assert.ok(Math.hypot(point.x - after[index]!.x, point.y - after[index]!.y) < 6, `jump at ${angle}`));
  }
  const painted = { ...binding, parts: binding.parts.map(part => ({ ...part, contours: part.contours.map(ring => ring.map(sample => ({ ...sample, influences: [{ bone: binding.boneIds.indexOf('lower'), weight: 1 }] }))) })) };
  const turned = evaluateWeighted(painted, setRigLocal(rig, 'lower', transform(80, 0, 1), 'pose'), 'pose').parts[0]!.contours[0]!;
  binding.parts[0]!.contours[0]!.forEach((sample, index) => {
    if (sample.point.x < 80) near(turned[index]!, transformPoint(transform(80, 0, 1), { x: sample.point.x - 80, y: sample.point.y }));
  });
});

test('artwork is evaluated again only when a bone it follows moves', () => {
  let rig = elbow();
  rig = createRigBone(rig, 'far', null, { x: 0, y: 900 }, { x: 80, y: 900 });
  const make = () => createWeightedBinding(path('M0 -14 H160 V14 H0 Z'), IDENTITY, rig, 4), binding = make();
  const pose = (id: string, x: number, y: number, angle: number, from = rig) => setRigLocal(from, id, transform(x, y, angle), 'pose');
  const bent = pose('lower', 80, 0, 1), first = evaluateWeighted(binding, bent, 'pose');
  assert.equal(evaluateWeighted(binding, pose('far', 0, 900, 0.5, bent), 'pose'), first, 'An unrelated bone changes nothing');
  assert.equal(transformWeightedEvaluation(first, [1, 0, 0, 1, 5, 0]), transformWeightedEvaluation(first, [1, 0, 0, 1, 5, 0]));
  // Every other change gives what a binding that was never evaluated gives, including on the way back.
  for (const posed of [pose('lower', 80, 0, 1.2), pose('upper', 3, 4, 0.2, bent), bent, rig]) {
    assert.deepEqual(evaluateWeighted(binding, posed, 'pose'), evaluateWeighted(make(), posed, 'pose'));
  }
  assert.notEqual(evaluateWeighted(binding, bent, 'setup'), evaluateWeighted(binding, bent, 'pose'));
  // A detail on one bone keeps its rest triangles, and still reports being flattened or mirrored.
  const dot = createWeightedBinding(path('M20 -3 H26 V3 H20 Z'), IDENTITY, rig, 4), still = evaluateWeighted(dot, rig, 'setup').parts[0]!.triangles;
  assert.deepEqual(evaluateWeighted(dot, pose('upper', 0, 0, 2), 'pose').parts[0]!.triangles, still);
  assert.match(evaluateWeighted(dot, setRigLocal(rig, 'upper', [1, 0, 0, -1, 0, 0], 'pose'), 'pose').warnings.join(), /inside out/);
  assert.match(evaluateWeighted(dot, setRigLocal(rig, 'upper', [1, 0, 0, 0.01, 0, 0], 'pose'), 'pose').warnings.join(), /flat/);
});

test('no limb ever snaps to another shape while it turns, whatever its outline or drawn bend', () => {
  const shapes = { tapered: [0, 'M0 -34 L160 -12 V12 L0 34 Z'], calf: [0, 'M0 -20 C40 -34 60 -14 80 -16 C110 -36 130 -20 160 -14 V14 H0 Z'],
    wavy: [0, 'M0 -14 Q20 -26 40 -14 T80 -14 T120 -14 T160 -14 V14 Q140 26 120 14 T80 14 T40 14 T0 14 Z'],
    bent: [50, 'M0 -14 H86 L145 50 L117 72 L74 14 H0 Z'] } as const;
  for (const [name, [drawn, d]] of Object.entries(shapes)) {
    const radians = drawn * Math.PI / 180;
    let rig = createRigBone(EMPTY_RIG, 'upper', null, { x: 0, y: 0 }, { x: 80, y: 0 });
    rig = createRigBone(rig, 'lower', 'upper', { x: 80, y: 0 }, { x: 80 + 80 * Math.cos(radians), y: 80 * Math.sin(radians) });
    const binding = createWeightedBinding(path(d), IDENTITY, rig, 4);
    const at = (angle: number) => evaluateWeighted(binding, setRigLocal(rig, 'lower', transform(80, 0, angle * Math.PI / 180), 'pose'), 'pose').parts[0]!.contours[0]!;
    // Half a degree of bend may move the 80-unit limb and its corner only a little, up to a deep fold.
    let before = at(-130);
    for (let angle = -130; angle < 130; angle += 0.5) {
      const after = at(angle + 0.5), moved = Math.max(...before.map((p, i) => Math.hypot(p.x - after[i]!.x, p.y - after[i]!.y)));
      assert.ok(moved < 2.5, `${name} moves ${moved.toFixed(2)} units within half a degree at ${angle}°`);
      before = after;
    }
  }
});

test('inside hard envelopes balanced weights follow r²/(d²+r²) using segment distance, not joints', () => {
  // The long bone's joints are ~200 units away, but its segment passes 20–60 units below the square.
  let rig = createRigBone(EMPTY_RIG, 'long', null, { x: -200, y: 60 }, { x: 240, y: 60 });
  rig = createRigBone(rig, 'short', 'long', { x: 20, y: -20 }, { x: 30, y: -20 });
  const spacing = 8;
  const source = createWeightedBinding(path('M0 0 H40 V40 H0 Z'), IDENTITY, rig, spacing);
  const binding = automaticWeightedBinding(source, rig, {
    preset: 'balanced', bones: source.boneIds.map(boneId => ({ boneId, range: 1e9, softness: 0 })),
  });
  const radius = automaticWeightScale(binding, rig);
  const bones = new Map(evaluateRig(rig, 'setup').map(bone => [bone.id, bone]));
  const segmentDistance = (point: Point, start: Point, end: Point): number => {
    const dx = end.x - start.x, dy = end.y - start.y;
    const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy);
  };
  let checked = 0;
  for (const sample of binding.parts.flatMap(part => part.contours.flat())) {
    const raw = binding.boneIds.map(id => {
      const bone = bones.get(id)!, distance = segmentDistance(sample.point, bone.start, bone.end);
      return radius * radius / (distance * distance + radius * radius);
    });
    const total = raw.reduce((sum, value) => sum + value, 0);
    for (const [index, value] of raw.entries()) {
      const actual = sample.influences.find(influence => influence.bone === index)?.weight ?? 0;
      assert.ok(Math.abs(actual - value / total) < 1e-12, `${binding.boneIds[index]} at ${sample.point.x},${sample.point.y}: ${actual} != ${value / total}`);
    }
    checked++;
  }
  assert.ok(checked > 8);
  const corner = binding.parts[0]!.contours[0]!.find(sample => sample.point.x === 0 && sample.point.y === 40)!;
  const long = binding.boneIds.indexOf('long');
  // Joint distances would give the long bone under 10%; segment distance makes it dominant.
  assert.ok(corner.influences.find(influence => influence.bone === long)!.weight > 0.75);
});

test('automatic presets reweight fixed samples deterministically with normalized top-four influences', () => {
  let rig = EMPTY_RIG;
  for (const [index, id] of ['z', 'e', 'd', 'c', 'b', 'a'].entries()) {
    rig = createRigBone(rig, id, null, { x: 0, y: index * 6 }, { x: 100, y: index * 6 });
  }
  const source = createWeightedBinding(path(), IDENTITY, rig, 8);
  const candidates = ['tight', 'balanced', 'smooth'].map(preset => {
    const settings = automaticWeightSettings(rig, source.spacing, preset as 'tight' | 'balanced' | 'smooth');
    const candidate = automaticWeightedBinding(source, rig, settings);
    assert.deepEqual(candidate, automaticWeightedBinding(source, rig, settings));
    assert.equal(candidate.spacing, source.spacing);
    for (const [p, part] of candidate.parts.entries()) for (const [c, ring] of part.contours.entries()) {
      assert.equal(ring.length, source.parts[p]!.contours[c]!.length);
      for (const [v, sample] of ring.entries()) {
        assert.equal(sample.point, source.parts[p]!.contours[c]![v]!.point);
        assert.ok(sample.influences.length > 0 && sample.influences.length <= 4);
        assert.ok(Math.abs(sample.influences.reduce((sum, item) => sum + item.weight, 0) - 1) < 1e-12);
      }
    }
    return candidate;
  });
  assert.notDeepEqual(candidates[0]!.parts, candidates[1]!.parts);
  assert.notDeepEqual(candidates[1]!.parts, candidates[2]!.parts);
  assert.equal(source.automatic!.preset, 'balanced', 'preview does not mutate its source');
});

test('range and smoothstep softness gate influences; uncovered samples warn and choose the nearest lexical bone', () => {
  let rig = createRigBone(EMPTY_RIG, 'a', null, { x: -100, y: 0 }, { x: 100, y: 0 });
  rig = setRigLocal(createRigBone(rig, 'b', 'a', { x: 100, y: 0 }, { x: 300, y: 0 }), 'b', transform(0, 20), 'setup');
  const source = createWeightedBinding(path('M0 5 H10 V10 H0 Z'), IDENTITY, rig, 5);
  const settings = { preset: 'balanced' as const, bones: [
    { boneId: 'a', range: 20, softness: 1 }, { boneId: 'b', range: 20, softness: 0 },
  ] };
  const candidate = automaticWeightedBinding(source, rig, settings);
  const sample = candidate.parts[0]!.contours[0]![0]!, radius = automaticWeightScale(candidate, rig);
  const t = 5 / 20, gate = 1 - t * t * (3 - 2 * t);
  const a = gate * radius ** 2 / (5 ** 2 + radius ** 2), b = radius ** 2 / (15 ** 2 + radius ** 2);
  assert.ok(Math.abs(sample.influences.find(item => item.bone === 0)!.weight - a / (a + b)) < 1e-12);
  const uncovered = automaticWeightedBinding(source, rig, { ...settings, bones: settings.bones.map(bone => ({ ...bone, range: 1 })) });
  assert.match(uncovered.warnings.join(' '), /uncovered contour samples use the nearest bone/);
  for (const vertex of uncovered.parts[0]!.contours[0]!) assert.deepEqual(vertex.influences, [{ bone: 0, weight: 1 }]);
  const covered = automaticWeightedBinding(uncovered, rig, settings);
  assert.ok(!covered.warnings.some(warning => warning.startsWith('Automatic weighting: ')), 'new candidate clears obsolete coverage warning');
  for (const range of [0, -1, NaN, Infinity, 1e9 + 1]) assert.throws(() =>
    automaticWeightedBinding(source, rig, { ...settings, bones: [{ boneId: 'a', range, softness: 0.5 }] }), /range/);
  for (const softness of [-1, 1.01, NaN, Infinity]) assert.throws(() =>
    automaticWeightedBinding(source, rig, { ...settings, bones: [{ boneId: 'a', range: 10, softness }] }), /softness/);
  assert.throws(() => automaticWeightedBinding(source, rig, { ...settings, bones: [settings.bones[0]!, settings.bones[0]!] }), /unique/);
  assert.throws(() => automaticWeightedBinding(source, rig, { ...settings, bones: [{ boneId: 'missing', range: 10, softness: 0 }] }), /unique/);
  assert.deepEqual(candidate.automatic, settings);
  assert.notEqual(candidate.automatic!.bones[0], settings.bones[0], 'settings are copied before retention');
});

test('rest rebind removes stale envelope IDs and artwork transforms retain artboard-unit settings', () => {
  const firstRig = oneBone(), original = createWeightedBinding(path(), IDENTITY, firstRig, 8);
  const rig = createRigBone(firstRig, 'other', null, { x: 0, y: 0 }, { x: 100, y: 0 });
  const configured = automaticWeightedBinding(original, rig, automaticWeightSettings(rig, 8, 'smooth'));
  const remainingRig = deleteRigBone(rig, 'bone-z');
  const rebound = rebindWeightedRest(rig, remainingRig, new Map([['art', configured]])).get('art')!;
  assert.deepEqual(rebound.automatic!.bones.map(envelope => envelope.boneId), ['other']);
  const moved = transformWeighted(rebound, transform(10, 20, 0.2, 2, 3));
  assert.equal(moved.automatic, rebound.automatic, 'ranges stay artboard units, not artwork-local units');
});
