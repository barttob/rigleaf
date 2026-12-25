import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { armAssetJson, armProject } from '../scripts/arm-asset.ts';
import { car } from './component-fixture.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../src/project/types.ts';
import { createRigIk, setRigIk } from '../src/rig/authoring.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, RUNTIME_FORMAT, RUNTIME_VERSION } from '../src/runtime/asset.ts';
import { compileSchema } from './schema-validate.ts';

type Json = Record<string, any>;
const load = (name: string): Json => JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), 'utf8'));
const projectSchema = load('rigleaf-project'), runtimeSchema = load('rigleaf-runtime');
const validateProject = compileSchema(projectSchema), validateRuntime = compileSchema(runtimeSchema);

function eventAssetJson(): string {
  const project = armProject(), board = project.artboards[0]!, clip = board.document.clips[0]!;
  const events = [{ time: 0, name: 'Begin' }, { time: 1, name: 'Contact' }, { time: 1, name: 'Sound' }, { time: 2, name: 'End' }];
  return encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document, clips: [{ ...clip, events }, ...board.document.clips.slice(1)] } }] }));
}
/** The arm project re-expressed in the released single-artboard v1 shape (no gradients or v2 authoring metadata). */
function legacyArm(): Json {
  const board = JSON.parse(encodeProject(armProject())).artboards[0], doc = board.document;
  delete doc.scene.linearGradients;
  for (const node of doc.scene.root.children) if (String(node.paint.fill).startsWith('url(')) node.paint.fill = '#d9825b';
  for (const bone of doc.rig.bones) delete bone.influence;
  for (const binding of doc.weightedBindings) {
    delete binding.automatic; delete binding.manual;
    for (const part of binding.parts) { delete part.layer; delete part.gradient; }
  }
  return { format: PROJECT_FORMAT, version: 1, name: 'Weighted arm', source: board.source, document: doc, editor: board.editor };
}
function mutate(source: string, change: (doc: Json) => void): Json {
  const doc = JSON.parse(source);
  change(doc);
  return doc;
}

test('schemas pin the codec format/version constants', () => {
  assert.deepEqual(projectSchema.$defs.projectV2.properties.format, { const: PROJECT_FORMAT });
  assert.deepEqual(projectSchema.$defs.projectV2.properties.version, { const: PROJECT_VERSION });
  assert.deepEqual(runtimeSchema.$defs.assetV3.properties.format, { const: RUNTIME_FORMAT });
  assert.deepEqual(runtimeSchema.$defs.assetV3.properties.version, { const: RUNTIME_VERSION });
});

test('documents produced by the codec validate against the published schemas', () => {
  assert.deepEqual(validateProject(JSON.parse(encodeProject(armProject()))), []);
  const v1 = JSON.parse(armAssetJson());
  assert.equal(v1.version, 1);
  assert.deepEqual(validateRuntime(v1), []);
  const v2 = JSON.parse(eventAssetJson());
  assert.equal(v2.version, 2);
  assert.equal(v2.artboards[0].clips[0].events.length, 4);
  assert.deepEqual(validateRuntime(v2), []);
  const legacy = legacyArm();
  assert.equal(decodeProject(JSON.stringify(legacy)).artboards.length, 1);
  assert.deepEqual(validateProject(legacy), []);
});

test('player assets with hand-painted weights validate against the published schema', () => {
  const project = armProject(), board = project.artboards[0]!;
  const weightedBindings = board.document.weightedBindings.map(binding => ({ ...binding, manual: ['0:0:1'] }));
  const asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document, weightedBindings } }] })));
  assert.deepEqual(asset.artboards[0].weightedBindings[0].manual, ['0:0:1']);
  assert.deepEqual(validateRuntime(asset), []);
});

