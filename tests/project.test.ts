import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animationDefaults } from '../src/animation/authoring.ts';
import { compileAnimation } from '../src/animation/clips.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, inverse, transform } from '../src/math/affine.ts';
import { createRigBone, EMPTY_RIG, evaluateRig, setRigLocal } from '../src/rig/authoring.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import { createWeightedBinding, evaluateWeighted } from '../src/rig/weighted.ts';
import type { PathNode, SvgScene } from '../src/scene/types.ts';
import { decodeProject, encodeProject, MAX_PROJECT_BYTES, MAX_PROJECT_CHARACTERS, PROJECT_LIMITS } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../src/project/types.ts';
import type { ProjectFile } from '../src/project/types.ts';

function fixture(): ProjectFile {
  const paint = { fill: '#f80', stroke: 'rgba(20, 40, 60, 0.5)', fillRule: 'evenodd' as const,
    fillOpacity: 0.7, strokeOpacity: 0.6, strokeWidth: 0, lineCap: 'round' as const,
    lineJoin: 'bevel' as const, miterLimit: 4, dashArray: [2, 4], dashOffset: -1 };
  const mesh: PathNode = { id: 'node-2', sourceId: 'original-shape', name: 'Authored mesh', kind: 'path', sourceKind: 'path',
    transform: IDENTITY, opacity: 0.8, visible: true, locked: false, paint, clipPath: null, commands: parsePath('M0 0 L40 0 L40 20 L0 20 Z') };
  const rigid: PathNode = { ...mesh, id: 'edit-7', name: 'Rigid shape', transform: transform(60, 0), clipPath: 'clip-0' };
  let rig = createRigBone(EMPTY_RIG, 'bone-1', null, { x: 0, y: 0 }, { x: 40, y: 0 });
  rig = createRigBone(rig, 'bone-2', 'bone-1', { x: 40, y: 0 }, { x: 80, y: 0 });
  rig = setRigLocal(rig, 'bone-2', transform(40, 0, 0.2), 'pose');
  const weighted = createWeightedBinding(mesh, IDENTITY, rig, 8);
  // Deliberate user corrections: neither decode nor encode may rebind, normalize or resample.
  const corrected = { ...weighted, warnings: ['Authored warning <not markup>'], parts: weighted.parts.map(part => ({ ...part,
    contours: part.contours.map(ring => ring.map((sample, index) => ({
      point: { x: sample.point.x + 0.125, y: sample.point.y - 0.25 },
      influences: index % 2 ? [{ bone: 1, weight: 0.7 }, { bone: 0, weight: 0.3 }] : [{ bone: 0, weight: 1 }],
    }))),
  })) };
  const scene: SvgScene = { width: 120, height: 80, viewBox: { minX: -10, minY: -10, width: 120, height: 80 }, preserveAspectRatio: 'xMidYMid meet',
    title: 'Title <script>opaque</script>', description: 'Metadata url(https://example.invalid/a) remains text',
    root: { id: 'node-0', sourceId: null, name: 'Artwork', kind: 'group', transform: IDENTITY, opacity: 1, visible: true, locked: false,
      paint, clipPath: null, children: [mesh, rigid] },
    clipPaths: [{ id: 'clip-0', sourceId: 'source-clip', units: 'userSpaceOnUse', display: true, transform: IDENTITY,
      shapes: [{ transform: IDENTITY, commands: parsePath('M0 0 H100 V70 H0 Z'), clipRule: 'nonzero', visible: true }] }] };
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, name: 'Corrected character', activeArtboardId: 'artboard-1', nextArtboard: 2,
    artboards: [{ id: 'artboard-1', name: 'Character',
    source: { filename: 'character.svg', originalSource: '<svg onload="evil()"><script>evil()</script><image href="https://example.invalid/"/></svg>' },
    document: { scene, rig, bindings: [{ nodeId: rigid.id, boneId: 'bone-1', inverseBind: inverse(evaluateRig(rig, 'setup')[0]!.world), bindWorld: rigid.transform }],
      weightedBindings: [corrected], clips: [{ id: 'clip-1', name: 'Bend', duration: 2, tracks: [
        { target: 'bone', id: 'bone-2', property: 'rotation', keys: [{ time: 0, value: 0 }, { time: 2, value: 0.4, easing: { kind: 'cubic', x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.9 } }] },
        { target: 'artwork', id: 'edit-7', property: 'opacity', keys: [{ time: 0, value: 0.8, easing: 'stepped' }, { time: 2, value: 0.4 }] },
      ] }], ids: { nextNode: 10, nextBone: 3, nextClip: 2, usedNodeIds: ['node-0','node-2','edit-7','clip-0','edit-9'] } },
    editor: { mode: 'animate', selection: ['node-2'], boneSelection: null, rigVisible: true, meshVisible: true, expanded: ['node-0'], camera: { x: 12, y: -4, zoom: 1.5 },
      timeline: { clipId: 'clip-1', seconds: 1.25, fps: 24, speed: 0.75, loop: true } } }] };
}
// Deliberately mutable/partially invalid fixture surface for rejection tests.
// Leaf values are unknown: these tests exercise runtime validation, not TS types.
type FixtureArray<T> = [T, T, ...T[]];
interface FixtureKey { time: unknown; value: unknown; easing: Record<string, unknown> }
interface FixtureTrack { target: unknown; id: unknown; property: unknown; keys: FixtureArray<FixtureKey>; pivot?: unknown }
interface FixturePath {
  id: unknown; transform: unknown; clipPath: unknown;
  commands: FixtureArray<Record<string, unknown>>; [key: string]: unknown;
}
interface FixturePart {
  fill: unknown; opacity: unknown;
  layer?: unknown;
  contours: FixtureArray<FixtureArray<{ point: { x: unknown; y: unknown }; influences: { bone: unknown; weight: unknown }[] }>>;
}
interface JsonArtboard {
  id: unknown; name: unknown;
  [key: string]: unknown;
  source: { originalSource: string; filename: unknown; [key: string]: unknown };
  document: {
    scene: {
      width: unknown; description: unknown; preserveAspectRatio: unknown; viewBox: { width: unknown };
      root: { id: unknown; transform: unknown; opacity: unknown; paint: Record<string, unknown>; children: FixtureArray<FixturePath>; [key: string]: unknown };
      clipPaths: FixtureArray<{ id: unknown; units: unknown; shapes: FixtureArray<{ transform: unknown }>; [key: string]: unknown }>;
    };
    rig: { bones: FixtureArray<{ id: unknown; parentId: unknown }>; pose: Record<string, unknown> };
    bindings: FixtureArray<{ nodeId: unknown; boneId: unknown; inverseBind: unknown }>;
    weightedBindings: FixtureArray<{ boneIds: unknown[]; inverseBinds: unknown[]; parts: FixtureArray<FixturePart>; automatic?: unknown }>;
    clips: FixtureArray<{ tracks: FixtureArray<FixtureTrack> }>;
    ids: { nextBone: unknown; nextClip: unknown; nextNode: unknown; usedNodeIds: string[] };
  };
  editor: {
    selection: unknown[]; boneSelection: unknown; expanded: unknown[]; camera: { zoom: unknown };
    timeline: { seconds: unknown; clipId: unknown; fps: unknown; speed: unknown };
  };
}
interface JsonFixture {
  format?: unknown; version: unknown; activeArtboardId: unknown; nextArtboard: unknown; artboards: FixtureArray<JsonArtboard>;
  [key: string]: unknown;
}
function editable() { return JSON.parse(encodeProject(fixture())); }
function reject(change: (project: JsonFixture) => void, expected: RegExp): void {
  const project = editable(), before = JSON.stringify(project.artboards); change(project);
  assert.throws(() => decodeProject(JSON.stringify(project)), expected);
  assert.throws(() => encodeProject(project), expected);
  if (JSON.stringify(project.artboards) !== before) {
    const board = structuredClone(project.artboards[0]);
    for (const binding of board.document.weightedBindings) {
      delete binding.automatic;
      for (const part of binding.parts) delete part.layer;
    }
    assert.throws(() => decodeProject(JSON.stringify({
      format: PROJECT_FORMAT, version: 1, name: project.name, source: board.source, document: board.document, editor: board.editor,
    })), expected, 'The same malformed authoring data must also fail the strict v1 migrator');
  }
}
function assertFrozen(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    assert.ok(Object.isFrozen(value));
    for (const child of Object.values(value)) assertFrozen(child);
  }
}

