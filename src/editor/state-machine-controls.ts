import {
  mapGraphs, STATE_MACHINE_LIMITS, validateStateMachine, type MachineState, type PointerAction, type StateGraph, type StateInput, type StateLayer, type StateMachine,
  type StateTransition, type TransitionCondition,
} from '../animation/state-machine.ts';
import { AnimationPlayer } from '../player/player.ts';
import type { ProjectFile } from '../project/types.ts';
import { compileRuntimeAsset } from '../runtime/asset.ts';
import type { SceneNode } from '../scene/types.ts';
import type { ArtworkDocument } from './document.ts';
import { copyName, numberedName } from './names.ts';

export interface StateMachineControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly source: () => { readonly project: ProjectFile; readonly artboardId: string };
  /** Runs a document command; returns why it was refused, or null. */
  readonly command: (message: string, run: (doc: ArtworkDocument) => boolean) => string | null;
  readonly history: (redo: boolean) => void;
  readonly signal: AbortSignal;
}
function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error('Missing state machine element ' + id);
  return found as T;
}
function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag); item.className = className; item.textContent = text; return item;
}
const names = (items: readonly { readonly name: string }[]): Set<string> => new Set(items.map(item => item.name));
const replaced = <T>(items: readonly T[], index: number, item: T): T[] => items.map((old, i) => i === index ? item : old);
const without = <T>(items: readonly T[], index: number): T[] => items.filter((_, i) => i !== index);
const everyState = (machine: StateMachine): readonly MachineState[] => [machine, ...(machine.layers ?? [])].flatMap(graph => graph.states);
const usesInput = (when: TransitionCondition, name: string): boolean => when.kind !== 'end' && when.input === name;
const POINTER_CHOICES: readonly (readonly [string, PointerAction['on']])[] = [['clicks', 'click'], ['presses', 'press'], ['lets go of', 'release'], ['moves onto', 'enter'], ['moves off', 'leave']];

/** Window for the artboard's state machine. Every change is one document command; the preview is the real player
 * running the compiled project, so it behaves as it will on a page. */
export class StateMachineControls {
  private readonly options: StateMachineControlsOptions;
  private readonly dialog = element<HTMLDialogElement>('states-dialog');
  private readonly editor = element('states-editor');
  private readonly error = element('states-error');
  private readonly canvas = element<HTMLCanvasElement>('states-canvas');
  private readonly current = element<HTMLOutputElement>('states-current');
  private readonly inputs = element('states-inputs');
  private player: AnimationPlayer | null = null;
  private previewed: StateMachine | null = null;
  /** The layer being edited, or null for the main states. View state. */
  private layer: string | null = null;
  private generation = 0;

  constructor(options: StateMachineControlsOptions) {
    this.options = options;
    const { signal } = options;
    element('states-close').addEventListener('click', () => this.dialog.close(), { signal });
    element('states-restart').addEventListener('click', () => { this.player?.resetStateMachine(); this.player?.play(); this.renderInputs(); }, { signal });
    const release = (): void => { this.generation++; this.player?.destroy(); this.player = null; this.previewed = null; };
    this.dialog.addEventListener('close', release, { signal });
    signal.addEventListener('abort', release, { once: true });
    this.dialog.addEventListener('keydown', event => {
      const key = event.key.toLowerCase();
      if (!(event.ctrlKey || event.metaKey) || event.altKey || (key !== 'z' && key !== 'y') || (event.target instanceof HTMLInputElement && event.target.type === 'text')) return;
      event.preventDefault();
      options.history(key === 'y' || event.shiftKey);
    }, { signal });
  }

  open(): void {
    this.dialog.showModal();
    this.report(null);
    this.render();
  }