test('IK validates in project files and only in version 3 player assets', () => {
  const project = armProject(), board = project.artboards[0]!, rig = createRigIk(board.document.rig, 'bone-2', 'bone-3');
  const clips = [{ id: 'clip-1', name: 'Blend', duration: 1, tracks: [{ target: 'bone' as const, id: 'bone-2', property: 'ikMix' as const,
    keys: [{ time: 0, value: 0 }, { time: 1, value: 1 }] }] }];
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, rig: setRigIk(rig, 'bone-2', { targetId: 'bone-3', bend: 1, mix: 0.5 }), clips, ids: { ...board.document.ids, nextBone: 4 } } }] };
  const file = JSON.parse(encodeProject(authored)), asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(authored)));
  assert.equal(asset.version, 3);
  for (const [doc, bones, validate, decode] of [
    [file, file.artboards[0].document.rig.bones, validateProject, decodeProject], [asset, asset.artboards[0].rig.bones, validateRuntime, decodeRuntimeAsset],
  ] as const) {
    const bone = bones.find((item: Json) => item.ik);
    assert.equal(bone.ik.targetId, 'bone-3');
    assert.deepEqual(validate(doc), []);
    decode(JSON.stringify(doc));
    for (const ik of [{ ...bone.ik, bend: 0 }, { ...bone.ik, mix: 1.5 }, { ...bone.ik, blend: 1 }, { bend: 1 }]) {
      const valid = bone.ik; bone.ik = ik;
      assert.ok(validate(doc).length);
      assert.throws(() => decode(JSON.stringify(doc)), /bones\[1\]\.ik/);
      bone.ik = valid;
    }
    const track = (doc === file ? file.artboards[0].document : asset.artboards[0]).clips[0].tracks[0];
    track.keys[1].value = 2;
    assert.ok(validate(doc).length);
    assert.throws(() => decode(JSON.stringify(doc)), /tracks\[0\]\.keys\[1\]\.value/);
    track.keys[1].value = 1; track.id = 'bone-1';
    assert.throws(() => decode(JSON.stringify(doc)), /no IK to blend/);
    track.id = 'bone-2';
  }
  asset.version = 2;
  assert.ok(validateRuntime(asset).length);
  assert.throws(() => decodeRuntimeAsset(JSON.stringify(asset)), /bones\[1\]\.ik: IK requires runtime version 3/);
});

test('color and draw-order tracks validate alike in schemas and codecs, and need a version 3 player asset', () => {
  const project = armProject(), board = project.artboards[0]!;
  const tracks = [
    { target: 'artwork' as const, id: 'node-1', property: 'fill' as const, keys: [{ time: 0, value: 0 }, { time: 1, value: 0xffffff }] },
    { target: 'artwork' as const, id: 'node-2', property: 'order' as const, keys: [{ time: 0, value: -2, easing: 'stepped' as const }] },
  ];
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, clips: [{ id: 'clip-1', name: 'Look', duration: 2, tracks }] } }] };
  const file = JSON.parse(encodeProject(authored)), asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(authored)));
  assert.equal(asset.version, 3);
  for (const [doc, clip, validate, decode] of [
    [file, file.artboards[0].document.clips[0], validateProject, decodeProject], [asset, asset.artboards[0].clips[0], validateRuntime, decodeRuntimeAsset],
  ] as const) {
    assert.deepEqual(validate(doc), []);
    decode(JSON.stringify(doc));
    const valid = clip.tracks;
    for (const [track, message] of [
      [{ ...valid[0], keys: [{ time: 0, value: 0x1000000 }] }, /keys\[0\]\.value: Colors/], [{ ...valid[0], keys: [{ time: 0, value: 1.5 }] }, /keys\[0\]\.value: Colors/],
      [{ ...valid[1], keys: [{ time: 0, value: 0.5, easing: 'stepped' }] }, /keys\[0\]\.value: Draw order/], [{ ...valid[1], keys: [{ time: 0, value: 1 }] }, /stepped easing/],
      [{ ...valid[1], target: 'bone', id: 'bone-1' }, /property/],
    ] as const) {
      clip.tracks = [track];
      assert.ok(validate(doc).length, JSON.stringify(track));
      assert.throws(() => decode(JSON.stringify(doc)), message);
    }
    clip.tracks = [{ ...valid[0], id: 'node-2' }];
    assert.throws(() => decode(JSON.stringify(doc)), /no solid fill color/, 'The hand is painted with a gradient');
    clip.tracks = valid;
  }
  asset.version = 2;
  assert.throws(() => decodeRuntimeAsset(JSON.stringify(asset)), /tracks\[0\]\.property: This channel requires runtime version 3/);
});