test('project roundtrip preserves authored scene, metadata, corrected mesh, bindings, keys and evaluated poses exactly', () => {
  const authored = fixture(), before = JSON.stringify(authored), encoded = encodeProject(authored), restored = decodeProject(encoded);
  assert.equal(JSON.stringify(authored), before, 'writer does not mutate or freeze input');
  assert.equal(Object.isFrozen(authored.artboards[0]!.document.scene), false);
  assert.deepEqual(restored, authored);
  assert.notEqual(restored.artboards[0]!.document.scene, authored.artboards[0]!.document.scene);
  assertFrozen(restored);
  assert.equal(encodeProject(restored), encoded);
  for (const mode of ['setup','pose'] as const) {
    assert.deepEqual(evaluateRig(restored.artboards[0]!.document.rig, mode), evaluateRig(authored.artboards[0]!.document.rig, mode));
    assert.deepEqual(evaluateWeighted(restored.artboards[0]!.document.weightedBindings[0]!, restored.artboards[0]!.document.rig, mode), evaluateWeighted(authored.artboards[0]!.document.weightedBindings[0]!, authored.artboards[0]!.document.rig, mode));
    const evaluate = (project: ProjectFile) => evaluateRigid(project.artboards[0]!.document.scene, project.artboards[0]!.document.rig, new Map(project.artboards[0]!.document.bindings.map(b => [b.nodeId, b])), mode).world('edit-7');
    assert.deepEqual(evaluate(restored), evaluate(authored));
  }
  const evaluate = (project: ProjectFile) => compileAnimation({ artboardId: project.artboards[0]!.document.scene.root.id,
    defaults: animationDefaults(project.artboards[0]!.document.scene, project.artboards[0]!.document.rig), clips: project.artboards[0]!.document.clips })[0]!.evaluate(1.25);
  assert.deepEqual(evaluate(restored), evaluate(authored));
  assert.ok(encoded.includes('originalSource'));
  assert.equal(Array.isArray(JSON.parse(encoded).artboards[0].document.bindings), true);
});

test('version dispatch rejects missing/wrong format and unsupported versions', () => {
  for (const version of [undefined, 0, 3, 999, -1, '1', null, 1.5, true, [], {}, { toString: 'not callable' }]) reject(p => { p.version = version; }, /\$\.version:/);
  reject(p => { delete p.format; }, /\$\.format/);
  reject(p => { p.format = 'svg'; }, /\$\.format/);
  assert.throws(() => decodeProject('{'), /JSON/);
});

test('unsafe normalized paints are rejected while source and metadata remain opaque text', () => {
  for (const fill of ['url(#x)','url(https://example.invalid/a)','var(--x)','context-fill','context-stroke','currentColor','inherit','CanvasText','r\\65 d','#12345','rgb(1 2 3);color:red','rgb(calc(1) 2 3)','rgb(1, 2)','hsl(1 2 3)']) {
    reject(p => { p.artboards[0]!.document.scene.root.paint.fill = fill; }, /paint\.fill/);
    reject(p => { p.artboards[0]!.document.weightedBindings[0].parts[0].fill = fill; }, /parts\[0\]\.fill/);
  }
  for (const fill of ['#f80','#f80a','#ff8800','#ff880080','RebeccaPurple','transparent','rgb(12, 34, 56)','rgba(12, 34, 56, 0.5)','rgb(10% 20% 30% / 50%)','hsl(120deg 50% 40% / .2)']) {
    const p = editable(); p.artboards[0]!.document.scene.root.paint.fill = fill;
    assert.equal(decodeProject(encodeProject(p)).artboards[0]!.document.scene.root.paint.fill, fill);
  }
  const p = editable();
  p.artboards[0]!.source.originalSource = '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///secret">]><svg onload="evil()">&x;</svg>';
  p.artboards[0]!.source.filename = '<img src=x onerror=evil()>';
  p.artboards[0]!.document.scene.description = '<script>evil()</script> url(https://example.invalid/)';
  assert.deepEqual(decodeProject(encodeProject(p)).artboards[0]!.source, p.artboards[0]!.source);
});

