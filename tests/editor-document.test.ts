import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { IDENTITY, multiply, transformPoint } from '../src/math/affine.ts';
import type { Affine } from '../src/math/affine.ts';
import type { GroupNode, PaintStyle, PathNode, SceneNode, SvgScene } from '../src/scene/types.ts';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

const PAINT = freeze<PaintStyle>({
  fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
  strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
});
const MOVE: Affine = [1, 0, 0, 1, 6, 9];

function leaf(id: string, overrides: Partial<PathNode> = {}): PathNode {
  return {
    id, sourceId: id, name: id, kind: 'path', sourceKind: 'path', transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null,
    commands: [{ type: 'M', x: 0, y: 0 }, { type: 'L', x: 10, y: 5 }], ...overrides,
  };
}

function group(id: string, children: readonly SceneNode[], overrides: Partial<GroupNode> = {}): GroupNode {
  return {
    id, sourceId: id, name: id, kind: 'group', children, transform: IDENTITY,
    opacity: 1, visible: true, locked: false, paint: PAINT, clipPath: null, ...overrides,
  };
}

function scene(children: readonly SceneNode[], rootOverrides: Partial<GroupNode> = {}): SvgScene {
  return freeze<SvgScene>({
    width: 400, height: 300, viewBox: { minX: 0, minY: 0, width: 200, height: 100 },
    preserveAspectRatio: 'none', root: group('root', children, rootOverrides),
    title: 'Source artwork', description: 'Unmodified import metadata',
    clipPaths: [{
      id: 'clip', sourceId: 'original-clip', units: 'userSpaceOnUse', display: true,
      transform: IDENTITY, shapes: [{
        transform: IDENTITY, commands: [{ type: 'M', x: 0, y: 0 }], clipRule: 'nonzero', visible: true,
      }],
    }],
  });
}

function nearMatrix(actual: Affine, expected: Affine): void {
  for (let index = 0; index < 6; index++) {
    assert.ok(Math.abs(actual[index]! - expected[index]!) < 1e-10, `component ${index}: ${actual[index]} != ${expected[index]}`);
  }
}

function childIds(document: ArtworkDocument, id = 'root'): string[] {
  const node = document.nodes.get(id)!;
  assert.equal(node.kind, 'group');
  return (node as GroupNode).children.map(child => child.id);
}

function nestedScene(): SvgScene {
  return scene([
    group('g', [leaf('a', { transform: [1, 0, 0, 1, 7, 11] }), leaf('b')], {
      transform: [0, 1, -1, 0, 10, 5],
    }),
    leaf('outside'),
  ], { transform: [2, 0, 0, 3, 100, -20] });
}

test('selection validates atomically, deduplicates, and treats the root as exclusive context', () => {
  const document = new ArtworkDocument(nestedScene());
  document.select(['a', 'a', 'g']);
  assert.deepEqual(document.selection, ['a', 'g']);
  assert.equal(document.parentId('root'), null);
  assert.equal(document.parentId('g'), 'root');
  assert.equal(document.parentId('a'), 'g');
  assert.equal(document.parentId('absent'), undefined);
  assert.throws(() => document.select(['outside', 'absent']), /Unknown artwork/);
  assert.deepEqual(document.selection, ['a', 'g']);
  document.select(['root', 'a', 'root']);
  assert.deepEqual(document.selection, ['a']);
  document.select(['root']);
  assert.equal(document.canEditSelection(), false);
  for (const command of [
    () => document.transform(MOVE), () => document.rename('root', 'Renamed'),
    () => document.duplicate(), () => document.remove(), () => document.group(),
    () => document.ungroup(), () => document.reorder('front'),
    () => document.setVisible('root', false), () => document.setLocked('root', true),
  ]) assert.throws(command, /root.*context/);
  assert.equal(document.canUndo, false);
  document.select([]);
  assert.equal(document.canEditSelection(), false);
  assert.throws(() => document.isHidden('absent'), /Unknown artwork/);
  assert.throws(() => document.isLocked('absent'), /Unknown artwork/);
});