  /** Called after every document change; does nothing while closed. */
  render(): void {
    if (!this.dialog.open) return;
    const doc = this.options.getDocument(), machine = doc?.stateMachine ?? null;
    if (!doc) { this.dialog.close(); return; }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.field : undefined;
    this.editor.replaceChildren(...(machine ? this.sections(doc, machine) : [this.welcome(doc)]));
    if (focused) this.editor.querySelector<HTMLElement>(`[data-field="${CSS.escape(focused)}"]`)?.focus();
    element('states-preview').hidden = !machine;
    if (machine !== this.previewed) void this.preview(machine); else this.renderInputs();
  }

  private report(problem: string | null): void { this.error.textContent = problem; this.error.hidden = !problem; }

  private apply(message: string, machine: StateMachine | null, renamed?: { readonly from: string; readonly to: string }): boolean {
    const doc = this.options.getDocument();
    if (!doc) return false;
    let problem: string | null = null;
    try {
      if (machine) validateStateMachine(machine, new Set(doc.clips.map(clip => clip.id)), doc.nodes);
      problem = this.options.command(message, current => current.setStateMachine(message.replace(/\.$/, ''), machine, renamed));
    } catch (error) { problem = error instanceof Error ? error.message : String(error); }
    this.report(problem);
    // A refused value must not look accepted.
    if (problem) this.render();
    return !problem;
  }

  private button(field: string, text: string, label: string, run: () => void, disabled = false): HTMLButtonElement {
    const item = make('button', 'quiet-button', text);
    item.type = 'button'; item.dataset.field = field; item.disabled = disabled; item.setAttribute('aria-label', label); item.title = label;
    item.addEventListener('click', run); return item;
  }
  private name(field: string, value: string, label: string, change: (name: string) => void): HTMLInputElement {
    const item = make('input');
    item.type = 'text'; item.value = value; item.maxLength = STATE_MACHINE_LIMITS.name; item.dataset.field = field; item.setAttribute('aria-label', label);
    item.addEventListener('change', () => { const next = item.value.trim(); if (next !== value) change(next); else item.value = value; });
    return item;
  }
  private check(field: string, checked: boolean, text: string, label: string, change: (checked: boolean) => void): HTMLLabelElement {
    const item = make('label', 'states-check'), box = make('input');
    box.type = 'checkbox'; box.checked = checked; box.dataset.field = field; box.setAttribute('aria-label', label);
    box.addEventListener('change', () => change(box.checked));
    item.append(box, text); return item;
  }
  private choose<T>(field: string, label: string, value: T, choices: readonly (readonly [string, T])[], change: (value: T) => void): HTMLSelectElement {
    const item = make('select'), key = JSON.stringify(value);
    item.dataset.field = field; item.setAttribute('aria-label', label);
    item.append(...choices.map(([text, choice]) => { const id = JSON.stringify(choice); return new Option(text, id, id === key, id === key); }));
    item.addEventListener('change', () => change(JSON.parse(item.value) as T));
    return item;
  }
  private section(title: string, help: string, rows: readonly HTMLElement[], ...actions: readonly HTMLElement[]): HTMLElement {
    const item = make('section', 'states-section'), footer = make('div', 'states-actions');
    footer.append(...actions);
    item.append(make('h3', '', title), make('p', 'report-help', help), ...rows, footer);
    return item;
  }
  private row(...parts: readonly HTMLElement[]): HTMLElement { const item = make('div', 'states-row'); item.append(...parts); return item; }

  private welcome(doc: ArtworkDocument): HTMLElement {
    const count = doc.clips.length;
    return this.section('Let your page choose the clip', 'Each state plays one clip. Your page sends inputs such as “jump” or “walking”, and transitions decide which state comes next.', [],
      this.button('create', count ? `Create from ${count === 1 ? 'this clip' : `${count} clips`}` : 'Create state machine', 'Create state machine', () => {
        const states: MachineState[] = doc.clips.slice(0, STATE_MACHINE_LIMITS.states).map(clip => ({ name: clip.name, clip: clip.id, loop: true }));
        if (!states.length) states.push({ name: 'Rest', clip: null, loop: true });
        this.apply('State machine created.', { initial: states[0]!.name, inputs: [], states, transitions: [] });
      }));
  }