test('prototype keys, unsafe IDs, extra fields and non-JSON writer inputs are rejected', () => {
  const encoded = encodeProject(fixture());
  for (const key of ['__proto__','constructor','prototype']) {
    assert.throws(() => decodeProject(encoded.replace('"name":"Corrected character"', `"${key}":{},"name":"Corrected character"`)), /Prototype-pollution/);
    reject(p => { p.artboards[0]!.document.scene.root.id = key; }, /safe nonempty local ID/);
  }
  reject(p => { p.artboards[0]!.document.scene.root.commands = []; }, /Unknown field/);
  reject(p => { p.artboards[0]!.document.scene.clipPaths[0].href = 'https://example.invalid'; }, /Unknown field/);
  const cyclic = editable(); cyclic.artboards[0]!.source.extra = cyclic;
  assert.throws(() => encodeProject(cyclic), /Cyclic/);
  const accessor = editable(); Object.defineProperty(accessor, 'name', { get() { throw new Error('getter executed'); }, enumerable: true });
  assert.throws(() => encodeProject(accessor), /not an accessor/);
  const nonfinite = editable(); nonfinite.artboards[0]!.document.scene.width = Infinity;
  assert.throws(() => encodeProject(nonfinite), /finite number/);
});

test('scene/rig references, cycles, duplicate IDs and missing or extra poses fail at actionable paths', () => {
  reject(p => { p.artboards[0]!.document.rig.bones[0].parentId = 'bone-2'; }, /bones\[0\]\.parentId:.*cycle/);
  reject(p => { p.artboards[0]!.document.rig.bones[0].parentId = 'absent'; }, /parentId:.*Unknown/);
  reject(p => { p.artboards[0]!.document.rig.bones[1].id = 'bone-1'; }, /bones\[1\]\.id:.*Duplicate/);
  reject(p => { delete p.artboards[0]!.document.rig.pose['bone-2']; }, /pose\.bone-2:.*Missing/);
  reject(p => { p.artboards[0]!.document.rig.pose.ghost = IDENTITY; }, /pose\.ghost:.*Unknown/);
  reject(p => { p.artboards[0]!.document.scene.root.children[1].id = 'node-2'; }, /Duplicate ID/);
  reject(p => { p.artboards[0]!.document.scene.clipPaths[0].id = 'node-2'; }, /Duplicate ID/);
  reject(p => { p.artboards[0]!.document.scene.root.children[0].clipPath = 'missing'; }, /clipPath:.*Unknown/);
  reject(p => { p.artboards[0]!.document.scene.root.children[0].clipPath = 'url(#clip-0)'; }, /clipPath:.*safe/);
  reject(p => { p.artboards[0]!.document.bindings[0].boneId = 'missing'; }, /boneId:.*Unknown/);
  reject(p => { p.artboards[0]!.document.bindings[0].nodeId = 'node-0'; }, /root cannot be bound/);
  reject(p => { p.artboards[0]!.document.bindings[0].nodeId = 'node-2'; }, /only one rigid or weighted/);
  reject(p => { p.artboards[0]!.document.bindings[0].inverseBind = [1, 0, 0, 0, 0, 0]; }, /inverseBind:.*singular/);
  reject(p => { p.artboards[0]!.document.scene.root.transform = [1, 0, 0, 1, 0]; }, /exactly six/);
});

test('normalized geometry, paint properties, clip shapes and viewport are fully checked', () => {
  reject(p => { p.artboards[0]!.document.scene.root.children[0].commands[0].type = 'H'; }, /commands\[0\]\.type/);
  reject(p => { p.artboards[0]!.document.scene.root.children[0].commands[0].href = 'x'; }, /commands\[0\]\.href:.*Unknown/);
  reject(p => { p.artboards[0]!.document.scene.root.children[0].commands[0].type = 'L'; }, /must start with M/);
  reject(p => { p.artboards[0]!.document.scene.root.children[0].commands = [{ type: 'M', x: 0, y: 0 }, { type: 'A', x: 10, y: 0, rx: -1, ry: 1, rotation: 0, largeArc: false, sweep: true }]; }, /commands\[1\]\.rx/);
  reject(p => { p.artboards[0]!.document.scene.root.children[0].commands = [{ type: 'M', x: 0, y: 0 }, { type: 'A', x: 10, y: 0, rx: 1, ry: 1, rotation: 0, largeArc: 1, sweep: true }]; }, /largeArc:.*boolean/);
  reject(p => { p.artboards[0]!.document.scene.root.opacity = 1.1; }, /root\.opacity/);
  reject(p => { p.artboards[0]!.document.scene.root.paint.dashArray = [-1]; }, /dashArray\[0\]/);
  reject(p => { p.artboards[0]!.document.scene.root.paint.fillRule = 'inherit'; }, /fillRule/);
  reject(p => { p.artboards[0]!.document.scene.viewBox.width = 0; }, /viewBox\.width:.*positive/);
  reject(p => { p.artboards[0]!.document.scene.width = '100%'; }, /scene\.width:.*finite/);
  reject(p => { p.artboards[0]!.document.scene.preserveAspectRatio = 'none; color:red'; }, /preserveAspectRatio/);
  reject(p => { p.artboards[0]!.document.scene.clipPaths[0].units = 'external'; }, /units/);
  reject(p => { p.artboards[0]!.document.scene.clipPaths[0].shapes[0].transform = [0,0,0,0,0,0]; }, /shapes\[0\]\.transform:.*singular/);
});

test('weighted samples retain corrected values but reject malformed palettes, influences and topology', () => {
  reject(p => { p.artboards[0]!.document.scene.root.children[0].clipPath = 'clip-0'; }, /clipped artwork/);
  reject(p => { p.artboards[0]!.document.scene.root.clipPath = 'clip-0'; }, /clipped ancestors/);
  reject(p => { p.artboards[0]!.document.weightedBindings[0].boneIds[1] = 'bone-1'; }, /boneIds\[1\]:.*Duplicate/);
  reject(p => { p.artboards[0]!.document.weightedBindings[0].boneIds[1] = 'absent'; }, /boneIds\[1\]:.*Unknown/);
  reject(p => { p.artboards[0]!.document.weightedBindings[0].inverseBinds.pop(); }, /exactly one inverse bind/);
  for (const influences of [[], [{ bone: 0, weight: 0.5 }], [{ bone: 0, weight: 1.1 }], [{ bone: 2, weight: 1 }], [{ bone: 0, weight: 0.5 }, { bone: 0, weight: 0.5 }], [{ bone: -1, weight: 1 }]]) {
    reject(p => { p.artboards[0]!.document.weightedBindings[0].parts[0].contours[0][0].influences = influences; }, /influences/);
  }
  reject(p => { p.artboards[0]!.document.weightedBindings[0].parts[0].contours[0][1].point = p.artboards[0]!.document.weightedBindings[0].parts[0].contours[0][0].point; }, /zero-length edge/);
  reject(p => { p.artboards[0]!.document.weightedBindings[0].parts[0].contours[0] = [
    { point: { x: 0, y: 0 }, influences: [{ bone: 0, weight: 1 }] },
    { point: { x: 10, y: 10 }, influences: [{ bone: 0, weight: 1 }] },
    { point: { x: 0, y: 10 }, influences: [{ bone: 0, weight: 1 }] },
    { point: { x: 10, y: 0 }, influences: [{ bone: 0, weight: 1 }] },
  ]; }, /folds or intersects/);
  reject(p => { p.artboards[0]!.document.weightedBindings[0].parts.push(p.artboards[0]!.document.weightedBindings[0].parts[0]); }, /overlaps/);
});

