import type { AnimationClip } from '../src/animation/clips.ts';
import type { StateMachine } from '../src/animation/state-machine.ts';
import { transform } from '../src/math/affine.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';
import { board, placed, projectOf, shape } from './component-fixture.ts';

const at = (id: string, duration: number, x: number): AnimationClip => ({ id, name: id, duration, tracks: [{ target: 'artwork', id: 'lamp', property: 'x', keys: [{ time: 0, value: x }] }] });
export const withMachine = (artboard: ProjectArtboard, stateMachine: StateMachine): ProjectArtboard => ({ ...artboard, document: { ...artboard.document, stateMachine } });
/** Hovering its dot moves the lamp to 50; `go` moves it to 75 for 0.2 s. */
export const button = (): ProjectArtboard => withMachine(board('artboard-1', 'Button', [100, 100], [shape('dot', 'M0 0 H20 V20 H0 Z'), shape('lamp', 'M0 40 H20 V60 H0 Z')], [at('on', 1, 50), at('gone', 0.2, 75)]), {
  initial: 'Off', inputs: [{ name: 'hover', kind: 'toggle', value: false }, { name: 'go', kind: 'trigger' }],
  states: [{ name: 'Off', clip: null, loop: true }, { name: 'On', clip: 'on', loop: true }, { name: 'Gone', clip: 'gone', loop: false }],
  transitions: [{ from: 'Off', to: 'On', when: { kind: 'toggle', input: 'hover', value: true }, duration: 0 }, { from: 'On', to: 'Off', when: { kind: 'toggle', input: 'hover', value: false }, duration: 0 },
    { from: null, to: 'Gone', when: { kind: 'trigger', input: 'go' }, duration: 0 }, { from: 'Gone', to: 'Off', when: { kind: 'end' }, duration: 0 }],
  pointers: [{ node: 'dot', on: 'enter', send: { kind: 'toggle', input: 'hover', value: true } }, { node: 'dot', on: 'leave', send: { kind: 'toggle', input: 'hover', value: false } }],
});
export const hostMachine: StateMachine = { initial: 'Rest', inputs: [{ name: 'lit', kind: 'toggle', value: false }, { name: 'launch', kind: 'trigger' }], states: [{ name: 'Rest', clip: null, loop: true }], transitions: [] };
/** Two buttons, at (10, 10) and (10, 130). The right one is connected to the host's inputs; clicking the left one launches. */
export function buttonHost(machine = hostMachine): ProjectFile {
  return projectOf(button(), withMachine(board('artboard-2', 'Host', [320, 240], [
    placed('left', transform(10, 10), { artboardId: 'artboard-1', states: { links: [] } }),
    placed('right', transform(10, 130), { artboardId: 'artboard-1', states: { links: [{ from: 'lit', to: 'hover' }, { from: 'launch', to: 'go' }] } }),
  ], [{ id: 'short', name: 'Short', duration: 0.1, tracks: [] }]), { ...machine, pointers: [{ node: 'left', on: 'click', send: { kind: 'trigger', input: 'launch' } }] }));
}
