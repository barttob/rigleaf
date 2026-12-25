import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAnimationPreview } from '../src/animation/preview.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, transform } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, setRigLocal } from '../src/rig/authoring.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION, type ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';
import type { PathNode, SvgScene } from '../src/scene/types.ts';

function fixture(): ProjectFile {
  const paint = { fill: '#f80', stroke: null, fillRule: 'nonzero' as const, fillOpacity: 1, strokeOpacity: 1, strokeWidth: 1,
    lineCap: 'butt' as const, lineJoin: 'miter' as const, miterLimit: 4, dashArray: [], dashOffset: 0 };
  const arm: PathNode = { id: 'node-1', sourceId: 'arm', name: 'Arm', kind: 'path', sourceKind: 'rect', transform: IDENTITY,
    opacity: 1, visible: true, locked: true, paint, clipPath: null, commands: parsePath('M0 -8 L80 -8 L80 8 L0 8 Z') };
  const hand: PathNode = { ...arm, id: 'node-2', sourceId: 'hand', name: 'Hand', locked: false, transform: transform(80, 0),
    clipPath: 'clip-0', commands: parsePath('M0 -6 L12 -6 L12 6 L0 6 Z') };
  let rig = createRigBone(EMPTY_RIG, 'bone-1', null, { x: 0, y: 0 }, { x: 40, y: 0 });
  rig = createRigBone(rig, 'bone-2', 'bone-1', { x: 40, y: 0 }, { x: 80, y: 0 });
  // Transient editor pose must not leak into the playback asset.
  rig = setRigLocal(rig, 'bone-2', transform(40, 0, 0.7), 'pose');
  const scene: SvgScene = { width: 120, height: 60, viewBox: { minX: -10, minY: -30, width: 120, height: 60 }, preserveAspectRatio: 'xMidYMid meet',
    title: 'Editor title', description: 'Editor description',
    root: { id: 'node-0', sourceId: null, name: 'Root', kind: 'group', transform: IDENTITY, opacity: 1, visible: true, locked: false,
      paint, clipPath: null, children: [arm, hand] },
    clipPaths: [{ id: 'clip-0', sourceId: 'source-clip', units: 'userSpaceOnUse', display: true, transform: IDENTITY,
      shapes: [{ transform: IDENTITY, commands: parsePath('M-20 -40 H140 V40 H-20 Z'), clipRule: 'nonzero', visible: true }] }] };
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, name: 'Arm', activeArtboardId: 'artboard-1', nextArtboard: 2,
    artboards: [{ id: 'artboard-1', name: 'Arm board', source: { filename: 'arm.svg', originalSource: '<svg id="secret-source"/>' },
      document: { scene, rig,
        bindings: [{ nodeId: 'node-2', boneId: 'bone-2', inverseBind: inverse(evaluateRig(rig, 'setup')[1]!.world), bindWorld: hand.transform }],
        weightedBindings: [createWeightedBinding(arm, IDENTITY, rig, 8)],
        clips: [{ id: 'clip-1', name: 'Bend', duration: 2, tracks: [
          { target: 'bone', id: 'bone-2', property: 'rotation', keys: [{ time: 0, value: 0, easing: { kind: 'cubic', x1: 0.68, y1: -0.6, x2: 0.32, y2: 1.6 } }, { time: 1.5, value: 0.9, easing: { kind: 'cubic', x1: 0.3, y1: 0, x2: 0.6, y2: 1 } }] },
          { target: 'artwork', id: 'node-2', property: 'opacity', keys: [{ time: 0, value: 1, easing: 'stepped' }, { time: 1, value: 0.5 }] },
          { target: 'artwork', id: 'node-0', property: 'x', keys: [{ time: 0, value: 0 }, { time: 2, value: 6 }] },
        ] }],
        ids: { nextNode: 3, nextBone: 3, nextClip: 2, usedNodeIds: ['node-0', 'node-1', 'node-2', 'clip-0'] } },
      editor: { mode: 'animate', selection: ['node-1'], boneSelection: null, rigVisible: true, meshVisible: false, expanded: ['node-0'],
        camera: { x: 3, y: 4, zoom: 2 }, timeline: { clipId: 'clip-1', seconds: 0.5, fps: 30, speed: 1, loop: true } } }] };
}
function keys(value: unknown, found = new Set<string>()): Set<string> {
  if (value !== null && typeof value === 'object') for (const [key, child] of Object.entries(value)) { found.add(key); keys(child, found); }
  return found;
}
/** Sets one field of the first artboard's untyped JSON, addressed by path. */
function edit(path: readonly (string | number)[], value: unknown): string {
  // Test-owned JSON produced by the encoder above; its shape is known.
  const asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(fixture()))) as { artboards: Record<string | number, unknown>[] };
  let target = asset.artboards[0]!;
  for (const key of path.slice(0, -1)) target = target[key] as Record<string | number, unknown>;
  target[path.at(-1)!] = value;
  return JSON.stringify(asset);
}