test('shape keys validate alike in schemas and codecs', () => {
  const project = armProject(), board = project.artboards[0]!, { scene } = board.document;
  const commands = [{ type: 'M' as const, x: 0, y: 0 }, { type: 'L' as const, x: 9, y: 0 }, { type: 'L' as const, x: 9, y: 9 }];
  const children = scene.root.children.map(node => node.id === 'node-3' && node.kind === 'path' ? { ...node, commands, shapes: [{ id: 's1', name: 'Wide', commands }] } : node);
  const track = { target: 'artwork' as const, id: 'node-3', property: 'shape:s1' as const, keys: [{ time: 0, value: 0 }, { time: 1, value: 1 }] };
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, scene: { ...scene, root: { ...scene.root, children } },
    clips: [{ id: 'clip-1', name: 'Look', duration: 2, tracks: [track] }] } }] };
  const file = JSON.parse(encodeProject(authored)), asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(authored)));
  for (const [doc, content, validate, decode] of [
    [file, file.artboards[0].document, validateProject, decodeProject], [asset, asset.artboards[0], validateRuntime, decodeRuntimeAsset],
  ] as const) {
    assert.deepEqual(validate(doc), []);
    decode(JSON.stringify(doc));
    const node = content.scene.root.children.find((child: Json) => child.id === 'node-3'), valid = node.shapes;
    for (const shapes of [[], [{ id: 's1', commands }], [{ ...valid[0], name: ' ' }], [{ ...valid[0], extra: 1 }], Array.from({ length: 33 }, (_, i) => ({ ...valid[0], id: `s${i}` }))]) {
      node.shapes = shapes;
      assert.ok(validate(doc).length, JSON.stringify(shapes).slice(0, 80));
      assert.throws(() => decode(JSON.stringify(doc)), /shapes/);
    }
    // Only the codecs can compare outlines and IDs.
    for (const shapes of [[valid[0], valid[0]], [{ ...valid[0], commands: commands.slice(0, 2) }]]) {
      node.shapes = shapes;
      assert.throws(() => decode(JSON.stringify(doc)), /shapes/);
    }
    node.shapes = valid;
    content.clips[0].tracks = [{ ...track, keys: [{ time: 0, value: 1.5 }] }];
    assert.ok(validate(doc).length);
    assert.throws(() => decode(JSON.stringify(doc)), /Shape key must be within/);
    content.clips[0].tracks = [track];
  }
});

test('placed artboards validate alike in schemas and codecs', () => {
  const file = car(), project = JSON.parse(encodeProject(file)), runtime = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(file)));
  for (const [doc, content, validate, decode] of [[project, project.artboards[1].document, validateProject, decodeProject], [runtime, runtime.artboards[1], validateRuntime, decodeRuntimeAsset]] as const) {
    assert.deepEqual(validate(doc), []);
    const node = content.scene.root.children[0], valid = node.component;
    for (const patch of [{ speed: 0 }, { speed: 101 }, { start: -1 }, { loop: 1 }, { clip: 3 }, { extra: 1 }, { states: {} }, { states: { links: [{ from: 'a' }] } }]) {
      node.component = { ...valid, ...patch };
      assert.ok(validate(doc).length, JSON.stringify(patch));
      assert.throws(() => decode(JSON.stringify(doc)), /component/);
    }
    node.component = valid;
  }
});