test('artboard translation conjugates through nested rotation and nonuniform root mapping', () => {
  const original = nestedScene();
  const document = new ArtworkDocument(original);
  const originalGroup = document.nodes.get('g') as GroupNode;
  const originalLeaf = document.nodes.get('a')!;
  document.select(['a']);
  assert.equal(document.transform(MOVE), true);
  nearMatrix(document.nodes.get('a')!.transform, [1, 0, 0, 1, 10, 8]);
  const world = multiply(multiply(document.scene.root.transform, document.nodes.get('g')!.transform), document.nodes.get('a')!.transform);
  assert.deepEqual(transformPoint(world, { x: 0, y: 0 }), { x: 104, y: 25 });
  assert.equal(document.undoLabel, 'Transform artwork');
  assert.notEqual(document.scene.root, original.root);
  assert.notEqual(document.nodes.get('g'), originalGroup);
  assert.equal(document.nodes.get('b'), originalGroup.children[1]);
  assert.equal(document.nodes.get('outside'), original.root.children[1]);
  assert.equal(document.nodes.get('a')!.paint, originalLeaf.paint);
  assert.equal(document.scene.clipPaths, original.clipPaths);
  assert.equal(document.scene.title, original.title);
  assert.equal(document.undo(), true);
  assert.equal(document.scene, original);
  assert.equal(document.nodes.get('a'), originalLeaf);
});

test('a known artboard quarter-turn produces the numerical nested local affine', () => {
  const document = new ArtworkDocument(nestedScene());
  document.select(['a']);
  document.transform([0, 1, -1, 0, 0, 0], 'Rotate artwork');
  nearMatrix(document.nodes.get('a')!.transform, [0, 1.5, -2 / 3, 0, 103 / 3, 68]);
  const world = multiply(multiply(document.scene.root.transform, document.nodes.get('g')!.transform), document.nodes.get('a')!.transform);
  const origin = transformPoint(world, { x: 0, y: 0 });
  assert.ok(Math.abs(origin.x + 16) < 1e-10);
  assert.ok(Math.abs(origin.y - 98) < 1e-10);
  assert.equal(document.undoLabel, 'Rotate artwork');
});

test('nonuniform artboard scaling has known local scale and translation beneath a rotated parent', () => {
  const document = new ArtworkDocument(nestedScene());
  document.select(['a']);
  document.transform([2, 0, 0, 0.5, -10, 20], 'Scale artwork');
  nearMatrix(document.nodes.get('a')!.transform, [0.5, 0, 0, 2, 11, -33]);
  const world = multiply(multiply(document.scene.root.transform, document.nodes.get('g')!.transform), document.nodes.get('a')!.transform);
  const origin = transformPoint(world, { x: 0, y: 0 });
  assert.ok(Math.abs(origin.x - 186) < 1e-10);
  assert.ok(Math.abs(origin.y - 28) < 1e-10);
});

test('parent plus child selection transforms only the parent, regardless of selection order', () => {
  for (const selection of [['g', 'a'], ['a', 'g']]) {
    const document = new ArtworkDocument(nestedScene());
    const child = document.nodes.get('a');
    document.select(selection);
    assert.equal(document.canEditSelection(), true);
    document.transform(MOVE);
    nearMatrix(document.nodes.get('g')!.transform, [0, 1, -1, 0, 13, 8]);
    assert.equal(document.nodes.get('a'), child);
    assert.deepEqual(document.selection, selection);
    document.undo();
    assert.deepEqual(document.selection, selection);
  }
});

