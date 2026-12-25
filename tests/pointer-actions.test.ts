import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import type { PointerAction, StateMachine } from '../src/animation/state-machine.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';

const click = (node: string | null, input = 'go'): PointerAction => ({ node, on: 'click', send: { kind: 'trigger', input } });
const machine = (...pointers: readonly PointerAction[]): StateMachine => ({ initial: 'A', inputs: [{ name: 'go', kind: 'trigger' }, { name: 'lit', kind: 'toggle', value: false }],
  states: [{ name: 'A', clip: null, loop: true }], transitions: [], pointers });
function open(): ArtworkDocument {
  const doc = ArtworkDocument.fromProject(armProject().artboards[0]!);
  doc.setMode('setup');
  return doc;
}

test('pointer actions survive files and must name a layer and an input that exist', () => {
  const doc = open(), file = armProject(), all = machine(click('node-3'), click(null), { node: 'node-1', on: 'enter', send: { kind: 'toggle', input: 'lit', value: 'flip' } });
  doc.setStateMachine('Pointers', all);
  const project = { ...file, artboards: [{ ...file.artboards[0]!, document: doc.projectState() }] };
  assert.deepEqual(decodeProject(encodeProject(project)).artboards[0]!.document.stateMachine, all);
  assert.deepEqual(decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(project))).artboards[0]!.stateMachine, all);
  assert.throws(() => doc.setStateMachine('Bad', machine(click('gone'))), /unknown layer gone/);
  assert.throws(() => doc.setStateMachine('Bad', machine(click('node-3', 'lit'))), /unknown trigger “lit”/);
  assert.throws(() => doc.setStateMachine('Bad', machine(...Array<PointerAction>(129).fill(click(null)))), /up to 128 pointer actions/);
});

test('deleting a layer deletes its pointer actions, and undo restores both', () => {
  const doc = open();
  doc.setStateMachine('Pointers', machine(click('node-3'), click(null), click('node-2')));
  doc.select(['node-3']);
  doc.remove();
  assert.deepEqual(doc.stateMachine!.pointers!.map(action => action.node), [null, 'node-2']);
  doc.undo();
  assert.equal(doc.stateMachine!.pointers!.length, 3);

  doc.select(['node-3']); doc.group();
  const [group] = doc.selection as [string];
  doc.setStateMachine('Pointers', machine(click(group)));
  assert.throws(() => doc.ungroup(), /without losing its pointer actions/);
  doc.remove();
  assert.deepEqual(doc.stateMachine!.pointers, [], 'also when its group goes');
});