test('compiling leaves the project unchanged and emits playback data only', () => {
  const project = fixture(), before = encodeProject(project);
  const source = encodeRuntimeAsset(compileRuntimeAsset(project));
  assert.equal(encodeProject(project), before);
  const fields = keys(JSON.parse(source));
  for (const editorOnly of ['originalSource', 'filename', 'sourceId', 'sourceKind', 'locked', 'pose', 'editor', 'ids', 'title',
    'description', 'automatic', 'manual', 'warnings', 'spacing', 'influence', 'usedNodeIds', 'camera', 'selection']) {
    assert.ok(!fields.has(editorOnly), editorOnly);
  }
  assert.ok(!source.includes('secret-source') && !source.includes('Editor title'));
  assert.equal(encodeRuntimeAsset(decodeRuntimeAsset(source)), source);
});

test('decoded asset evaluates the same geometry as the editor preview at equal timestamps', () => {
  const project = fixture(), doc = project.artboards[0]!.document;
  const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(project)));
  const rigid = new Map(doc.bindings.map(b => [b.nodeId, b])), weighted = new Map(doc.weightedBindings.map(b => [b.nodeId, b]));
  for (const loop of [false, true]) for (const seconds of [-0.25, 0, 0.4, 1, 1.37, 2, 2.6]) {
    const editor = evaluateAnimationPreview(doc.scene, doc.rig, rigid, weighted, doc.clips[0]!, seconds, loop);
    const runtime = evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', seconds, loop);
    assert.equal(runtime.time, editor.time);
    assert.deepEqual(runtime.artwork, editor.artwork);
    assert.deepEqual(runtime.rig.pose, editor.rig.pose);
    assert.deepEqual([...runtime.weighted].map(([id, e]) => [id, e.parts.map(p => p.contours)]),
      [...editor.weighted].map(([id, e]) => [id, e.parts.map(p => p.contours)]));
  }
  assert.notDeepEqual(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 1.5).weighted, evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 0).weighted);
  assert.throws(() => evaluateRuntimeClip(asset, 'artboard-1', 'missing', 0), /Unknown clip missing/);
});

test('hand-painted weights play back exactly as edited', () => {
  const project = fixture(), board = project.artboards[0]!, source = board.document.weightedBindings[0]!, rig = board.document.rig;
  const keys = source.parts[0]!.contours[0]!.map((_, v) => `0:0:${v}`);
  for (const settings of [source, { ...source, automatic: undefined }]) {
    const { automatic, ...rest } = settings;
    const painted = { ...rest, ...(automatic ? { automatic } : {}), manual: keys.slice(0, 60).sort(), parts: source.parts.map(part => ({ ...part, contours: part.contours.map(ring => ring.map(sample => ({ ...sample,
      influences: sample.influences.length === 2 ? [{ ...sample.influences[0]!, weight: 0.4 }, { ...sample.influences[1]!, weight: 0.6 }] : sample.influences }))) })) };
    const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document, weightedBindings: [painted] } }] })));
    const rigid = new Map(board.document.bindings.map(b => [b.nodeId, b]));
    const editor = evaluateAnimationPreview(board.document.scene, rig, rigid, new Map([[painted.nodeId, painted]]), board.document.clips[0]!, 1);
    const runtime = evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 1);
    assert.deepEqual([...runtime.weighted.values()].map(e => e.parts.map(p => p.contours)), [...editor.weighted.values()].map(e => e.parts.map(p => p.contours)));
  }
  assert.throws(() => decodeRuntimeAsset(edit(['weightedBindings', 0, 'manual'], ['0:0:1'])), /weightedBindings\[0\]\.automatic: Missing required field/);
});

test('runtime decoding rejects wrong formats, versions, editor fields and broken references', () => {
  assert.throws(() => decodeRuntimeAsset(encodeProject(fixture())), /\$\.format: Expected "rigleaf-runtime"/);
  const asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(fixture())));
  assert.throws(() => decodeRuntimeAsset(JSON.stringify({ ...asset, version: 4 })), /\$\.version: Unsupported or missing runtime version 4/);
  assert.throws(() => decodeRuntimeAsset(JSON.stringify({ ...asset, editor: {} })), /\$\.editor: Unknown field/);
  assert.throws(() => decodeRuntimeAsset(edit(['scene', 'root', 'children', 0, 'sourceId'], 'x')), /root\.children\[0\]\.sourceId: Unknown field/);
  assert.throws(() => decodeRuntimeAsset(edit(['pose'], {})), /artboards\[0\]\.pose: Unknown field/);
  assert.throws(() => decodeRuntimeAsset(edit(['weightedBindings', 0, 'manual'], [])), /weightedBindings\[0\]\.manual: Unknown field/);
  assert.throws(() => decodeRuntimeAsset(edit(['bindings', 0, 'boneId'], 'bone-9')), /artboards\[0\]\.bindings\[0\]\.boneId: Unknown ID bone-9/);
  assert.throws(() => decodeRuntimeAsset(edit(['rig', 'bones', 0, 'parentId'], 'bone-2')), /cycle/);
  assert.throws(() => decodeRuntimeAsset(edit(['clips', 0, 'tracks', 1, 'id'], 'node-9')), /Unknown artwork target node-9/);
  assert.throws(() => decodeRuntimeAsset(edit(['scene', 'root', 'children', 1, 'clipPath'], 'clip-9')), /Unknown ID clip-9/);
  assert.throws(() => decodeRuntimeAsset(edit(['weightedBindings', 0, 'parts', 0, 'contours', 0, 0, 'influences'], [{ bone: 0, weight: 0.5 }])), /normalized influences/);
});

