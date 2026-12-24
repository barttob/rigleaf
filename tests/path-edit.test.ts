import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { deleteAnchors, editablePaths, insertAnchor, isSmooth, movePoints, nearestOnPaths, pathCommands, setSmooth, type PointRef } from '../src/geometry/path-edit.ts';
import { parsePath, pathData } from '../src/import/path.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { PathNode } from '../src/scene/types.ts';

const at = (anchor: number, part: PointRef['part'] = 'anchor', path = 0): PointRef => ({ path, anchor, part });
const paths = (data: string) => editablePaths(parsePath(data));
function onOutline(data: string, points: readonly (readonly [number, number])[], tolerance: number): void {
  const outline = paths(data);
  for (const [x, y] of points) assert.ok(nearestOnPaths(outline, { x, y })!.distance <= tolerance, `${data} misses ${x},${y}`);
}

test('outlines keep their shape when converted to points and back', () => {
  // The closing curve and an explicit return to the start each end on the first point rather than a duplicate.
  assert.equal(paths('M0 0 H10 V10 H0 Z')[0]!.anchors.length, 4);
  assert.equal(paths('M0 0 L10 0 L10 10 L0 0 Z')[0]!.anchors.length, 3);
  assert.equal(pathData(pathCommands(paths('M0 0 L10 0 L10 10 L0 0 Z'))), pathData(parsePath('M0 0 L10 0 L10 10 Z')));
  const closing = 'M0 0 L10 0 C10 5 5 10 0 0 Z';
  assert.equal(pathData(pathCommands(paths(closing))), pathData(parsePath(closing)));
  // Drawing after Z starts a new outline at the closed one's first point.
  assert.equal(pathData(pathCommands(paths('M1 2 L10 2 L10 9 Z L-5 -5'))), pathData(parsePath('M1 2 L10 2 L10 9 Z M1 2 L-5 -5')));
  onOutline('M0 0 Q10 20 20 0', [0, 0.2, 0.5, 0.9].map(t => [40 * t * (1 - t) / 2 + 20 * t * t, 40 * t * (1 - t)]), 1e-4);
  const angles = Array.from({ length: 40 }, (_, i) => i * Math.PI / 20), turn = Math.PI / 6;
  onOutline('M-50 0 A50 50 0 0 1 50 0 A50 50 0 0 1 -50 0 Z', angles.map(a => [50 * Math.cos(a), 50 * Math.sin(a)]), 0.02);
  const cx = 60 * Math.cos(turn), cy = 60 * Math.sin(turn);
  onOutline(`M${-cx} ${-cy} A60 20 30 1 0 ${cx} ${cy} A60 20 30 1 0 ${-cx} ${-cy} Z`, angles.map(a => {
    const x = 60 * Math.cos(a), y = 20 * Math.sin(a);
    return [x * Math.cos(turn) - y * Math.sin(turn), x * Math.sin(turn) + y * Math.cos(turn)];
  }), 0.02);
  assert.equal(pathData(pathCommands(paths('M0 0 A0 5 0 0 1 9 9'))), 'M 0 0 L 9 9');
});

test('adding a point leaves the outline alone, including on the closing segment', () => {
  const curve = paths('M0 0 C0 30 40 30 40 0 L20 -20 Z');
  for (const segment of [0, 1, 2]) {
    const added = insertAnchor(curve, { path: 0, segment, t: 0.3, distance: 0 });
    assert.equal(added[0]!.anchors.length, 4);
    for (let t = 0; t <= 1; t += 0.1) {
      const u = 1 - t, y = 90 * u * t;
      assert.ok(nearestOnPaths(added, { x: 120 * u * t * t + 40 * t * t * t, y })!.distance < 1e-4);
    }
  }
  assert.ok(isSmooth(insertAnchor(curve, { path: 0, segment: 0, t: 0.3, distance: 0 })[0]!.anchors[1]!));
});

test('points move with their handles, and a smooth handle turns its partner', () => {
  const smooth = setSmooth(paths('M0 0 L30 0 L60 30'), [at(1)], true), item = smooth[0]!.anchors[1]!;
  assert.ok(isSmooth(item));
  const moved = movePoints(smooth, [at(1)], 5, -2)[0]!.anchors[1]!;
  assert.deepEqual([moved.x, moved.in!.x - item.in!.x, moved.out!.y - item.out!.y].map(value => Math.round(value * 1e9) / 1e9), [35, 5, -2]);
  assert.ok(isSmooth(movePoints(smooth, [at(1, 'out')], 0, 20)[0]!.anchors[1]!));
  const split = movePoints(smooth, [at(1, 'out')], 0, 20, true)[0]!.anchors[1]!;
  assert.deepEqual(split.in, item.in);
  assert.ok(!isSmooth(split));
  assert.deepEqual(setSmooth(smooth, [at(1)], false)[0]!.anchors[1], { x: 30, y: 0 });
  // The end of an open line only has one side.
  const end = setSmooth(paths('M0 0 L30 0'), [at(0)], true)[0]!.anchors[0]!;
  assert.ok(!end.in && end.out);
});

