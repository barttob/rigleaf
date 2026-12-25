import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { StateMachineRun, validateStateMachine, type StateMachine, type StateStep, type StateTransition } from '../src/animation/state-machine.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';

const on = (from: string | null, to: string, input: string, value = true): StateTransition => ({ from, to, when: { kind: 'toggle', input, value }, duration: 0.2 });
const fires = (from: string | null, to: string, input: string): StateTransition => ({ from, to, when: { kind: 'trigger', input }, duration: 0.1 });
const ends = (from: string, to: string): StateTransition => ({ from, to, when: { kind: 'end' }, duration: 0.3 });
function machine(...transitions: readonly StateTransition[]): StateMachine {
  return { initial: 'Idle', inputs: [{ name: 'walking', kind: 'toggle', value: false }, { name: 'jump', kind: 'trigger' }],
    states: [{ name: 'Idle', clip: null, loop: true }, { name: 'Walk', clip: 'clip-1', loop: true }, { name: 'Jump', clip: 'clip-2', loop: false }], transitions };
}
/** Just the main states, whose single step is all these tests look at. */
function start(machine: StateMachine) {
  const run = new StateMachineRun(machine);
  const only = (steps: readonly StateStep[]) => { assert.ok(steps.length <= 1); return steps[0] ?? null; };
  return { get state() { return run.state(); }, end: () => run.end(), fire: (input: string, settle?: boolean) => only(run.fire(input, settle)),
    set: (input: string, value: boolean, settle?: boolean) => only(run.set(input, value, settle)) };
}
const walkAndJump = machine(on('Idle', 'Walk', 'walking'), on('Walk', 'Idle', 'walking', false), fires(null, 'Jump', 'jump'), ends('Jump', 'Idle'));

test('inputs and clip ends move between states, and a finished jump returns to walking', () => {
  const run = start(walkAndJump);
  assert.equal(run.state.name, 'Idle');
  assert.equal(run.end(), null);
  assert.deepEqual(run.set('walking', true), { layer: null, from: 'Idle', to: 'Walk', duration: 0.2 });
  assert.equal(run.set('walking', true), null, 'an unchanged input does nothing');
  assert.deepEqual(run.fire('jump'), { layer: null, from: 'Walk', to: 'Jump', duration: 0.1 });
  assert.equal(run.fire('jump'), null, '“any state” leaves the target state alone');
  // Idle is only passed through, because walking is still on.
  assert.deepEqual(run.end(), { layer: null, from: 'Jump', to: 'Walk', duration: 0.2 });
  // An input can change while no transition listens; it counts once a state is entered.
  run.fire('jump'); assert.equal(run.set('walking', false), null);
  assert.equal(run.end()!.to, 'Idle');
});

test('the first fitting transition wins, unused triggers are dropped, and circles stop', () => {
  assert.equal(start(machine(fires('Idle', 'Jump', 'jump'), fires('Idle', 'Walk', 'jump'))).fire('jump')!.to, 'Jump');
  const late = start(machine(on('Idle', 'Walk', 'walking'), fires('Walk', 'Jump', 'jump')));
  assert.equal(late.fire('jump'), null);
  assert.equal(late.set('walking', true)!.to, 'Walk');
  const circle = start(machine(on('Idle', 'Walk', 'walking'), on('Walk', 'Idle', 'walking')));
  assert.equal(circle.set('walking', true)!.to, 'Walk');
  // A state may restart itself, but only once per signal.
  const again = start(machine(fires('Idle', 'Jump', 'jump'), fires('Jump', 'Jump', 'jump'), ends('Jump', 'Jump')));
  again.fire('jump');
  assert.deepEqual(again.fire('jump'), { layer: null, from: 'Jump', to: 'Jump', duration: 0.1 });
  assert.equal(again.fire('jump', true)!.to, 'Jump');
  // Jumping repeats for as long as the input stays on.
  const repeats = start(machine(on('Idle', 'Jump', 'walking'), ends('Jump', 'Idle')));
  repeats.set('walking', true);
  assert.deepEqual(repeats.end(), { layer: null, from: 'Jump', to: 'Jump', duration: 0.2 });
  const starts = { ...walkAndJump, inputs: [{ name: 'walking', kind: 'toggle' as const, value: true }, walkAndJump.inputs[1]!] };
  assert.equal(start(starts).state.name, 'Walk');
});