  private showLayer(name: string | null): void { this.layer = name; this.render(); }

  private layers(doc: ArtworkDocument, machine: StateMachine): HTMLElement {
    const layers = machine.layers ?? [], index = layers.findIndex(item => item.name === this.layer), current = layers[index];
    const tab = (field: string, name: string | null): HTMLButtonElement => {
      const item = this.button(field, name ?? 'Main', name === null ? 'Edit the main states' : `Edit layer ${name}`, () => this.showLayer(name));
      item.setAttribute('aria-pressed', String(name === (current?.name ?? null)));
      return item;
    };
    const change = (message: string, next: readonly StateLayer[]): boolean => {
      const { layers: _, ...rest } = machine;
      return this.apply(message, next.length ? { ...rest, layers: next } : rest);
    };
    const tabs = this.row(tab('layer-main', null), ...layers.map((item, i) => tab(`layer-${i}`, item.name)), this.button('add-layer', 'Add layer', 'Add layer', () => {
      const name = numberedName('Layer', names(layers)), used = new Set(everyState(machine).map(state => state.clip));
      const clip = doc.clips.find(candidate => !used.has(candidate.id));
      const states: MachineState[] = [{ name: 'Off', clip: null, loop: true }, ...(clip ? [{ name: clip.name === 'Off' ? 'On' : clip.name, clip: clip.id, loop: true }] : [])];
      if (change('Layer added.', [...layers, { name, initial: states.at(-1)!.name, states, transitions: [] }])) this.showLayer(name);
    }, layers.length >= STATE_MACHINE_LIMITS.layers));
    tabs.classList.add('states-actions');
    const rows = current ? [tabs, this.row(this.name('layer-name', current.name, 'Layer name', name => {
      if (change('Layer renamed.', replaced(layers, index, { ...current, name }))) this.showLayer(name);
    }), this.button('layer-up', 'Move up', 'Move this layer above the next one', () => {
      const order = [...layers]; order.splice(index + 1, 0, ...order.splice(index, 1));
      change('Layer order changed.', order);
    }, index === layers.length - 1), this.button('layer-delete', 'Delete layer', `Delete layer ${current.name}`, () => {
      if (change('Layer deleted.', without(layers, index))) this.showLayer(null);
    }))] : [tabs];
    return this.section('Layers', current ? 'This layer plays over the main states and the layers listed before it. It replaces only what its clips animate.'
      : 'Add a layer to play a second clip at the same time, such as blinking while walking.', rows);
  }