test('old positive sub-minimum settings remain recoverable but cannot be written anew', () => {
  const project = editable();
  Object.assign(project.artboards[0].editor.timeline, {fps:0.25, speed:0.001});
  assert.throws(() => encodeProject(project), /timeline/);
  const recovered = decodeProject(JSON.stringify(project)).artboards[0]!.editor.timeline;
  assert.equal(recovered.fps,1);
  assert.equal(recovered.speed,0.01);
});

test('only artwork rotation and scale tracks accept a bounded two-coordinate pivot', () => {
  reject(p => { p.artboards[0].document.clips[0].tracks[0].pivot = { x: 0, y: 1 }; }, /tracks\[0\]\.pivot/);
  for (const property of ['opacity', 'x', 'y']) {
    reject(p => {
      const track = p.artboards[0].document.clips[0].tracks[1];
      track.property = property;
      track.pivot = { x: 0, y: 1 };
    }, /tracks\[1\]\.pivot/);
  }
  for (const pivot of [null, [], { x: 0 }, { x: '1', y: 0 }, { x: 0, y: 1, z: 2 }, { x: -1_000_000_001, y: 0 }, { x: 0, y: 1_000_000_001 }]) {
    reject(p => {
      const track = p.artboards[0].document.clips[0].tracks[1];
      track.property = 'rotation';
      track.pivot = pivot;
    }, /tracks\[1\]\.pivot/);
  }
});

test('animation targets, keys, easing, duplicate tracks and editor context are validated', () => {
  reject(p => { p.artboards[0]!.document.clips[0].tracks[0].id = 'absent'; }, /tracks\[0\]\.id:.*Unknown/);
  reject(p => { p.artboards[0]!.document.clips[0].tracks[0].keys[1].time = 0; }, /time:.*strictly/);
  reject(p => { p.artboards[0]!.document.clips[0].tracks[0].keys[1].easing.x1 = 2; }, /easing\.x1/);
  reject(p => { p.artboards[0]!.document.clips[0].tracks[0].keys[1].easing.y1 = 2.5; }, /easing\.y1/);
  reject(p => { p.artboards[0]!.document.clips[0].tracks[0].property = 'opacity'; }, /property/);
  reject(p => { p.artboards[0]!.document.clips[0].tracks[1].keys[0].value = -0.1; }, /keys\[0\]\.value/);
  reject(p => { p.artboards[0]!.document.clips[0].tracks.push(p.artboards[0]!.document.clips[0].tracks[0]); }, /Duplicate/);
  reject(p => { p.artboards[0]!.document.clips.push(p.artboards[0]!.document.clips[0]); }, /Duplicate ID/);
  reject(p => { p.artboards[0]!.editor.selection = ['missing']; }, /selection\[0\]/);
  reject(p => { p.artboards[0]!.editor.boneSelection = { id: 'bone-1', part: 'tip' }; }, /exclusive/);
  reject(p => { p.artboards[0]!.editor.expanded = ['node-2']; }, /existing groups/);
  reject(p => { p.artboards[0]!.editor.camera.zoom = 0; }, /camera\.zoom/);
  reject(p => { p.artboards[0]!.editor.timeline.seconds = 2.1; }, /timeline\.seconds/);
  reject(p => { p.artboards[0]!.editor.timeline.clipId = 'absent'; }, /timeline\.clipId/);
  reject(p => { p.artboards[0]!.editor.timeline.fps = 0; }, /timeline\.fps/);
  reject(p => { p.artboards[0]!.editor.timeline.speed = -1; }, /timeline\.speed/);
});

test('opacity-only and static clips do not require transform tracks or generated geometry', () => {
  const p = editable();
  p.artboards[0]!.document.clips[0].tracks = [p.artboards[0]!.document.clips[0].tracks[1]];
  assert.deepEqual(decodeProject(encodeProject(p)), p);
  p.artboards[0]!.document.clips[0].tracks = [];
  assert.deepEqual(decodeProject(encodeProject(p)), p);
  p.artboards[0]!.document.clips = []; p.artboards[0]!.editor.timeline.clipId = null; p.artboards[0]!.editor.timeline.seconds = 0;
  assert.deepEqual(decodeProject(encodeProject(p)), p);
});

test('allocator counters cannot reuse live or removed reserved generated IDs', () => {
  reject(p => { p.artboards[0]!.document.ids.nextBone = 2; }, /nextBone:.*bone-2/);
  reject(p => { p.artboards[0]!.document.ids.nextClip = 1; }, /nextClip:.*clip-1/);
  reject(p => { p.artboards[0]!.document.ids.nextNode = 9; }, /nextNode:.*edit-9/);
  reject(p => { p.artboards[0]!.document.ids.usedNodeIds = ['node-0','node-2','edit-7','edit-9']; }, /Missing reservation.*clip-0/);
  reject(p => { p.artboards[0]!.document.ids.nextNode = Number.MAX_SAFE_INTEGER + 1; }, /nextNode/);
});

test('source character, UTF-8 byte, depth, sample and metadata budgets fail before unbounded work', () => {
  assert.throws(() => decodeProject(' '.repeat(MAX_PROJECT_CHARACTERS + 1)), /characters/);
  assert.throws(() => decodeProject('\u0800'.repeat(Math.floor(MAX_PROJECT_BYTES / 3) + 1)), /UTF-8 bytes/);
  assert.throws(() => decodeProject('['.repeat(PROJECT_LIMITS.depth + 1) + ']'.repeat(PROJECT_LIMITS.depth + 1)), /nesting/);
  const p = editable(); p.artboards[0]!.source.originalSource = 'x'.repeat(PROJECT_LIMITS.originalSource);
  assert.equal(decodeProject(encodeProject(p)).artboards[0]!.source.originalSource.length, PROJECT_LIMITS.originalSource);
  p.artboards[0]!.source.originalSource += 'x';
  assert.throws(() => encodeProject(p), /originalSource:.*characters/);
  reject(p => { p.artboards[0]!.document.scene.description = 'x'.repeat(PROJECT_LIMITS.text + 1); }, /description:.*characters/);
  reject(p => { const ring = p.artboards[0]!.document.weightedBindings[0].parts[0].contours[0]; while (ring.length <= PROJECT_LIMITS.samplesPerBinding) ring.push(ring[0]); }, /1024/);
});