test('state machines validate alike in schemas and codecs', () => {
  const project = armProject(), board = project.artboards[0]!;
  const stateMachine = { initial: 'A', inputs: [{ name: 'go', kind: 'trigger' as const }, { name: 'on', kind: 'toggle' as const, value: true }],
    states: [{ name: 'A', clip: 'clip-1', loop: true }, { name: 'B', clip: null, loop: false }],
    transitions: [{ from: null, to: 'B', when: { kind: 'trigger' as const, input: 'go' }, duration: 0 }, { from: 'A', to: 'B', when: { kind: 'toggle' as const, input: 'on', value: false }, duration: 1 },
      { from: 'B', to: 'A', when: { kind: 'end' as const }, duration: 60 }],
    layers: [{ name: 'Face', initial: 'Off', states: [{ name: 'Off', clip: null, loop: true }], transitions: [] }],
    pointers: [{ node: 'node-3', on: 'enter' as const, send: { kind: 'toggle' as const, input: 'on', value: 'flip' as const } }, { node: null, on: 'click' as const, send: { kind: 'trigger' as const, input: 'go' } }] };
  const authored = { ...project, artboards: [{ ...board, document: { ...board.document, stateMachine } }] };
  const file = JSON.parse(encodeProject(authored)), asset = JSON.parse(encodeRuntimeAsset(compileRuntimeAsset(authored)));
  for (const [doc, content, validate, decode] of [
    [file, file.artboards[0].document, validateProject, decodeProject], [asset, asset.artboards[0], validateRuntime, decodeRuntimeAsset],
  ] as const) {
    assert.deepEqual(validate(doc), []);
    decode(JSON.stringify(doc));
    for (const change of [{ states: [] }, { extra: 1 }, { inputs: [{ name: 'go', kind: 'trigger', value: true }] }, { states: [{ name: ' ', clip: null, loop: true }] },
      { transitions: [{ ...stateMachine.transitions[0], duration: 61 }] }, { layers: [{ ...stateMachine.layers[0], inputs: [] }] }, { layers: [{ ...stateMachine.layers[0], states: [] }] }, { pointers: [{ ...stateMachine.pointers[0], on: 'hover' }] },
      { pointers: [{ ...stateMachine.pointers[1], send: { kind: 'trigger', input: 'go', value: true } }] }, { pointers: [{ ...stateMachine.pointers[0], send: { kind: 'toggle', input: 'on', value: 'off' } }] }, { transitions: [{ ...stateMachine.transitions[0], when: { kind: 'end', input: 'go' } }] }]) {
      content.stateMachine = { ...stateMachine, ...change };
      assert.ok(validate(doc).length, JSON.stringify(change));
      assert.throws(() => decode(JSON.stringify(doc)), /stateMachine/);
    }
    content.stateMachine = stateMachine;
  }
  asset.version = 2;
  assert.ok(validateRuntime(asset).length);
});

test('both schemas and codecs restrict pivots to bounded artwork rotation and scale centers', () => {
  const project = JSON.parse(encodeProject(armProject())), runtime = JSON.parse(armAssetJson());
  for (const [file, doc, validate, decode] of [
    [project, project.artboards[0].document, validateProject, decodeProject],
    [runtime, runtime.artboards[0], validateRuntime, decodeRuntimeAsset],
  ] as const) {
    const tracks = doc.clips[0].tracks, pivot = { x: -1_000_000_000, y: 1_000_000_000 };
    const rotation = { ...tracks[1], property: 'rotation', pivot };
    tracks.push(rotation);
    assert.deepEqual(validate(file), []);
    decode(JSON.stringify(file));
    for (const invalid of [
      { ...tracks[0], pivot }, { ...tracks[1], pivot }, { ...rotation, property: 'x' },
      { ...rotation, pivot: { x: 0 } }, { ...rotation, pivot: { ...pivot, z: 0 } },
      { ...rotation, pivot: { ...pivot, y: 1_000_000_001 } },
    ]) {
      doc.clips[0].tracks = [invalid];
      assert.ok(validate(file).length);
      assert.throws(() => decode(JSON.stringify(file)), /tracks\[0\]\.pivot/);
    }
  }
});