test('deleting points joins neighbors, drops empty outlines and never empties a shape', () => {
  const two = paths('M0 0 H10 V10 H0 Z M2 2 H4 V4 Z');
  assert.equal(pathData(pathCommands(deleteAnchors(two, [at(1), at(0, 'anchor', 1), at(1, 'anchor', 1)]))), 'M 0 0 L 10 10 L 0 10 Z');
  assert.throws(() => deleteAnchors(paths('M0 0 L10 0'), [at(0)]), /at least two points/);
});

function open(): ArtworkDocument {
  const doc = ArtworkDocument.fromProject(armProject().artboards[0]!);
  doc.setMode('setup');
  return doc;
}
const commands = (doc: ArtworkDocument, id: string) => (doc.nodes.get(id) as PathNode).commands;
const reshape = (doc: ArtworkDocument, id: string, refs: readonly PointRef[], dx: number, dy: number) =>
  pathCommands(movePoints(editablePaths(commands(doc, id)), refs, dx, dy));

test('reshaping weighted artwork resamples it, keeps painted weights and undoes in one step', () => {
  const doc = open(), before = doc.weightedBindings.get('node-1')!;
  const ring = before.parts[0]!.contours[0]!;
  const near = (points: typeof ring, x: number, y: number) => points.reduce((best, sample, index) =>
    Math.hypot(sample.point.x - x, sample.point.y - y) < Math.hypot(points[best]!.point.x - x, points[best]!.point.y - y) ? index : best, 0);
  // One painted sample stays put, the other sits on the edge that moves far away.
  const still = near(ring, 60, 96), moving = near(ring, 220, 110);
  doc.setVertexWeight('node-1', 'bone-1', [still, moving].map(vertex => ({ part: 0, contour: 0, vertex })), 0.4);
  const painted = doc.weightedBindings.get('node-1')!;
  assert.equal(painted.manual!.length, 2);

  doc.setPath('node-1', reshape(doc, 'node-1', [at(1), at(2)], 40, 0));
  const after = doc.weightedBindings.get('node-1')!, next = after.parts[0]!.contours[0]!;
  const extent = Math.max(...next.map(sample => sample.point.x));
  assert.equal(extent, 260);
  const weight = (index: number) => next[index]!.influences.find(item => after.boneIds[item.bone] === 'bone-1')?.weight ?? 0;
  assert.ok(Math.abs(weight(near(next, 60, 96)) - 0.4) < 1e-9);
  const carried = after.manual!.map(key => next[Number(key.split(':')[2])]!.point);
  assert.ok(carried.some(point => point.x > 235), 'the painted weight follows the edge that moved');
  assert.ok(next.every(sample => Math.abs(sample.influences.reduce((sum, item) => sum + item.weight, 0) - 1) < 1e-9));
  assert.equal(doc.weightedBindings.get('node-1')!.spacing, before.spacing);

  doc.undo();
  assert.equal(doc.weightedBindings.get('node-1'), painted);
  doc.redo();
  assert.equal(doc.weightedBindings.get('node-1'), after);
});

test('an outline that crosses itself is refused on weighted artwork without losing the last good shape', () => {
  const doc = open(), original = commands(doc, 'node-1');
  doc.beginPathGesture('node-1', 'Move point');
  doc.previewPath(reshape(doc, 'node-1', [at(1)], 20, 0));
  const good = commands(doc, 'node-1'), weights = doc.weightedBindings;
  const crossing = pathCommands(movePoints(editablePaths(original), [at(1)], -100, 80));
  assert.throws(() => doc.previewPath(crossing));
  assert.equal(commands(doc, 'node-1'), good);
  assert.equal(doc.weightedBindings, weights);
  doc.commitGesture();
  assert.equal(commands(doc, 'node-1'), good);
  doc.undo();
  assert.throws(() => doc.setPath('node-1', crossing));
  assert.equal(commands(doc, 'node-1'), original);
  assert.equal(doc.redoLabel, 'Move point', 'a refused edit keeps redo');
});

test('points are Setup-only, respect locks, save, and leave attachments and keys alone', () => {
  const doc = open(), { bindings, clips } = doc;
  assert.equal(doc.setPath('node-2', commands(doc, 'node-2')), false);
  assert.equal(doc.undoLabel, null);
  doc.setPath('node-2', reshape(doc, 'node-2', [at(0)], 0, -10));
  assert.equal(doc.bindings, bindings);
  assert.equal(doc.clips, clips);
  const file = armProject(), saved = { ...file, artboards: [{ ...file.artboards[0]!, document: doc.projectState() }] };
  const [hand] = decodeProject(encodeProject(saved)).artboards[0]!.document.scene.root.children.filter(node => node.id === 'node-2') as PathNode[];
  assert.equal(pathData(hand!.commands), pathData(commands(doc, 'node-2')));
  doc.setLocked('node-2', true);
  assert.throws(() => doc.beginPathGesture('node-2', 'Move point'));
  doc.setMode('pose');
  assert.throws(() => doc.beginPathGesture('node-3', 'Move point'), /Setup/);
});