test('command budgets are cumulative across otherwise individually bounded paths', () => {
  const p = editable(), commands = Array.from({ length: Math.floor(PROJECT_LIMITS.commands / 2) + 1 }, () => ({ type: 'M', x: 0, y: 0 }));
  p.artboards[0]!.document.scene.root.children[0].commands = commands;
  p.artboards[0]!.document.scene.root.children[1].commands = commands;
  p.artboards[0]!.document.scene.clipPaths = [];
  for (const node of p.artboards[0]!.document.scene.root.children) node.clipPath = null;
  assert.throws(() => decodeProject(JSON.stringify(p)), /Cumulative path command budget/);
});

test('global topology work is bounded across individually valid 1024-sample bindings on separate boards', () => {
  const project = editable(), boardTemplate = structuredClone(project.artboards[0]);
  const template = boardTemplate.document.scene.root.children[0], weighted = boardTemplate.document.weightedBindings[0];
  boardTemplate.document.bindings = []; boardTemplate.document.scene.root.children = []; boardTemplate.document.weightedBindings = []; boardTemplate.editor.selection = [];
  boardTemplate.document.clips = [];
  boardTemplate.editor.timeline.clipId = null; boardTemplate.editor.timeline.seconds = 0;
  project.artboards = [];
  const ring = Array.from({ length: PROJECT_LIMITS.samplesPerBinding }, (_, i) => ({
    point: { x: Math.cos(i * 2 * Math.PI / PROJECT_LIMITS.samplesPerBinding) * 100, y: Math.sin(i * 2 * Math.PI / PROJECT_LIMITS.samplesPerBinding) * 100 },
    influences: [{ bone: 0, weight: 1 }],
  }));
  const count = Math.floor(PROJECT_LIMITS.topologyWork / (ring.length * ring.length)) + 1;
  for (let i = 0; i < count; i++) {
    const board = structuredClone(boardTemplate), nodeId = `work-${i}`;
    board.id = `artboard-${i + 1}`;
    board.document.scene.root.children.push({ ...template, id: nodeId }); board.document.ids.usedNodeIds.push(nodeId);
    board.document.weightedBindings.push({ ...weighted, nodeId, parts: [{ fill: '#f80', opacity: 1, contours: [ring] }] });
    project.artboards.push(board);
  }
  project.nextArtboard = count + 1;
  assert.throws(() => decodeProject(JSON.stringify(project)), /Cumulative quadratic topology work/);
});

test('multiple independent artboards roundtrip with board-local IDs, contexts and exact corrected weights', () => {
  const project = editable(), first = project.artboards[0];
  const second = structuredClone(first);
  second.id = 'artboard-8'; second.name = 'Second view';
  second.source.filename = 'second.svg'; second.source.originalSource = '<svg><!-- second source --></svg>';
  second.document.scene.width = 640; second.document.scene.height = 480;
  second.document.scene.viewBox = { minX: -20, minY: 15, width: 640, height: 480 };
  second.editor.camera = { x: -30, y: 45, zoom: 2 };
  second.editor.selection = []; second.editor.boneSelection = { id: 'bone-2', part: 'tip' };
  second.editor.timeline.seconds = 0.5;
  project.artboards.push(second); project.activeArtboardId = second.id; project.nextArtboard = 12;
  const encoded = encodeProject(project), restored = decodeProject(encoded);
  assert.deepEqual(restored, project);
  assert.equal(encodeProject(restored), encoded);
  assert.equal(restored.activeArtboardId, 'artboard-8');
  assert.equal(restored.nextArtboard, 12, 'reservations from deleted/undone boards survive');
  assert.equal(Object.hasOwn(restored, 'document'), false);
  assert.equal(Object.hasOwn(restored, 'editor'), false);
  assert.equal(Object.hasOwn(restored, 'source'), false);
  assert.notEqual(restored.artboards[0]!.document.scene, restored.artboards[1]!.document.scene);
  assert.deepEqual(restored.artboards[0]!.document.weightedBindings, restored.artboards[1]!.document.weightedBindings);
  assertFrozen(restored);
});

test('artboard envelope rejects empty boards, duplicate IDs, unknown active IDs, unsafe counters and compatibility aliases', () => {
  const invalid = (change: (project: JsonFixture) => void, expected: RegExp): void => {
    const project = editable(); change(project);
    assert.throws(() => decodeProject(JSON.stringify(project)), expected);
    assert.throws(() => encodeProject(project), expected);
  };
  invalid(project => { project.artboards.splice(0); }, /artboards:.*at least one/);
  invalid(project => { project.artboards.push(structuredClone(project.artboards[0])); }, /artboards\[1\]\.id:.*Duplicate/);
  invalid(project => { project.artboards[0].id = '__proto__'; }, /artboards\[0\]\.id:.*safe/);
  invalid(project => { project.artboards[0].name = ' '; }, /artboards\[0\]\.name:.*empty/);
  invalid(project => { project.activeArtboardId = 'absent'; }, /activeArtboardId:.*Unknown/);
  for (const next of [0, 1, 1.5, Number.MAX_SAFE_INTEGER + 1]) invalid(project => { project.nextArtboard = next; }, /nextArtboard:/);
  invalid(project => { project.artboards[0].id = 'artboard-9007199254740992'; project.activeArtboardId = project.artboards[0].id; project.nextArtboard = Number.MAX_SAFE_INTEGER; }, /nextArtboard:/);
  for (const key of ['source','document','editor']) invalid(project => { project[key] = project.artboards[0][key]; }, /Unknown field/);
  invalid(project => { project.artboards[0].extra = true; }, /artboards\[0\]\.extra:.*Unknown/);
  invalid(project => { const template = project.artboards[0]; project.artboards.splice(0); project.artboards.push(...Array.from({ length: PROJECT_LIMITS.artboards + 1 }, (_, i) => ({ ...template, id: `board-${i}` }))); }, /artboards:.*entries/);
});