test('gesture previews are cumulative, share untouched data, and commit one history entry', () => {
  const original = nestedScene();
  const document = new ArtworkDocument(original);
  const outside = document.nodes.get('outside');
  const sibling = document.nodes.get('b');
  document.select(['a']);
  document.beginGesture('Drag artwork');
  document.previewTransform([1, 0, 0, 1, 2, 3]);
  document.previewTransform(MOVE);
  nearMatrix(document.nodes.get('a')!.transform, [1, 0, 0, 1, 10, 8]);
  assert.equal(document.nodes.get('outside'), outside);
  assert.equal(document.nodes.get('b'), sibling);
  assert.equal(document.canUndo, false);
  assert.equal(document.commitGesture(), true);
  const committed = document.scene;
  assert.equal(document.undoLabel, 'Drag artwork');
  assert.equal(document.undo(), true);
  assert.equal(document.scene, original);
  assert.equal(document.undo(), false);
  assert.equal(document.redo(), true);
  assert.equal(document.scene, committed);
  assert.deepEqual(document.selection, ['a']);
});

test('cancellation and exact no-op previews restore snapshots without destroying redo', () => {
  const original = scene([leaf('a'), leaf('b'), leaf('c')]);
  const document = new ArtworkDocument(original);
  document.select(['a']);
  document.rename('a', 'New name');
  const renamed = document.scene;
  document.undo();
  document.select(['b']);
  document.beginGesture('Canceled drag');
  document.previewTransform(MOVE);
  document.cancelGesture();
  assert.equal(document.scene, original);
  assert.equal(document.nodes.get('b'), original.root.children[1]);
  assert.deepEqual(document.selection, ['b']);
  assert.equal(document.canUndo, false);
  assert.equal(document.redoLabel, 'Rename layer');
  document.beginGesture('No movement');
  assert.equal(document.commitGesture(), false);
  document.beginGesture('Returned to start');
  document.previewTransform(MOVE);
  document.previewTransform(IDENTITY);
  assert.equal(document.scene, original);
  assert.equal(document.nodes.get('root'), original.root);
  assert.equal(document.commitGesture(), false);
  assert.equal(document.transform(IDENTITY), false);
  assert.equal(document.rename('a', 'a'), false);
  assert.equal(document.setVisible('a', true), false);
  assert.equal(document.setLocked('a', false), false);
  document.select(['c']);
  assert.equal(document.reorder('front'), false);
  assert.equal(document.canRedo, true);
  document.select([]);
  for (const operation of [
    () => document.transform(MOVE), () => document.duplicate(), () => document.remove(),
    () => document.group(), () => document.ungroup(), () => document.reorder('front'),
  ]) assert.equal(operation(), false);
  assert.equal(document.redo(), true);
  assert.equal(document.scene, renamed);
  assert.deepEqual(document.selection, ['a']);
});

test('a new committed command clears redo while selection-only changes do not', () => {
  const document = new ArtworkDocument(scene([leaf('a'), leaf('b')]));
  document.select(['a']);
  document.rename('a', 'Renamed');
  document.undo();
  document.select(['b']);
  assert.equal(document.canRedo, true);
  document.transform(MOVE, 'New branch');
  assert.equal(document.canRedo, false);
  assert.equal(document.redo(), false);
  assert.equal(document.undoLabel, 'New branch');
  document.select(['a']);
  document.undo();
  assert.deepEqual(document.selection, ['b']);
});

test('invalid previews and concurrent commands cannot partially mutate an active gesture', () => {
  const original = scene([leaf('a'), leaf('b')]);
  const document = new ArtworkDocument(original);
  document.select(['a', 'b']);
  document.beginGesture('Drag');
  document.previewTransform(MOVE);
  const preview = document.scene;
  for (const delta of [
    [1, 0, 0, 0, 0, 0], [1, 0, 0, 1, Infinity, 0], [NaN, 0, 0, 1, 0, 0],
    [1e-320, 0, 0, 1e-320, 0, 0],
  ] as Affine[]) {
    assert.throws(() => document.previewTransform(delta), /singular|finite|range/);
    assert.equal(document.scene, preview);
  }
  for (const operation of [
    () => document.beginGesture('Other'), () => document.select(['b']),
    () => document.rename('a', 'Other'), () => document.undo(), () => document.redo(),
    () => document.transform(MOVE),
  ]) assert.throws(operation, /active artwork gesture/);
  assert.equal(document.scene, preview);
  document.cancelGesture();
  assert.equal(document.scene, original);
  assert.deepEqual(document.selection, ['a', 'b']);
  assert.equal(document.canUndo, false);
  assert.throws(() => document.previewTransform(MOVE), /No artwork gesture/);
  assert.throws(() => document.commitGesture(), /No artwork gesture/);
  document.cancelGesture();
});