test('settling skips a play-once state and follows where it leads', () => {
  const run = start(walkAndJump);
  assert.equal(run.fire('jump', true)!.to, 'Idle');
  assert.equal(start(machine(fires('Idle', 'Jump', 'jump'))).fire('jump', true)!.to, 'Jump');
  // Jumping for as long as an input is on never comes to rest; skipping it must still finish.
  const forever = machine(on('Idle', 'Jump', 'walking'), ends('Jump', 'Idle'));
  assert.equal(start(forever).set('walking', true, true)!.to, 'Idle');
  assert.equal(start(machine(fires('Idle', 'Jump', 'jump'), ends('Jump', 'Jump'))).fire('jump', true)!.to, 'Jump');
});

test('wrong input names and kinds say what to use', () => {
  const run = new StateMachineRun(walkAndJump);
  assert.throws(() => run.fire('jmp'), /Unknown trigger jmp; available: jump/);
  assert.throws(() => run.fire('walking'), /on\/off input; use setInput/);
  assert.throws(() => run.set('jump', true), /is a trigger; use fire/);
});

test('invalid machines are refused', () => {
  const clips = new Set(['clip-1', 'clip-2']);
  validateStateMachine(walkAndJump, clips, new Set());
  const states = walkAndJump.states;
  for (const [bad, message] of [
    [{ ...walkAndJump, initial: 'Gone' }, /state to start in/],
    [{ ...walkAndJump, states: [...states, states[0]!] }, /already named “Idle”/],
    [{ ...walkAndJump, states: [...states, { name: ' ', clip: null, loop: true }] }, /State names/],
    [{ ...walkAndJump, states: [...states, { name: 'Run', clip: 'clip-9', loop: true }] }, /unknown clip/],
    [machine(fires('Idle', 'Gone', 'jump')), /unknown state “Gone”/],
    [machine(fires('Idle', 'Walk', 'walking')), /unknown trigger “walking”/],
    [machine(on('Walk', 'Walk', 'walking')), /cannot lead back to itself/],
    [machine({ ...ends('Idle', 'Walk'), duration: -1 }), /Transition times/],
  ] as const) assert.throws(() => validateStateMachine(bad, clips, new Set()), message);
});

function withMachine(stateMachine: StateMachine): ProjectFile {
  const file = armProject(), board = file.artboards[0]!;
  return { ...file, artboards: [{ ...board, document: { ...board.document, stateMachine } }] };
}

test('state machines are saved, exported as version 3 and checked on open', () => {
  const file = withMachine(walkAndJump), source = encodeProject(file);
  assert.deepEqual(decodeProject(source).artboards[0]!.document.stateMachine, walkAndJump);
  assert.ok(!encodeProject(armProject()).includes('stateMachine'));
  const asset = compileRuntimeAsset(file), text = encodeRuntimeAsset(asset);
  assert.equal(asset.version, 3);
  assert.deepEqual(decodeRuntimeAsset(text).artboards[0]!.stateMachine, walkAndJump);
  assert.throws(() => decodeRuntimeAsset(text.replace('"version":3', '"version":2')), /stateMachine: State machines require runtime version 3/);
  assert.throws(() => decodeProject(source.replace('"initial":"Idle"', '"initial":"Gone"')), /stateMachine.*state to start in/);
});

test('machine edits undo, and deleting a clip leaves its states in the rest pose', () => {
  const doc = ArtworkDocument.fromProject(armProject().artboards[0]!);
  assert.equal(doc.projectState().stateMachine, undefined);
  doc.setStateMachine('Create state machine', walkAndJump);
  assert.equal(doc.setStateMachine('Same', walkAndJump), false);
  assert.throws(() => doc.setStateMachine('Bad', { ...walkAndJump, initial: '' }));
  assert.equal(doc.stateMachine, walkAndJump);
  doc.deleteClip('clip-1');
  assert.deepEqual(doc.stateMachine!.states.map(state => state.clip), [null, null, 'clip-2']);
  doc.undo();
  assert.equal(doc.stateMachine, walkAndJump);
  assert.equal(doc.clips.length, 2);
  doc.undo();
  assert.equal(doc.stateMachine, null);
  assert.equal(doc.projectState().stateMachine, undefined);
  doc.redo();
  assert.equal(doc.projectState().stateMachine, walkAndJump);
});