  private sections(doc: ArtworkDocument, machine: StateMachine): HTMLElement[] {
    const layer = machine.layers?.find(item => item.name === this.layer) ?? null, graph: StateGraph = layer ?? machine;
    if (!layer) this.layer = null;
    const { states, transitions } = graph, { inputs } = machine;
    const edit = (message: string, change: Partial<StateGraph>): boolean => this.apply(message, layer
      ? { ...machine, layers: machine.layers!.map(item => item === layer ? { ...item, ...change } : item) } : { ...machine, ...change });
    const editState = (index: number, change: Partial<MachineState>): void => {
      const old = states[index]!, next = { ...old, ...change }, rename = (name: string): string => name === old.name ? next.name : name;
      edit('State changed.', { initial: rename(graph.initial), states: replaced(states, index, next),
        transitions: next.name === old.name ? transitions : transitions.map(item => ({ ...item, from: item.from === null ? null : rename(item.from), to: rename(item.to) })) });
    };
    const clips: (readonly [string, string | null])[] = [...doc.clips.map(clip => [clip.name, clip.id] as const), [layer ? 'Nothing (show what is below)' : 'Rest pose', null]];
    const stateRows = states.map((state, index) => {
      const start = make('input'), first = make('label', 'states-check'), at = `state-${index}`;
      start.type = 'radio'; start.name = 'states-initial'; start.checked = state.name === graph.initial; start.dataset.field = `${at}-start`;
      start.setAttribute('aria-label', `Start in ${state.name}`);
      start.addEventListener('change', () => edit('Start state changed.', { initial: state.name }));
      first.append(start, 'Start');
      const row = this.row(this.name(`${at}-name`, state.name, 'State name', name => editState(index, { name })),
        this.choose(`${at}-clip`, `Clip of ${state.name}`, state.clip, clips, clip => editState(index, { clip })),
        this.check(`${at}-loop`, state.loop, 'Loop', `Loop ${state.name}`, loop => editState(index, { loop })), first,
        this.button(`${at}-delete`, 'Delete', `Delete state ${state.name}`, () => {
          const left = without(states, index);
          edit('State deleted.', { states: left, initial: state.name === graph.initial ? left[0]!.name : graph.initial,
            transitions: transitions.filter(item => item.from !== state.name && item.to !== state.name) });
        }, states.length === 1));
      row.dataset.state = state.name;
      return row;
    });
    const editInput = (index: number, next: StateInput): void => {
      const old = inputs[index]!;
      this.apply('Input changed.', { ...mapGraphs(machine, item => ({ ...item, transitions: item.transitions.map(transition => usesInput(transition.when, old.name)
        ? { ...transition, when: { ...transition.when, input: next.name } as TransitionCondition } : transition) })), inputs: replaced(inputs, index, next),
      ...(machine.pointers ? { pointers: machine.pointers.map(action => action.send.input === old.name ? { ...action, send: { ...action.send, input: next.name } } : action) } : {}) }, { from: old.name, to: next.name });
    };
    const inputRows = inputs.map((input, index) => {
      const at = `input-${index}`;
      return this.row(this.name(`${at}-name`, input.name, 'Input name', name => editInput(index, { ...input, name })),
        input.kind === 'trigger' ? make('span', 'states-kind', 'Trigger') : this.check(`${at}-value`, input.value, 'Starts on', `${input.name} starts on`, value => editInput(index, { ...input, value })),
        this.button(`${at}-delete`, 'Delete', `Delete input ${input.name}`, () => this.apply('Input deleted.', { ...mapGraphs(machine, item => (
          { ...item, transitions: item.transitions.filter(transition => !usesInput(transition.when, input.name)) })), inputs: without(inputs, index),
        ...(machine.pointers ? { pointers: machine.pointers.filter(action => action.send.input !== input.name) } : {}) })));
    });
    const addInput = (kind: StateInput['kind']): void => {
      const name = numberedName(kind === 'trigger' ? 'Trigger' : 'Switch', names(inputs));
      this.apply('Input added.', { ...machine, inputs: [...inputs, kind === 'trigger' ? { name, kind } : { name, kind, value: false }] });
    };
    const pointers = this.pointers(doc, machine);
    const conditions: (readonly [string, TransitionCondition])[] = [['its clip ends', { kind: 'end' }], ...inputs.flatMap(({ name, kind }): (readonly [string, TransitionCondition])[] =>
      kind === 'trigger' ? [[`${name} fires`, { kind, input: name }]] : [[`${name} is on`, { kind, input: name, value: true }], [`${name} is off`, { kind, input: name, value: false }]])];
    const editTransition = (index: number, change: Partial<StateTransition>): void => {
      edit('Transition changed.', { transitions: replaced(transitions, index, { ...transitions[index]!, ...change }) });
    };
    const targets = states.map(state => [state.name, state.name] as const);
    const transitionRows = transitions.map((item, index) => {
      const at = `transition-${index}`, fade = make('input'), wrap = make('label', 'states-fade');
      fade.type = 'number'; fade.min = '0'; fade.max = String(STATE_MACHINE_LIMITS.duration); fade.step = '0.05'; fade.value = String(item.duration);
      fade.dataset.field = `${at}-fade`; fade.setAttribute('aria-label', 'Fade seconds');
      fade.addEventListener('change', () => editTransition(index, { duration: fade.valueAsNumber }));
      wrap.append('fade', fade, 's');
      const row = this.row(make('span', '', 'From'), this.choose<string | null>(`${at}-from`, 'From state', item.from, [['Any state', null], ...targets], from => editTransition(index, { from })),
        make('span', '', 'to'), this.choose(`${at}-to`, 'To state', item.to, targets, to => editTransition(index, { to })),
        make('span', '', 'when'), this.choose(`${at}-when`, 'Condition', item.when, conditions, when => editTransition(index, { when })), wrap,
        this.button(`${at}-up`, '↑', 'Check this transition earlier', () => {
          const order = [...transitions]; order.splice(index - 1, 0, ...order.splice(index, 1));
          edit('Transition order changed.', { transitions: order });
        }, index === 0),
        this.button(`${at}-delete`, 'Delete', 'Delete transition', () => { edit('Transition deleted.', { transitions: without(transitions, index) }); }));
      row.classList.add('states-transition');
      return row;
    });
    return [
      this.layers(doc, machine),
      this.section('States', 'The clip each state plays. A clip that does not loop holds its last frame.', stateRows, this.button('add-state', 'Add state', 'Add state', () => {
        const clip = doc.clips.find(candidate => !states.some(state => state.clip === candidate.id)), name = clip?.name ?? 'State';
        edit('State added.', { states: [...states, { name: clip && !names(states).has(name) ? name : clip ? copyName(name, names(states)) : numberedName(name, names(states)), clip: clip?.id ?? null, loop: true }] });
      }, states.length >= STATE_MACHINE_LIMITS.states)),
      this.section('Inputs', 'What your page can send, shared by all layers. A trigger fires once; an on/off input keeps its value.', inputRows,
        this.button('add-trigger', 'Add trigger', 'Add trigger', () => addInput('trigger'), inputs.length >= STATE_MACHINE_LIMITS.inputs),
        this.button('add-toggle', 'Add on/off input', 'Add on/off input', () => addInput('toggle'), inputs.length >= STATE_MACHINE_LIMITS.inputs)),
      pointers,
      this.section('Transitions', 'Checked from top to bottom; the first one that fits is taken.', transitionRows, this.button('add-transition', 'Add transition', 'Add transition', () => {
        const trigger = inputs.find(input => input.kind === 'trigger');
        edit('Transition added.', { transitions: [...transitions, { from: states[0]!.name, to: (states[1] ?? states[0]!).name,
          when: trigger ? { kind: 'trigger', input: trigger.name } : { kind: 'end' }, duration: 0.2 }] });
      }, transitions.length >= STATE_MACHINE_LIMITS.transitions),
      this.button('delete-machine', 'Delete state machine', 'Delete state machine', () => { this.apply('State machine deleted.', null); })),
    ];
  }