test('singular ancestor, local and overflow mappings reject every target atomically', () => {
  for (const bad of [
    scene([leaf('a'), group('g', [leaf('b')], { transform: [0, 0, 0, 1, 0, 0] })]),
    scene([leaf('a'), group('g', [leaf('b', { transform: [1, 0, 0, 0, 0, 0] })])]),
    scene([leaf('a'), group('g', [leaf('b')], { transform: [1e-310, 0, 0, 1, 0, 0] })]),
  ]) {
    const document = new ArtworkDocument(bad);
    document.select(['a', 'b']);
    assert.throws(() => document.transform(MOVE), /singular|finite|range/);
    assert.equal(document.scene, bad);
    assert.deepEqual(document.selection, ['a', 'b']);
    assert.equal(document.canUndo, false);
    assert.equal(document.nodes.get('a'), bad.root.children[0]);
  }
  const document = new ArtworkDocument(scene([leaf('a'), leaf('b', { transform: [1, 0, 0, 1, 1e308, 0] })]));
  const original = document.scene;
  document.select(['a', 'b']);
  assert.throws(() => document.transform([2, 0, 0, 1, 0, 0]), /finite|range/);
  assert.equal(document.scene, original);
});

test('effective hidden and locked ancestors protect edits atomically, with management recovery', () => {
  const original = scene([
    leaf('a'), group('hidden', [leaf('h')], { visible: false }),
    group('locked', [leaf('l')], { locked: true }),
  ]);
  for (const protectedId of ['h', 'l', 'hidden', 'locked']) {
    for (const operation of [
      (document: ArtworkDocument) => document.transform(MOVE),
      (document: ArtworkDocument) => document.duplicate(),
      (document: ArtworkDocument) => document.remove(),
      (document: ArtworkDocument) => document.group(),
      (document: ArtworkDocument) => document.reorder('front'),
    ]) {
      const document = new ArtworkDocument(original);
      document.select(['a', protectedId]);
      assert.equal(document.canEditSelection(), false);
      assert.throws(() => operation(document), /hidden|locked/);
      assert.equal(document.scene, original);
      assert.equal(document.canUndo, false);
      assert.deepEqual(document.selection, ['a', protectedId]);
    }
  }
  const document = new ArtworkDocument(original);
  assert.equal(document.isHidden('h'), true);
  assert.equal(document.isLocked('l'), true);
  assert.equal(document.isHidden('a'), false);
  assert.equal(document.isLocked('a'), false);
  assert.throws(() => document.rename('h', 'Cannot rename'), /hidden/);
  assert.throws(() => document.rename('l', 'Cannot rename'), /locked/);
  document.setLocked('h', true); // Management works through hidden ancestors.
  document.setVisible('l', false); // Management works through locked ancestors.
  document.setVisible('hidden', true);
  document.setLocked('h', false);
  document.setLocked('locked', false);
  document.setVisible('l', true);
  document.select(['h', 'l']);
  assert.equal(document.canEditSelection(), true);
  assert.equal(document.transform(MOVE), true);
});

