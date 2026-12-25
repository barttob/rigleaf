/** A trigger fires once; a toggle stays on or off. Names are what application code uses. */
export type StateInput = { readonly name: string; readonly kind: 'trigger' } | { readonly name: string; readonly kind: 'toggle'; readonly value: boolean };
export interface MachineState {
  readonly name: string;
  /** Clip ID, or null for the rest pose. */
  readonly clip: string | null;
  readonly loop: boolean;
}
export type TransitionCondition =
  /** The state's clip reached its end; for a looping clip, the end of a round. */
  | { readonly kind: 'end' }
  | { readonly kind: 'trigger'; readonly input: string }
  | { readonly kind: 'toggle'; readonly input: string; readonly value: boolean };
export interface StateTransition {
  /** State name, or null for every state except `to`. */
  readonly from: string | null;
  readonly to: string;
  readonly when: TransitionCondition;
  /** Crossfade seconds; 0 switches at once. */
  readonly duration: number;
}
export interface StateMachine {
  readonly initial: string;
  readonly inputs: readonly StateInput[];
  readonly states: readonly MachineState[];
  /** The first transition that applies wins. */
  readonly transitions: readonly StateTransition[];
}

export const STATE_MACHINE_LIMITS = Object.freeze({ inputs: 64, states: 64, transitions: 256, name: 160, duration: 60 });

/** Throws the first problem in words for the person editing. */
export function validateStateMachine(machine: StateMachine, clipIds: ReadonlySet<string>): void {
  const names = (items: readonly { readonly name: string }[], what: string): Set<string> => {
    const used = new Set<string>();
    for (const { name } of items) {
      if (!name.trim() || name.length > STATE_MACHINE_LIMITS.name) throw new Error(`${what} names must contain 1–${STATE_MACHINE_LIMITS.name} characters`);
      if (used.has(name)) throw new Error(`Another ${what.toLowerCase()} is already named “${name}”. Choose a different name.`);
      used.add(name);
    }
    return used;
  };
  for (const key of ['inputs', 'states', 'transitions'] as const) {
    if (machine[key].length > STATE_MACHINE_LIMITS[key]) throw new Error(`A state machine can have up to ${STATE_MACHINE_LIMITS[key]} ${key}`);
  }
  const states = names(machine.states, 'State'), inputs = new Map(machine.inputs.map(input => [input.name, input.kind]));
  names(machine.inputs, 'Input');
  if (!states.has(machine.initial)) throw new Error('A state machine needs a state to start in');
  for (const state of machine.states) if (state.clip !== null && !clipIds.has(state.clip)) throw new Error(`State “${state.name}” plays an unknown clip`);
  for (const { from, to, when, duration } of machine.transitions) {
    for (const name of [from, to]) if (name !== null && !states.has(name)) throw new Error(`A transition uses the unknown state “${name}”`);
    if (when.kind !== 'end' && inputs.get(when.input) !== when.kind) throw new Error(`A transition uses the unknown ${when.kind} “${when.input}”`);
    if (when.kind === 'toggle' && from === to) throw new Error(`“${to}” cannot lead back to itself while “${when.input}” stays ${when.value ? 'on' : 'off'}`);
    if (!Number.isFinite(duration) || duration < 0 || duration > STATE_MACHINE_LIMITS.duration) throw new Error(`Transition times must be within 0–${STATE_MACHINE_LIMITS.duration} seconds`);
  }
}

export interface StateStep { readonly from: string; readonly to: string; readonly duration: number }
type Signal = { readonly kind: 'end' } | { readonly kind: 'trigger'; readonly input: string } | null;

/** One running instance: current state and toggle values, without clocks or drawing. Conditions are checked when an
 * input changes, a clip ends or a state is entered. A trigger that no transition is waiting for is dropped. */
export class StateMachineRun {
  readonly machine: StateMachine;
  private current: string;
  private readonly toggles: Map<string, boolean>;

  constructor(machine: StateMachine) {
    this.machine = machine;
    this.current = machine.initial;
    this.toggles = new Map(machine.inputs.flatMap(input => input.kind === 'toggle' ? [[input.name, input.value] as const] : []));
    this.follow(null, false);
  }

  get state(): MachineState { return this.machine.states.find(state => state.name === this.current)!; }
  value(input: string): boolean { return this.toggles.get(input) ?? false; }

  /** `settle` skips motion: play-once states count as finished at once. Used while paused. */
  fire(input: string, settle = false): StateStep | null {
    this.input(input, 'trigger');
    return this.follow({ kind: 'trigger', input }, settle);
  }
  set(input: string, value: boolean, settle = false): StateStep | null {
    this.input(input, 'toggle');
    if (this.toggles.get(input) === value) return null;
    this.toggles.set(input, value);
    return this.follow(null, settle);
  }
  end(): StateStep | null { return this.follow({ kind: 'end' }, false); }

  private input(name: string, kind: StateInput['kind']): void {
    const found = this.machine.inputs.find(input => input.name === name);
    if (found?.kind === kind) return;
    const names = this.machine.inputs.filter(input => input.kind === kind).map(input => input.name).join(', ') || 'none';
    throw new Error(found ? `“${name}” is ${found.kind === 'toggle' ? 'an on/off input; use setInput' : 'a trigger; use fire'}` : `Unknown ${kind} ${name}; available: ${names}`);
  }

  private follow(signal: Signal, settle: boolean): StateStep | null {
    const from = this.current, visited = new Set<string>();
    let step: StateStep | null = null;
    for (;;) {
      const next = this.machine.transitions.find(({ from, to, when }) => (from === null ? to !== this.current : from === this.current)
        && (when.kind === 'toggle' ? this.toggles.get(when.input) === when.value
          : signal !== null && when.kind === signal.kind && (when.kind === 'end' || (signal.kind === 'trigger' && when.input === signal.input))));
      if (!next) return step;
      // A trigger or a finished clip leaves its state for real, so inputs may lead straight back into it.
      if (step === null && next.when.kind === 'toggle') visited.add(from);
      // Contradictory conditions could lead around in a circle. On/off inputs stop before it closes; a skipped clip
      // still ends, but leads no further.
      const known = visited.has(next.to);
      if (known && next.when.kind === 'toggle') return step;
      visited.add(next.to);
      this.current = next.to;
      step = { from, to: next.to, duration: next.duration };
      if (known) return step;
      const { clip, loop } = this.state;
      signal = settle && clip !== null && !loop ? { kind: 'end' } : null;
    }
  }
}