  /** What the mouse or a finger sends, without code on the page. */
  private pointers(doc: ArtworkDocument, machine: StateMachine): HTMLElement {
    const { inputs, pointers = [] } = machine, targets: (readonly [string, string | null])[] = [['the artboard', null]];
    const list = (nodes: readonly SceneNode[], indent: string): void => {
      for (const node of nodes) { targets.push([indent + node.name, node.id]); if (node.kind === 'group') list(node.children, `${indent}\u2003`); }
    };
    list(doc.scene.root.children, '');
    const sends = inputs.flatMap(({ name, kind }): (readonly [string, PointerAction['send']])[] => kind === 'trigger' ? [[`fire ${name}`, { kind, input: name }]]
      : [[`turn ${name} on`, { kind, input: name, value: true }], [`turn ${name} off`, { kind, input: name, value: false }], [`switch ${name}`, { kind, input: name, value: 'flip' }]]);
    const change = (message: string, next: readonly PointerAction[]): void => { this.apply(message, { ...machine, pointers: next }); };
    const rows = pointers.map((action, index) => {
      const at = `pointer-${index}`, edit = (patch: Partial<PointerAction>): void => change('Pointer action changed.', replaced(pointers, index, { ...action, ...patch }));
      return this.row(make('span', '', 'When the pointer'), this.choose(`${at}-on`, 'Pointer event', action.on, POINTER_CHOICES, on => edit({ on })),
        this.choose(`${at}-node`, 'Layer', action.node, targets, node => edit({ node })),
        this.choose(`${at}-send`, 'Input to send', action.send, sends, send => edit({ send })),
        this.button(`${at}-delete`, 'Delete', 'Delete pointer action', () => change('Pointer action deleted.', without(pointers, index))));
    });
    return this.section('Pointer actions', 'Send an input when someone points at, presses or clicks a layer. Covered parts of a layer do not react. Try it in the preview.', rows,
      this.button('add-pointer', 'Add pointer action', 'Add pointer action', () => {
        const selected = doc.selection[0], node = selected === undefined || selected === doc.scene.root.id ? null : selected;
        // The first action brings the trigger it needs.
        const input = inputs[0] ?? { name: 'click', kind: 'trigger' };
        this.apply('Pointer action added.', { ...machine, inputs: inputs.length ? inputs : [input],
          pointers: [...pointers, { node, on: 'click', send: input.kind === 'trigger' ? { kind: 'trigger', input: input.name } : { kind: 'toggle', input: input.name, value: 'flip' } }] });
      }, pointers.length >= STATE_MACHINE_LIMITS.pointers));
  }