test('a locked descendant protects selected groups and parent-plus-child selections', () => {
  const original = scene([leaf('a'), group('g', [group('nested', [leaf('locked', { locked: true })])])]);
  for (const selection of [['g'], ['g', 'locked'], ['a', 'g']]) {
    for (const operation of [
      (document: ArtworkDocument) => document.transform(MOVE),
      (document: ArtworkDocument) => document.duplicate(),
      (document: ArtworkDocument) => document.remove(),
      (document: ArtworkDocument) => document.group(),
      (document: ArtworkDocument) => document.ungroup(),
      (document: ArtworkDocument) => document.reorder('back'),
    ]) {
      const document = new ArtworkDocument(original);
      document.select(selection);
      assert.equal(document.canEditSelection(), false);
      assert.throws(() => operation(document), /locked/);
      assert.equal(document.scene, original);
      assert.equal(document.canUndo, false);
    }
  }
  const document = new ArtworkDocument(original);
  assert.equal(document.rename('g', 'Container'), true); // Naming does not alter locked artwork.
  assert.equal(document.setVisible('g', false), true);
  assert.equal(document.setLocked('g', true), true);
  assert.equal(document.setLocked('g', false), true);
  assert.equal(document.setVisible('g', true), true);
});

test('placement preserves imported artboard coordinates and adopts metadata only on an empty board', () => {
  const imported = { ...scene([leaf('shape')], { transform: [0, 2, -2, 0, 100, 50] }),
    title: 'Figure', description: 'A character' };
  const document = new ArtworkDocument(scene([]));
  document.placeScene(imported, 'Figure', true);
  assert.equal(document.scene.title, imported.title);
  assert.equal(document.scene.description, imported.description);
  const first = document.scene;
  nearMatrix(first.root.transform, imported.root.transform);
  nearMatrix(first.root.children[0]!.transform, IDENTITY);
  const second = scene([leaf('detail')], { transform: [3, 0, 0, 4, -10, 12] });
  document.placeScene(second, 'Detail');
  const placed = document.nodes.get(document.selection[0]!)!;
  nearMatrix(multiply(document.scene.root.transform, placed.transform), second.root.transform);
  assert.equal(document.scene.title, imported.title);
  assert.equal(document.scene.description, imported.description);
  document.undo();
  assert.equal(document.scene, first);
});

test('duplicate copies subtree tracks across clips as one reversible edit', () => {
  const document = new ArtworkDocument(scene([group('g', [group('nested', [leaf('a')])]), leaf('outside')]));
  document.setAnimating(true);
  document.createClip('First');
  document.insertKey('clip-1', 'artwork', 'g', 'opacity', 0, 0.5);
  document.insertKey('clip-1', 'artwork', 'outside', 'x', 0, 4);
  document.createClip('Second');
  document.insertKey('clip-2', 'artwork', 'a', 'rotation', 1, 2, 'stepped');
  document.setMode('setup');
  document.select(['g', 'a']);
  const before = document.clips;
  document.duplicate();
  const copy = document.selection[0]!;
  const path = childIds(document, childIds(document, copy)[0]!)[0]!;
  const after = document.clips;
  assert.deepEqual(after[0]!.tracks, [...before[0]!.tracks, { ...before[0]!.tracks[0], id: copy }]);
  assert.deepEqual(after[1]!.tracks, [...before[1]!.tracks, { ...before[1]!.tracks[0], id: path }]);
  document.undo();
  assert.equal(document.clips, before);
  assert.equal(document.nodes.has(path), false);
  document.redo();
  assert.equal(document.clips, after);
  assert.equal(document.nodes.has(path), true);
  document.setAnimating(true);
  document.insertKey('clip-2', 'artwork', path, 'rotation', 1, 3);
  assert.deepEqual(document.clips[1]!.tracks.map(track => track.keys.at(-1)!.value), [2, 3]);
});