test('board-local references cannot resolve through a different board', () => {
  const project = editable(), second = structuredClone(project.artboards[0]);
  second.id = 'artboard-2'; project.artboards.push(second); project.nextArtboard = 3;
  second.document.bindings[0].boneId = 'other-board-bone';
  project.artboards[0].document.rig.bones.push({ id: 'other-board-bone', name: 'Only in first', parentId: null, length: 10, restLocal: IDENTITY });
  project.artboards[0].document.rig.pose['other-board-bone'] = IDENTITY;
  assert.throws(() => decodeProject(JSON.stringify(project)), /artboards\[1\]\.document\.bindings\[0\]\.boneId:.*Unknown/);
  assert.throws(() => encodeProject(project), /artboards\[1\]\.document\.bindings\[0\]\.boneId:.*Unknown/);
});

test('path command, bone, reservation and source budgets are cumulative across boards', () => {
  const boards = () => {
    const project = editable(), second = structuredClone(project.artboards[0]);
    second.id = 'artboard-2'; project.artboards.push(second); project.nextArtboard = 3;
    return project;
  };
  const commands = boards();
  for (const board of commands.artboards) {
    board.document.scene.root.children[0].commands = Array.from({ length: Math.floor(PROJECT_LIMITS.commands / 2) }, () => ({ type: 'M', x: 0, y: 0 }));
  }
  assert.throws(() => decodeProject(JSON.stringify(commands)), /artboards\[1\].*Cumulative path command/);
  const bones = boards();
  for (const board of bones.artboards) for (let i = 0; i < Math.floor(PROJECT_LIMITS.bones / 2); i++) {
    const id = `extra-${i}`;
    board.document.rig.bones.push({ id, name: id, parentId: null, length: 10, restLocal: IDENTITY });
    board.document.rig.pose[id] = IDENTITY;
  }
  assert.throws(() => decodeProject(JSON.stringify(bones)), /artboards\[1\].*Cumulative bone/);
  const reservations = boards();
  for (const board of reservations.artboards) for (let i = 0; i < Math.floor(PROJECT_LIMITS.reservations / 2); i++) board.document.ids.usedNodeIds.push(`removed-${i}`);
  assert.throws(() => decodeProject(JSON.stringify(reservations)), /artboards\[1\].*Cumulative ID reservation/);
  const sources = boards();
  for (const board of sources.artboards) board.source.originalSource = 'x'.repeat(Math.floor(PROJECT_LIMITS.originalSource / 2) + 1);
  assert.throws(() => decodeProject(JSON.stringify(sources)), /artboards\[1\].*Cumulative original source character/);
});

interface LegacyFixture {
  format: unknown; version: number; name: string;
  source: JsonArtboard['source']; document: JsonArtboard['document']; editor: JsonArtboard['editor'];
}
function legacyFixture() {
  const project = editable(), board = project.artboards[0];
  for (const binding of board.document.weightedBindings) {
    delete binding.automatic;
    for (const part of binding.parts) delete part.layer;
  }
  return { format: project.format, version: 1, name: project.name, source: board.source, document: board.document, editor: board.editor };
}

test('strict validated v1 migration preserves authored data and encodes only the canonical v2 envelope', () => {
  const legacy = legacyFixture(), before = JSON.stringify(legacy), migrated = decodeProject(before);
  assert.equal(JSON.stringify(legacy), before);
  assert.equal(migrated.version, 2);
  assert.equal(migrated.activeArtboardId, 'artboard-1');
  assert.equal(migrated.nextArtboard, 2);
  const authored = JSON.parse(before) as typeof legacy;
  assert.deepEqual(migrated.artboards, [{ id: 'artboard-1', name: authored.name, source: authored.source, document: authored.document, editor: authored.editor }]);
  assert.equal(Object.hasOwn(migrated.artboards[0]!.document.weightedBindings[0]!, 'automatic'), false);
  assert.equal(Object.hasOwn(migrated, 'document'), false);
  assertFrozen(migrated);
  assert.deepEqual(decodeProject(encodeProject(migrated)), migrated);
  assert.throws(() => encodeProject(legacy as unknown as ProjectFile), /\$\.version:/);
});

test('v1 migration rejects invalid old scenes, references, weights, counters and unknown fields before migration', () => {
  const invalid = (change: (project: LegacyFixture) => void, expected: RegExp): void => {
    const legacy = legacyFixture(); change(legacy);
    assert.throws(() => decodeProject(JSON.stringify(legacy)), expected);
  };
  invalid(project => { project.document.scene.root.paint.fill = 'url(https://evil.example/x)'; }, /paint\.fill/);
  invalid(project => { project.document.rig.bones[0].parentId = 'bone-2'; }, /parentId:.*cycle/);
  invalid(project => { project.document.rig.pose.ghost = IDENTITY; }, /pose\.ghost:.*Unknown/);
  invalid(project => { project.document.bindings[0].boneId = 'missing'; }, /boneId:.*Unknown/);
  invalid(project => { project.document.weightedBindings[0].parts[0].contours[0][0].influences = [{ bone: 0, weight: 0.5 }]; }, /influences/);
  invalid(project => { project.document.ids.nextNode = 9; }, /nextNode:/);
  invalid(project => { project.document.scene.root.extra = true; }, /Unknown field/);
  invalid(project => { project.document.weightedBindings[0].automatic = { preset: 'balanced', bones: [] }; }, /automatic:.*Unknown field/);
  invalid(project => { (project.document.rig.bones[0] as Record<string, unknown>).influence = { range: 5, softness: 0.5 }; }, /influence:.*Unknown field|Unknown field/);
  invalid(project => { (project.document.weightedBindings[0] as Record<string, unknown>).manual = ['0:0:0']; }, /manual:.*Unknown field|Unknown field/);
  const mixed = { ...legacyFixture(), artboards: fixture().artboards };
  assert.throws(() => decodeProject(JSON.stringify(mixed)), /artboards:.*Unknown field/);
});