test('artwork rotation pivots survive project and runtime round trips and stay fixed between keys', () => {
  const project = fixture(), board = project.artboards[0]!, clip = board.document.clips[0]!;
  const track = { target: 'artwork', id: 'node-0', property: 'rotation', pivot: { x: 4, y: 2 },
    keys: [{ time: 0, value: 0 }, { time: 2, value: Math.PI }] } as const;
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, clips: [{ ...clip, tracks: [track] }] } }] };
  const reopened = decodeProject(encodeProject(authored));
  assert.deepEqual(reopened.artboards[0]!.document.clips[0]!.tracks[0], track);
  const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(reopened)));
  assert.deepEqual(asset.artboards[0]!.clips[0]!.tracks[0], track);
  const [a, b, c, d, x, y] = evaluateRuntimeClip(asset, board.id, clip.id, 1).artwork.get(track.id)!.world;
  assert.ok(Math.abs(b - 1) < 1e-12 && Math.abs(c + 1) < 1e-12);
  assert.ok(Math.abs(a * 4 + c * 2 + x - 4) < 1e-12);
  assert.ok(Math.abs(b * 4 + d * 2 + y - 2) < 1e-12);
});

test('scale pivots survive round trips and hold their point while scaling and turning', () => {
  const project = fixture(), board = project.artboards[0]!, clip = board.document.clips[0]!, pivot = { x: 4, y: 2 };
  const tracks = ([['rotation', 0, Math.PI], ['scaleX', 1, 3], ['scaleY', 1, 2]] as const).map(([property, from, to]) =>
    ({ target: 'artwork' as const, id: 'node-0', property, pivot, keys: [{ time: 0, value: from }, { time: 2, value: to }] }));
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, clips: [{ ...clip, tracks }] } }] };
  const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(decodeProject(encodeProject(authored)))));
  assert.deepEqual(asset.artboards[0]!.clips[0]!.tracks, tracks);
  for (const time of [0, 0.4, 1, 1.7, 2]) {
    const [a, b, c, d, x, y] = evaluateRuntimeClip(asset, board.id, clip.id, time).artwork.get('node-0')!.world;
    assert.ok(Math.abs(a * 4 + c * 2 + x - 4) < 1e-12 && Math.abs(b * 4 + d * 2 + y - 2) < 1e-12);
  }
});

test('ordered clip events survive project and runtime round trips, with strict v1 compatibility', () => {
  const project = fixture(), board = project.artboards[0]!, clip = board.document.clips[0]!;
  const events = [{ time: 0, name: 'Begin' }, { time: 1, name: 'Contact' }, { time: 1, name: 'Sound' }, { time: 2, name: 'End' }];
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, clips: [{ ...clip, events }] } }] };
  const reopened = decodeProject(encodeProject(authored));
  assert.deepEqual(reopened.artboards[0]!.document.clips[0]!.events, events);
  const encoded = encodeRuntimeAsset(compileRuntimeAsset(reopened));
  const asset = decodeRuntimeAsset(encoded);
  assert.equal(asset.version, 2);
  assert.deepEqual(asset.artboards[0]!.clips[0]!.events, events);
  assert.equal(encodeRuntimeAsset(asset), encoded);
  assert.equal(compileRuntimeAsset(project).version, 1);
  assert.throws(() => decodeRuntimeAsset(JSON.stringify({ ...asset, version: 1 })), /events: Clip events require runtime version 2/);
  for (const [invalid, message] of [
    [[{ time: 3, name: 'Outside' }], /events\[0\]\.time/],
    [[{ time: 1, name: ' ' }], /events\[0\]\.name/],
    [[events[1], events[0]], /Events must be in time order/],
  ] as const) {
    const raw = JSON.parse(encoded);
    raw.artboards[0].clips[0].events = invalid;
    assert.throws(() => decodeRuntimeAsset(JSON.stringify(raw)), message);
  }
});
