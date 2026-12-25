/** A trigger fires once; a toggle stays on or off. Names are what application code uses. */
export type StateInput = { readonly name: string; readonly kind: 'trigger' } | { readonly name: string; readonly kind: 'toggle'; readonly value: boolean };
export interface MachineState {
  readonly name: string;
  /** Clip ID. Null shows the rest pose, or on a layer whatever is below it. */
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
export interface StateGraph {
  readonly initial: string;
  readonly states: readonly MachineState[];
  /** The first transition that applies wins. */
  readonly transitions: readonly StateTransition[];
}
/** Runs beside the main states. Its clips replace only the channels they animate. */
export interface StateLayer extends StateGraph { readonly name: string }
export const POINTER_EVENTS = ['enter', 'leave', 'press', 'release', 'click'] as const;
/** Sends an input when the pointer (mouse, pen or finger) does something to a layer. */
export interface PointerAction {
  /** Layer ID; a group stands for everything in it. Null is the whole artboard. */
  readonly node: string | null;
  /** `release` follows every press on the layer, wherever it ends; `click` only one that ends on the layer. */
  readonly on: typeof POINTER_EVENTS[number];
  readonly send: { readonly kind: 'trigger'; readonly input: string } | { readonly kind: 'toggle'; readonly input: string; readonly value: boolean | 'flip' };
}
export interface StateMachine extends StateGraph {
  /** Shared by all layers. */
  readonly inputs: readonly StateInput[];
  /** Bottom to top, all above the main states. */
  readonly layers?: readonly StateLayer[];
  /** Every action that applies is sent, in this order. */
  readonly pointers?: readonly PointerAction[];
}

export const STATE_MACHINE_LIMITS = Object.freeze({ inputs: 64, states: 64, transitions: 256, layers: 16, pointers: 128, name: 160, duration: 60 });

/** Change the main states and every layer alike. */
export function mapGraphs(machine: StateMachine, change: (graph: StateGraph) => StateGraph): StateMachine {
  return { ...machine, ...change(machine), ...(machine.layers ? { layers: machine.layers.map(layer => ({ ...layer, ...change(layer) })) } : {}) };
}

function uniqueNames(items: readonly { readonly name: string }[], what: string): Set<string> {
  const used = new Set<string>();
  for (const { name } of items) {
    if (!name.trim() || name.length > STATE_MACHINE_LIMITS.name) throw new Error(`${what} names must contain 1–${STATE_MACHINE_LIMITS.name} characters`);
    if (used.has(name)) throw new Error(`Another ${what.toLowerCase()} is already named “${name}”. Choose a different name.`);
    used.add(name);
  }
  return used;
}
/** Throws the first problem in words for the person editing. */
export function validateStateMachine(machine: StateMachine, clipIds: ReadonlySet<string>, nodes: { has(id: string): boolean }): void {
  const limited = (key: 'inputs' | 'states' | 'transitions' | 'layers' | 'pointers', count: number): void => {
    if (count > STATE_MACHINE_LIMITS[key]) throw new Error(`A state machine can have up to ${STATE_MACHINE_LIMITS[key]} ${key === 'pointers' ? 'pointer actions' : key}`);
  };
  const { inputs, layers = [], pointers = [] } = machine, kinds = new Map(inputs.map(input => [input.name, input.kind]));
  limited('inputs', inputs.length); limited('layers', layers.length); limited('pointers', pointers.length);
  uniqueNames(inputs, 'Input'); uniqueNames(layers, 'Layer');
  for (const { initial, states, transitions } of [machine, ...layers]) {
    limited('states', states.length); limited('transitions', transitions.length);
    const names = uniqueNames(states, 'State');
    if (!names.has(initial)) throw new Error('A state machine needs a state to start in');
    for (const state of states) if (state.clip !== null && !clipIds.has(state.clip)) throw new Error(`State “${state.name}” plays an unknown clip`);
    for (const { from, to, when, duration } of transitions) {
      for (const name of [from, to]) if (name !== null && !names.has(name)) throw new Error(`A transition uses the unknown state “${name}”`);
      if (when.kind !== 'end' && kinds.get(when.input) !== when.kind) throw new Error(`A transition uses the unknown ${when.kind} “${when.input}”`);
      if (when.kind === 'toggle' && from === to) throw new Error(`“${to}” cannot lead back to itself while “${when.input}” stays ${when.value ? 'on' : 'off'}`);
      if (!Number.isFinite(duration) || duration < 0 || duration > STATE_MACHINE_LIMITS.duration) throw new Error(`Transition times must be within 0–${STATE_MACHINE_LIMITS.duration} seconds`);
    }
  }
  for (const { node, send } of pointers) {
    if (node !== null && !nodes.has(node)) throw new Error(`A pointer action uses the unknown layer ${node}`);
    if (kinds.get(send.input) !== send.kind) throw new Error(`A pointer action uses the unknown ${send.kind} “${send.input}”`);
  }
}

export interface StateStep {
  /** Layer name, or null for the main states. */
  readonly layer: string | null;
  readonly from: string;
  readonly to: string;
  readonly duration: number;
}
type Signal = { readonly kind: 'end' } | { readonly kind: 'trigger'; readonly input: string } | null;

/** The main states or one layer. */
class GraphRun {
  readonly layer: string | null;
  private readonly graph: StateGraph;
  private readonly toggles: ReadonlyMap<string, boolean>;
  private current: string;