test('invalid projects fail both the schema and the codec', () => {
  const source = encodeProject(armProject());
  const cases: [string, Json, RegExp][] = [
    ['wrong format', mutate(source, doc => { doc.format = RUNTIME_FORMAT; }), /\$\.format: expected "rigleaf-project"/],
    ['unsupported version', mutate(source, doc => { doc.version = 3; }), /\$\.version: expected 2/],
    ['missing scene', mutate(source, doc => { delete doc.artboards[0].document.scene; }), /document\.scene: missing required property/],
    ['bad matrix length', mutate(source, doc => { doc.artboards[0].document.scene.root.transform = [1, 0, 0, 1, 0]; }), /root\.transform: fewer than 6 items/],
    ['unknown easing', mutate(source, doc => { doc.artboards[0].document.clips[0].tracks[0].keys[0].easing = 'bounce'; }), /keys\[0\]\.easing/],
    ['editor history field', mutate(source, doc => { doc.artboards[0].editor.history = []; }), /editor\.history: unknown property/],
    ['opacity key out of range', mutate(source, doc => { doc.artboards[0].document.clips[0].tracks[1].keys[0].value = 2; }), /tracks\[1\]/],
    ['v1 with gradients', { ...legacyArm(), document: { ...legacyArm().document, scene: { ...legacyArm().document.scene, linearGradients: [] } } }, /scene\.linearGradients: unknown property/],
  ];
  for (const [label, doc, message] of cases) {
    const errors = validateProject(doc);
    assert.ok(errors.length, `${label}: schema accepted it`);
    assert.match(errors.join('\n'), message, label);
    assert.throws(() => decodeProject(JSON.stringify(doc)), `${label}: codec accepted it`);
  }
});

test('invalid runtime assets fail both the schema and the decoder', () => {
  const v1 = armAssetJson(), v2 = eventAssetJson();
  const cases: [string, Json, RegExp][] = [
    ['wrong format', mutate(v1, doc => { doc.format = PROJECT_FORMAT; }), /\$\.format: expected "rigleaf-runtime"/],
    ['unsupported version', mutate(v1, doc => { doc.version = 4; }), /\$\.version: expected [123]/],
    ['missing scene', mutate(v1, doc => { delete doc.artboards[0].scene; }), /artboards\[0\]\.scene: missing required property/],
    ['bad matrix length', mutate(v1, doc => { doc.artboards[0].bindings[0].inverseBind.push(0); }), /inverseBind: more than 6 items/],
    ['unknown easing', mutate(v2, doc => { doc.artboards[0].clips[0].tracks[0].keys[0].easing = { kind: 'bounce', x1: 0, y1: 0, x2: 1, y2: 1 }; }), /keys\[0\]\.easing: matches no oneOf branch/],
    ['events in version 1', mutate(v2, doc => { doc.version = 1; }), /\$: matches no oneOf branch/],
    ['editor-only scene title', mutate(v1, doc => { doc.artboards[0].scene.title = ''; }), /scene\.title: unknown property/],
    ['authoring metadata', mutate(v1, doc => { doc.artboards[0].weightedBindings[0].warnings = []; }), /warnings: unknown property/],
  ];
  for (const [label, doc, message] of cases) {
    const errors = validateRuntime(doc);
    assert.ok(errors.length, `${label}: schema accepted it`);
    assert.match(errors.join('\n'), message, label);
    assert.throws(() => decodeRuntimeAsset(JSON.stringify(doc)), `${label}: decoder accepted it`);
  }
  // Pin the version 1 branch's reason: events, not some unrelated field.
  const v1Only = compileSchema({ ...runtimeSchema, oneOf: [{ $ref: '#/$defs/assetV1' }] });
  assert.match(v1Only(mutate(v2, doc => { doc.version = 1; })).join('\n'), /clips\[0\]\.events: unknown property/);
});

test('the validator rejects unsupported keywords and dangling references instead of ignoring them', () => {
  const draft = 'https://json-schema.org/draft/2020-12/schema';
  assert.throws(() => compileSchema({ $schema: draft, type: 'string', format: 'email' }), /unsupported keyword format/);
  assert.throws(() => compileSchema({ $schema: draft, properties: { a: { oneOf: [{ type: 'number', multipleOf: 2 }] } } }), /unsupported keyword multipleOf/);
  assert.throws(() => compileSchema({ $schema: draft, $ref: '#/$defs/missing' }), /unresolvable \$ref/);
  const ambiguous = compileSchema({ $schema: draft, oneOf: [{ type: 'number' }, { type: 'integer' }] });
  assert.match(ambiguous(1).join(), /matches 2 oneOf branches/);
  assert.deepEqual(ambiguous(1.5), []);
  const prefixed = compileSchema({ $schema: draft, type: 'array', prefixItems: [{ const: 'M' }], items: { enum: ['L', 'Z'] } });
  assert.deepEqual(prefixed(['M', 'L', 'Z']), []);
  assert.ok(prefixed(['L', 'M']).length === 2);
});