test('automatic weight settings roundtrip independently of corrected samples and old bindings stay property-free', () => {
  for (const preset of ['tight','balanced','smooth'] as const) {
    const project = editable(), binding = project.artboards[0].document.weightedBindings[0];
    const parts = structuredClone(binding.parts);
    binding.automatic = { preset, bones: [{ boneId: 'bone-2', range: 24.5, softness: 0 }, { boneId: 'bone-1', range: PROJECT_LIMITS.coordinate, softness: 1 }] };
    const restored = decodeProject(encodeProject(project)).artboards[0]!.document.weightedBindings[0]!;
    assert.deepEqual(restored.automatic, binding.automatic);
    assert.deepEqual(restored.parts, parts);
    assertFrozen(restored.automatic);
  }
  const project = editable(), binding = project.artboards[0].document.weightedBindings[0];
  delete binding.automatic;
  const restored = decodeProject(encodeProject(project)).artboards[0]!.document.weightedBindings[0]!;
  assert.equal(Object.hasOwn(restored, 'automatic'), false);
  assert.deepEqual(restored.parts, binding.parts);
});

test('automatic weight settings reject unsafe ranges, softness, unknown palettes, duplicates and extra fields', () => {
  const valid = { preset: 'balanced', bones: [{ boneId: 'bone-1', range: 40, softness: 0.5 }] };
  const cases = [
    { ...valid, preset: 'smoother' }, { ...valid, extra: true }, { preset: 'tight' }, null,
    ...[0, -1, PROJECT_LIMITS.coordinate + 1, Infinity, NaN, '40'].map(range => ({ ...valid, bones: [{ ...valid.bones[0], range }] })),
    ...[-0.1, 1.1, Infinity, NaN, '0.5'].map(softness => ({ ...valid, bones: [{ ...valid.bones[0], softness }] })),
    { ...valid, bones: [{ ...valid.bones[0], boneId: 'absent' }] },
    { ...valid, bones: [valid.bones[0], valid.bones[0]] },
    { ...valid, bones: [{ ...valid.bones[0], extra: true }] },
  ];
  for (const automatic of cases) {
    const project = editable(); project.artboards[0].document.weightedBindings[0].automatic = automatic;
    assert.throws(() => decodeProject(JSON.stringify(project)), /automatic/);
    assert.throws(() => encodeProject(project), /automatic/);
  }
});

test('automatic settings may reference only the binding palette, not merely a known rig bone', () => {
  const project = editable(), board = project.artboards[0];
  board.document.rig.bones.push({ id: 'outside-palette', name: 'Other bone', parentId: null, length: 10, restLocal: IDENTITY });
  board.document.rig.pose['outside-palette'] = IDENTITY;
  board.document.weightedBindings[0].automatic = { preset: 'tight', bones: [{ boneId: 'outside-palette', range: 20, softness: 0.5 }] };
  assert.throws(() => decodeProject(JSON.stringify(project)), /automatic\.bones\[0\]\.boneId:.*Unknown/);
  assert.throws(() => encodeProject(project), /automatic\.bones\[0\]\.boneId:.*Unknown/);
});

test('bone influence, manual corrections and automatic blend roundtrip and reject invalid values', () => {
  const project = editable(), document = project.artboards[0].document, binding = document.weightedBindings[0];
  document.rig.bones[0].influence = { range: 12.5, softness: 0.3 };
  binding.manual = ['0:0:0', '0:0:1'];
  binding.automatic = { preset: 'smooth', blend: 0.8, bones: [{ boneId: binding.boneIds[0], range: 20, softness: 0.5 }] };
  const restored = decodeProject(encodeProject(project)).artboards[0]!.document;
  assert.deepEqual(restored.rig.bones[0]!.influence, { range: 12.5, softness: 0.3 });
  assert.deepEqual(restored.weightedBindings[0]!.manual, ['0:0:0', '0:0:1']);
  assert.equal(restored.weightedBindings[0]!.automatic!.blend, 0.8);
  for (const [change, expected] of [
    [(p: typeof project) => { p.artboards[0].document.rig.bones[0].influence = { range: 0, softness: 0.3 }; }, /influence\.range/],
    [(p: typeof project) => { p.artboards[0].document.rig.bones[0].influence = { range: 5, softness: 2 }; }, /influence\.softness/],
    [(p: typeof project) => { p.artboards[0].document.weightedBindings[0].manual = ['9:0:0']; }, /manual\[0\]/],
    [(p: typeof project) => { p.artboards[0].document.weightedBindings[0].manual = ['0:0:0', '0:0:0']; }, /manual\[1\]/],
    [(p: typeof project) => { p.artboards[0].document.weightedBindings[0].automatic.blend = -1; }, /blend/],
  ] as const) {
    const copy = structuredClone(project); change(copy);
    assert.throws(() => decodeProject(JSON.stringify(copy)), expected);
  }
});

test('v2 static local gradients roundtrip with exact stops, units, transforms and rigid bindings', () => {
  const project = editable(), board = project.artboards[0], scene = board.document.scene;
  scene.linearGradients = [{
    id: 'gradient-0', sourceId: 'original-gradient', units: 'userSpaceOnUse', transform: [1, .2, -.1, 1, 4, 8],
    x1: { value: 10, unit: 'number' }, y1: { value: 20, unit: 'number' },
    x2: { value: 100, unit: 'number' }, y2: { value: 75, unit: 'percent' },
    stops: [{ offset: 0, color: '#f80', opacity: .2 }, { offset: .4, color: 'rgba(20, 40, 60, .5)', opacity: .7 }, { offset: 1, color: 'rebeccapurple', opacity: 1 }],
  }];
  scene.root.children[1].paint.fill = 'url(#gradient-0)';
  scene.root.children[1].paint.stroke = 'url(#gradient-0)';
  board.document.ids.usedNodeIds.push('gradient-0');
  const restored = decodeProject(encodeProject(project));
  assert.deepEqual(restored, project);
  assertFrozen(restored);
  const restoredBoard = restored.artboards[0]!;
  const frame = evaluateRigid(restoredBoard.document.scene, restoredBoard.document.rig, new Map(restoredBoard.document.bindings.map(binding => [binding.nodeId, binding])), 'pose');
  assert.equal(frame.world('edit-7').length,6);
  const gradientPath = { ...restoredBoard.document.scene.root.children[1]!, clipPath: null };
  assert.equal(gradientPath.kind, 'path');
  if (gradientPath.kind !== 'path') throw new Error('Expected the rigid path fixture');
  const weighted = createWeightedBinding(gradientPath, IDENTITY, restoredBoard.document.rig, 8, restoredBoard.document.scene);
  assert.ok(weighted.parts.every(part => part.gradient?.id === 'gradient-0'));
  const legacy = { format: project.format, version: 1, name: project.name, source: board.source, document: board.document, editor: board.editor };
  assert.throws(() => decodeProject(JSON.stringify(legacy)), /linearGradients:.*Unknown field/);
});