test('duplicate clones top-level subtrees with fresh IDs and shared geometry, paints and clips', () => {
  const original = scene([
    leaf('edit-1'),
    group('g', [leaf('a', { clipPath: 'clip' }), group('nested', [leaf('b')])], { clipPath: 'clip' }),
    leaf('outside'),
  ]);
  const document = new ArtworkDocument(original);
  document.select(['g', 'a']);
  assert.equal(document.duplicate(), true);
  const copyId = document.selection[0]!;
  const copy = document.nodes.get(copyId) as GroupNode;
  assert.deepEqual(childIds(document), ['edit-1', 'g', copyId, 'outside']);
  assert.equal(copy.children.length, 2);
  assert.equal(copy.clipPath, 'clip');
  assert.equal(copy.transform, document.nodes.get('g')!.transform);
  const copiedPath = copy.children[0] as PathNode;
  const sourcePath = document.nodes.get('a') as PathNode;
  assert.notEqual(copiedPath.id, 'a');
  assert.equal(copiedPath.commands, sourcePath.commands);
  assert.equal(copiedPath.paint, sourcePath.paint);
  assert.equal(copiedPath.clipPath, sourcePath.clipPath);
  assert.equal(document.scene.clipPaths, original.clipPaths);
  assert.equal(document.parentId(copiedPath.id), copyId);
  const created = [...document.nodes.keys()].filter(id => !['root', 'edit-1', 'g', 'a', 'nested', 'b', 'outside'].includes(id));
  assert.equal(created.length, 4);
  assert.equal(new Set(document.nodes.keys()).size, document.nodes.size);
  document.undo();
  assert.equal(document.scene, original);
  assert.deepEqual(document.selection, ['g', 'a']);
  for (const id of created) assert.equal(document.parentId(id), undefined);
  document.duplicate();
  for (const id of created) assert.equal(document.nodes.has(id), false);
  assert.equal(document.canRedo, false);
  assert.ok(Number(document.selection[0]!.slice(5)) > Math.max(...created.map(id => Number(id.slice(5)))));
});

test('duplicate and remove never act twice on a selected ancestor and descendant', () => {
  const original = scene([group('g', [leaf('a'), leaf('b')]), leaf('outside')]);
  const document = new ArtworkDocument(original);
  document.select(['a', 'g']);
  document.duplicate();
  assert.equal(document.selection.length, 1);
  assert.equal(document.nodes.size, 8);
  document.undo();
  document.remove();
  assert.deepEqual(childIds(document), ['outside']);
  assert.equal(document.nodes.size, 2);
  assert.deepEqual(document.selection, []);
  assert.equal(document.nodes.has('a'), false);
  document.undo();
  assert.equal(document.scene, original);
  assert.deepEqual(document.selection, ['a', 'g']);
});

test('group preserves selected sibling order, neutral properties and unselected order', () => {
  const original = scene([leaf('a'), leaf('b'), leaf('c'), leaf('d')]);
  const document = new ArtworkDocument(original);
  document.select(['c', 'a']);
  document.group();
  const id = document.selection[0]!;
  const grouped = document.nodes.get(id) as GroupNode;
  assert.deepEqual(childIds(document), [id, 'b', 'd']);
  assert.deepEqual(childIds(document, id), ['a', 'c']);
  assert.equal(grouped.children[0], original.root.children[0]);
  assert.equal(grouped.children[1], original.root.children[2]);
  assert.equal(grouped.opacity, 1);
  assert.equal(grouped.clipPath, null);
  assert.equal(grouped.visible, true);
  assert.equal(grouped.locked, false);
  assert.deepEqual(grouped.transform, IDENTITY);
  assert.equal(grouped.sourceId, null);
  assert.equal(document.parentId('a'), id);
  document.undo();
  assert.equal(document.scene, original);
  assert.deepEqual(document.selection, ['c', 'a']);
});

test('group rejects cross-parent selection without moving clips or inherited compositing', () => {
  const original = scene([
    group('g', [leaf('a')], { opacity: 0.5, clipPath: 'clip' }), leaf('b'),
  ]);
  const document = new ArtworkDocument(original);
  document.select(['a', 'b']);
  assert.throws(() => document.group(), /siblings.*same parent/);
  assert.equal(document.scene, original);
  assert.deepEqual(document.selection, ['a', 'b']);
  assert.equal(document.canUndo, false);
});