  private async preview(machine: StateMachine | null): Promise<void> {
    const generation = ++this.generation;
    this.previewed = machine;
    this.player?.destroy(); this.player = null;
    this.renderInputs();
    if (!machine) return;
    try {
      const { project, artboardId } = this.options.source(), asset = compileRuntimeAsset(project);
      const { width, height } = asset.artboards.find(board => board.id === artboardId)!.scene;
      this.canvas.style.aspectRatio = `${width} / ${height}`;
      const player = await AnimationPlayer.load({ canvas: this.canvas, asset, artboard: artboardId, reducedMotion: 'ignore' });
      if (generation !== this.generation) { player.destroy(); return; }
      this.player = player;
      player.on('input', ({ input, value }) => { element('states-note').textContent = value === null ? `“${input}” fired.` : ''; this.renderInputs(); });
      player.on('stateChange', () => { element('states-note').textContent = ''; this.renderInputs(); });
      player.on('error', event => this.report(event.error.message));
    } catch (error) { if (generation === this.generation) this.report(error instanceof Error ? error.message : String(error)); }
    if (generation === this.generation) this.renderInputs();
  }

  private renderInputs(): void {
    const player = this.player, state = !player ? null : this.layer === null ? player.state : player.stateOf(this.layer);
    const layers = this.previewed?.layers ?? [];
    this.current.value = player ? [player.state, ...layers.map(layer => `${layer.name}: ${player.stateOf(layer.name)}`)].join(' · ') : '–';
    for (const row of this.editor.querySelectorAll<HTMLElement>('[data-state]')) row.toggleAttribute('data-current', row.dataset.state === state);
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.input : undefined;
    this.inputs.replaceChildren(...(player?.inputs ?? []).map(input => {
      const item = make('button', 'quiet-button', input.name);
      item.type = 'button'; item.dataset.input = input.name;
      if (input.kind === 'toggle') item.setAttribute('aria-pressed', String(input.value));
      item.addEventListener('click', () => {
        if (input.kind === 'toggle') player!.setInput(input.name, !input.value);
        else element('states-note').textContent = player!.fire(input.name) ? '' : layers.length ? `No current state has a transition for “${input.name}”.`
          : `“${player!.state}” has no transition for “${input.name}”.`;
        this.renderInputs();
      });
      return item;
    }));
    if (focused) this.inputs.querySelector<HTMLElement>(`[data-input="${CSS.escape(focused)}"]`)?.focus();
  }
}