test('gradient codec rejects unsafe resources, noncanonical refs, malformed stops and weighted claims', () => {
  const base = editable(), board = base.artboards[0], scene = board.document.scene;
  scene.linearGradients = [{
    id: 'gradient-0', sourceId: 'safe-source', units: 'objectBoundingBox', transform: [1, 0, 0, 1, 0, 0],
    x1: { value: 0, unit: 'number' }, y1: { value: 0, unit: 'number' }, x2: { value: 100, unit: 'percent' }, y2: { value: 0, unit: 'number' },
    stops: [{ offset: 0, color: 'red', opacity: 1 }, { offset: 1, color: 'blue', opacity: .5 }],
  }];
  board.document.ids.usedNodeIds.push('gradient-0');
  scene.root.children[1].paint.fill = 'url(#gradient-0)';
  const invalid = (change: (project: typeof base) => void, expected: RegExp): void => {
    const project = structuredClone(base); change(project);
    assert.throws(() => decodeProject(JSON.stringify(project)), expected);
    assert.throws(() => encodeProject(project), expected);
  };
  for (const reference of ['url(#missing)', 'url(other.svg#gradient-0)', 'url(data:image/svg+xml,x)', 'url(#gradient-0) red', 'url("#gradient-0")']) {
    invalid(p => { p.artboards[0].document.scene.root.children[1].paint.fill = reference; }, /paint\.fill/);
  }
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].href = '#other'; }, /href:.*Unknown/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].id = 'node-0'; }, /Duplicate ID/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].sourceId = 'unsafe)'; }, /sourceId/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].units = 'viewport'; }, /units/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].x1.unit = 'px'; }, /x1\.unit/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].x1.value = '10'; }, /x1\.value/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].transform = [1, 0]; }, /transform/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].stops = []; }, /stops/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].stops[0].offset = .9; p.artboards[0].document.scene.linearGradients[0].stops[1].offset = .5; }, /offset/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].stops[0].color = 'url(https://evil.example/x)'; }, /color/);
  invalid(p => { p.artboards[0].document.scene.linearGradients[0].stops[0].opacity = 2; }, /opacity/);
  invalid(p => { p.artboards[0].document.scene.root.children[0].paint.fill = 'url(#gradient-0)'; }, /gradient:.*material metadata/);
  invalid(p => { p.artboards[0].document.ids.usedNodeIds = p.artboards[0].document.ids.usedNodeIds.filter((id: string) => id !== 'gradient-0'); }, /usedNodeIds/);
});

test('v2 material gradients validate references, bounded frames, immutable definitions and layer overlap without repairing saved samples', () => {
  const base = editable(), board = base.artboards[0], document = board.document;
  document.scene.linearGradients = [{
    id: 'material', sourceId: 'source-material', units: 'objectBoundingBox', transform: [1,.2,-.1,1,0,0],
    x1: { value: 0, unit: 'percent' }, y1: { value: 0, unit: 'percent' },
    x2: { value: 100, unit: 'percent' }, y2: { value: 100, unit: 'percent' },
    stops: [{ offset: 0, color: '#f00', opacity: .25 }, { offset: 1, color: 'rgba(0,0,255,.5)', opacity: .75 }],
  }];
  const leaf = document.scene.root.children[0];
  leaf.paint.fill = leaf.paint.stroke = 'url(#material)';
  leaf.paint.strokeWidth = 6; leaf.paint.dashArray = [];
  document.ids.usedNodeIds.push('material');
  document.weightedBindings = [{ ...createWeightedBinding(leaf,IDENTITY,document.rig,4,document.scene), manual: ['0:0:0'] }];
  assert.deepEqual(document.weightedBindings[0].parts.map((part: {layer:string}) => part.layer),['fill','stroke']);
  const copy = decodeProject(encodeProject(base));
  const resized = structuredClone(base), resizedDocument = resized.artboards[0].document;
  resizedDocument.scene.linearGradients[0].units = 'userSpaceOnUse';
  resizedDocument.weightedBindings = [createWeightedBinding(resizedDocument.scene.root.children[0],IDENTITY,resizedDocument.rig,4,resizedDocument.scene)];
  const captured = resizedDocument.weightedBindings[0].parts.map((part: {gradient:unknown}) => part.gradient);
  resizedDocument.scene.width *= 2; resizedDocument.scene.height *= 2;
  resizedDocument.scene.viewBox.width *= 2; resizedDocument.scene.viewBox.height *= 2;
  assert.deepEqual(decodeProject(encodeProject(resized)).artboards[0]!.document.weightedBindings[0]!.parts.map(part => part.gradient),captured,
    'userSpace percentages retain their original bind-time viewport after an extent-only artboard resize');
  assert.deepEqual(copy,base); assertFrozen(copy);
  const invalid = (change: (p: typeof base) => void, expected: RegExp): void => {
    const project = structuredClone(base); change(project);
    assert.throws(() => decodeProject(JSON.stringify(project)),expected);
    assert.throws(() => encodeProject(project),expected);
  };
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.id = 'missing'; }, /gradient\.id:.*Unknown/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.href = 'https://evil.example/'; }, /href:.*Unknown/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].fill = 'url(other.svg#material)'; }, /fill:/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.transform[0] = 1e10; }, /gradient\.transform/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.stops[0].color = 'url(#material)'; }, /color:/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.stops[0].offset = .9; p.artboards[0].document.weightedBindings[0].parts[0].gradient.stops[1].offset = .5; }, /offset:/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.stops[0].opacity = 2; }, /opacity:/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.stops[0].color = 'green'; }, /normalized scene definition/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].gradient.x2 = 2; }, /normalized scene definition/);
  invalid(p => { delete p.artboards[0].document.weightedBindings[0].parts[0].gradient; }, /fill:.*safe solid/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[0].layer = 'overlay'; }, /layer:/);
  invalid(p => { p.artboards[0].document.weightedBindings[0].parts[1].layer = 'fill'; }, /overlap/);
  const old = legacyFixture();
  old.document.weightedBindings[0].parts[0].layer = 'fill';
  assert.throws(() => decodeProject(JSON.stringify(old)), /layer:.*Unknown field/);
  delete old.document.weightedBindings[0].parts[0].layer;
  (old.document.weightedBindings[0].parts[0] as unknown as Record<string,unknown>).gradient = { id: 'material' };
  assert.throws(() => decodeProject(JSON.stringify(old)), /gradient:.*Unknown field/);
});