test('ungroup composes local transforms numerically and retains child and clip identities', () => {
  const original = scene([
    leaf('before'), group('g', [
      leaf('a', { transform: [0, 1, -1, 0, 4, 5], clipPath: 'clip' }),
      leaf('b', { transform: [2, 0, 0, 3, -2, 7] }),
    ], { transform: [1, 0, 0, 1, 20, 30] }), leaf('after'),
  ], { transform: [2, 0, 0, 3, 100, -20] });
  const document = new ArtworkDocument(original);
  document.select(['g']);
  document.ungroup();
  assert.deepEqual(childIds(document), ['before', 'a', 'b', 'after']);
  assert.deepEqual(document.selection, ['a', 'b']);
  nearMatrix(document.nodes.get('a')!.transform, [0, 1, -1, 0, 24, 35]);
  nearMatrix(document.nodes.get('b')!.transform, [2, 0, 0, 3, 18, 37]);
  assert.equal(document.nodes.get('a')!.clipPath, 'clip');
  assert.equal(document.scene.clipPaths, original.clipPaths);
  assert.equal(document.parentId('a'), 'root');
  assert.equal(document.nodes.has('g'), false);
  document.undo();
  assert.equal(document.scene, original);
  assert.deepEqual(document.selection, ['g']);
});

test('ungroup protects keyed local transforms without blocking unchanged descendant frames or opacity', () => {
  const original = scene([group('safe', [leaf('other')]), group('g', [group('nested', [leaf('a')])], { transform: MOVE })]);
  const document = new ArtworkDocument(original);
  document.setAnimating(true);
  document.createClip('First');
  document.insertKey('clip-1', 'artwork', 'a', 'x', 1, 40);
  document.insertKey('clip-1', 'artwork', 'nested', 'opacity', 1, 0.5);
  document.createClip('Second');
  document.insertKey('clip-2', 'artwork', 'nested', 'x', 1, 20);
  document.setMode('setup');
  document.select(['safe', 'g']);
  const before = document.clips;
  assert.throws(() => document.ungroup(), /transform animation/);
  assert.equal(document.scene, original);
  assert.equal(document.clips, before);
  assert.deepEqual(document.selection, ['safe', 'g']);
  document.setAnimating(true);
  document.deleteClip('clip-2');
  document.setMode('setup');
  const retained = document.clips;
  assert.equal(document.ungroup(), true);
  assert.equal(document.clips, retained);
  nearMatrix(document.nodes.get('nested')!.transform, MOVE);
  assert.equal(document.parentId('a'), 'nested');
});

test('ungroup rejects mixed invalid groups atomically rather than flattening compositing', () => {
  for (const badNode of [
    leaf('bad'), group('bad', [leaf('b')], { opacity: 0.5 }),
    group('bad', [leaf('b')], { clipPath: 'clip' }),
  ]) {
    const original = scene([group('good', [leaf('a')], { transform: MOVE }), badNode]);
    const document = new ArtworkDocument(original);
    document.select(['good', 'bad']);
    assert.throws(() => document.ungroup(), /groups|compositing/);
    assert.equal(document.scene, original);
    assert.deepEqual(document.selection, ['good', 'bad']);
    assert.equal(document.canUndo, false);
  }
});

test('reorder moves stable selected blocks and treats array last as the front', () => {
  const original = scene(['a', 'b', 'c', 'd', 'e'].map(id => leaf(id)));
  for (const [direction, expected] of [
    ['forward', ['b', 'a', 'e', 'c', 'd']],
    ['backward', ['a', 'c', 'd', 'b', 'e']],
    ['front', ['b', 'e', 'a', 'c', 'd']],
    ['back', ['a', 'c', 'd', 'b', 'e']],
  ] as const) {
    const document = new ArtworkDocument(original);
    document.select(['d', 'a', 'c']);
    assert.equal(document.reorder(direction), true);
    assert.deepEqual(childIds(document), expected);
    assert.deepEqual(document.selection, ['d', 'a', 'c']);
    for (const node of original.root.children) assert.equal(document.nodes.get(node.id), node);
    document.undo();
    assert.equal(document.scene, original);
  }
});