  constructor(layer: string | null, graph: StateGraph, toggles: ReadonlyMap<string, boolean>) {
    this.layer = layer;
    this.graph = graph;
    this.toggles = toggles;
    this.current = graph.initial;
    this.follow(null, false);
  }
  get state(): MachineState { return this.graph.states.find(state => state.name === this.current)!; }

  follow(signal: Signal, settle: boolean): StateStep | null {
    const from = this.current, visited = new Set<string>();
    let step: StateStep | null = null;
    for (;;) {
      const next = this.graph.transitions.find(({ from, to, when }) => (from === null ? to !== this.current : from === this.current)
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
      step = { layer: this.layer, from, to: next.to, duration: next.duration };
      if (known) return step;
      const { clip, loop } = this.state;
      signal = settle && clip !== null && !loop ? { kind: 'end' } : null;
    }
  }
}

/** One running instance: current states and toggle values, without clocks or drawing. Conditions are checked when an
 * input changes, a clip ends or a state is entered. A trigger that no transition is waiting for is dropped. */
export class StateMachineRun {
  readonly machine: StateMachine;
  private readonly toggles: Map<string, boolean>;
  private readonly graphs: readonly GraphRun[];

  constructor(machine: StateMachine) {
    this.machine = machine;
    this.toggles = new Map(machine.inputs.flatMap(input => input.kind === 'toggle' ? [[input.name, input.value] as const] : []));
    this.graphs = [new GraphRun(null, machine, this.toggles), ...(machine.layers ?? []).map(layer => new GraphRun(layer.name, layer, this.toggles))];
  }

  /** Current state of a layer, or of the main states. */
  state(layer: string | null = null): MachineState { return this.graph(layer).state; }
  value(input: string): boolean { return this.toggles.get(input) ?? false; }

  /** Every layer may react. `settle` skips motion: play-once states count as finished at once. Used while paused. */
  fire(input: string, settle = false): readonly StateStep[] {
    this.input(input, 'trigger');
    return this.follow({ kind: 'trigger', input }, settle);
  }
  set(input: string, value: boolean, settle = false): readonly StateStep[] {
    this.input(input, 'toggle');
    if (this.toggles.get(input) === value) return [];
    this.toggles.set(input, value);
    return this.follow(null, settle);
  }
  /** The clip of that layer's current state ended. */
  end(layer: string | null = null): StateStep | null { return this.graph(layer).follow({ kind: 'end' }, false); }

  private follow(signal: Signal, settle: boolean): readonly StateStep[] {
    return this.graphs.map(graph => graph.follow(signal, settle)).filter(step => step !== null);
  }
  private graph(layer: string | null): GraphRun {
    const found = this.graphs.find(graph => graph.layer === layer);
    if (!found) throw new Error(`Unknown layer ${layer}; available: ${this.machine.layers?.map(item => item.name).join(', ') || 'none'}`);
    return found;
  }
  private input(name: string, kind: StateInput['kind']): void {
    const found = this.machine.inputs.find(input => input.name === name);
    if (found?.kind === kind) return;
    const names = this.machine.inputs.filter(input => input.kind === kind).map(input => input.name).join(', ') || 'none';
    throw new Error(found ? `“${name}” is ${found.kind === 'toggle' ? 'an on/off input; use setInput' : 'a trigger; use fire'}` : `Unknown ${kind} ${name}; available: ${names}`);
  }
}