test('reorder applies to every selected parent, including nested parent replacements', () => {
  const original = scene([
    group('g', [leaf('a'), leaf('b'), leaf('c')]), leaf('outside'), leaf('tail'),
  ]);
  const document = new ArtworkDocument(original);
  document.select(['a', 'outside']);
  document.reorder('front');
  assert.deepEqual(childIds(document), ['g', 'tail', 'outside']);
  assert.deepEqual(childIds(document, 'g'), ['b', 'c', 'a']);
  document.undo();
  assert.equal(document.scene, original);
  document.select(['g', 'a']);
  document.reorder('front');
  assert.deepEqual(childIds(document), ['outside', 'tail', 'g']);
  assert.deepEqual(childIds(document, 'g'), ['a', 'b', 'c']);
});

test('each artwork command restores exact scene and selection snapshots through undo and redo', () => {
  const cases: readonly {
    name: string;
    select: readonly string[];
    command: (document: ArtworkDocument) => boolean;
  }[] = [
    { name: 'rename', select: ['a'], command: document => document.rename('a', '<script>literal name</script>') },
    { name: 'duplicate', select: ['a', 'g'], command: document => document.duplicate() },
    { name: 'delete', select: ['a', 'g'], command: document => document.remove() },
    { name: 'group', select: ['a', 'b'], command: document => document.group() },
    { name: 'ungroup', select: ['g'], command: document => document.ungroup() },
    { name: 'forward', select: ['a'], command: document => document.reorder('forward') },
    { name: 'backward', select: ['b'], command: document => document.reorder('backward') },
    { name: 'front', select: ['a'], command: document => document.reorder('front') },
    { name: 'back', select: ['g'], command: document => document.reorder('back') },
    { name: 'visibility', select: ['a'], command: document => document.setVisible('g', false) },
    { name: 'lock', select: ['a'], command: document => document.setLocked('g', true) },
    { name: 'transform', select: ['a', 'b'], command: document => document.transform(MOVE) },
  ];
  for (const entry of cases) {
    const original = scene([leaf('a'), leaf('b'), group('g', [leaf('child')], { transform: MOVE })]);
    const document = new ArtworkDocument(original);
    document.select(entry.select);
    assert.equal(entry.command(document), true, entry.name);
    const changed = document.scene;
    const selection = document.selection;
    const label = document.undoLabel;
    assert.notEqual(changed, original, entry.name);
    assert.ok(label, entry.name);
    document.select([]);
    assert.equal(document.undo(), true, entry.name);
    assert.equal(document.scene, original, entry.name);
    assert.deepEqual(document.selection, entry.select, entry.name);
    assert.equal(document.redoLabel, label, entry.name);
    assert.equal(document.canUndo, false, entry.name);
    assert.equal(document.redo(), true, entry.name);
    assert.equal(document.scene, changed, entry.name);
    assert.deepEqual(document.selection, selection, entry.name);
    assert.equal(document.canRedo, false, entry.name);
  }
});

test('history is bounded at 100 entries while retaining selection snapshots', () => {
  const document = new ArtworkDocument(scene([leaf('a')]));
  document.select(['a']);
  for (let index = 0; index < 105; index++) document.rename('a', `Name ${index}`);
  for (let index = 0; index < 100; index++) assert.equal(document.undo(), true);
  assert.equal(document.undo(), false);
  assert.equal(document.nodes.get('a')!.name, 'Name 4');
  assert.deepEqual(document.selection, ['a']);
  for (let index = 0; index < 100; index++) assert.equal(document.redo(), true);
  assert.equal(document.nodes.get('a')!.name, 'Name 104');
  assert.equal(document.redo(), false);
});

test('constructor rejects duplicate node IDs instead of silently corrupting lookup and parents', () => {
  assert.throws(() => new ArtworkDocument(scene([leaf('a'), group('g', [leaf('a')])])), /IDs must be unique/);
});

test('blank rename is rejected without changing layer identity or history',() => {
  const document = new ArtworkDocument(scene([leaf('a')]));
  document.select(['a']);
  const original = document.scene;
  for (const name of ['', ' \t ']) assert.throws(() => document.rename('a',name),/empty/);
  assert.equal(document.scene,original);
  assert.equal(document.canUndo,false);
});
