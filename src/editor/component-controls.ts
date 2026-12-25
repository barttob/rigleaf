import type { AnimationPreview } from '../animation/preview.ts';
import { componentFrames, withComponents, type BoardLibrary, type ComponentFrame } from '../runtime/components.ts';
import { evaluateBoard, liveArtboard, type RuntimeArtboard } from '../runtime/asset.ts';
import { componentSvg } from '../export/bake.ts';
import { COMPONENT_LIMITS, componentsIn } from '../scene/components.ts';
import type { ComponentInstance, SceneNode } from '../scene/types.ts';
import type { ArtworkDocument } from './document.ts';
import type { ArtworkWorkspace, WorkspaceArtboard } from './workspace.ts';

const live = new WeakMap<ArtworkDocument, { readonly state: readonly unknown[]; readonly board: RuntimeArtboard }>();
function runtimeBoard({ id, name, document: doc }: WorkspaceArtboard): RuntimeArtboard {
  const state = [id, name, doc.scene, doc.rig, doc.bindings, doc.weightedBindings, doc.clips, doc.stateMachine], last = live.get(doc);
  if (last && state.every((value, index) => value === last.state[index])) return last.board;
  const board = liveArtboard(id, name, { scene: doc.scene, rig: doc.rig, bindings: [...doc.bindings.values()], weightedBindings: [...doc.weightedBindings.values()], clips: doc.clips,
    ...(doc.stateMachine ? { stateMachine: doc.stateMachine } : {}) });
  live.set(doc, { state, board });
  return board;
}
function library(workspace: ArtworkWorkspace): BoardLibrary { return new Map(workspace.artboards.map(board => [board.id, runtimeBoard(board)])); }

/** What the artboards placed in `doc` show at `clock`, from their current artwork and clips. */
export function placedFrames(workspace: ArtworkWorkspace, doc: ArtworkDocument, clock: number): ReadonlyMap<string, ComponentFrame> {
  return componentsIn(doc.scene.root).length ? componentFrames(doc.scene.root, library(workspace), clock, evaluateBoard) : new Map();
}

const pictures = new WeakMap<AnimationPreview, string>();
/** An artboard with others placed in it, as a standalone SVG of its rest pose; null when nothing is placed in it. */
export function placedPicture(workspace: ArtworkWorkspace, entry: WorkspaceArtboard): string | null {
  const { root } = entry.document.scene;
  if (!componentsIn(root).length) return null;
  const boards = library(workspace), board = boards.get(entry.id)!, frame = withComponents(root, restFrame(board), boards, 0, evaluateBoard);
  let svg = pictures.get(frame);
  if (svg === undefined) pictures.set(frame, svg = componentSvg({ board, frame }, 'preview'));
  return svg;
}
const restFrames = new WeakMap<RuntimeArtboard, AnimationPreview>();
function restFrame(board: RuntimeArtboard): AnimationPreview {
  let frame = restFrames.get(board);
  if (!frame) restFrames.set(board, frame = evaluateBoard(board, null, 0, false));
  return frame;
}

/** Artboards that can go into `host`: all but itself and those it is already part of. */
export function placeable(workspace: ArtworkWorkspace, host: WorkspaceArtboard): readonly WorkspaceArtboard[] {
  const byId = new Map(workspace.artboards.map(board => [board.id, board]));
  const contains = (board: WorkspaceArtboard): boolean => board === host || componentsIn(board.document.scene.root).some(({ component }) => contains(byId.get(component.artboardId)!));
  return workspace.artboards.filter(board => !contains(board));
}

/** Names of the artboards that show `id`. */
export function usersOf(workspace: ArtworkWorkspace, id: string): readonly string[] {
  return workspace.artboards.filter(board => componentsIn(board.document.scene.root).some(({ component }) => component.artboardId === id)).map(board => board.name);
}

/** How a newly placed artboard plays: by its state machine if it has one, else its first clip. */
export function defaultComponent({ id, document: doc }: WorkspaceArtboard): ComponentInstance {
  const component = { artboardId: id, loop: true, speed: 1, start: 0 };
  return doc.stateMachine ? { ...component, clip: null, states: { links: [] } } : { ...component, clip: doc.clips[0]?.id ?? null };
}

interface Options {
  readonly getWorkspace: () => ArtworkWorkspace;
  /** The artboard that holds the selected component. */
  readonly getDocument: () => ArtworkDocument | null;
  readonly change: (nodeId: string, component: ComponentInstance) => void;
  readonly open: (artboardId: string) => void;
}
/** Inspector section of a placed artboard. */
export class ComponentControls {
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  inspector(node: SceneNode, editable: boolean): readonly HTMLElement[] {
    if (node.kind !== 'group' || !node.component) return [];
    const { component } = node, board = this.options.getWorkspace().artboards.find(candidate => candidate.id === component.artboardId);
    if (!board) return [];
    const section = document.createElement('section'), heading = document.createElement('h3'), note = document.createElement('p'), open = document.createElement('button');
    section.className = 'inspector-section'; section.id = 'component-settings'; heading.textContent = 'Component';
    note.className = 'selection-note'; note.textContent = `Shows the artboard “${board.name}”. Changes to that artboard appear in every copy.`;
    open.type = 'button'; open.id = 'component-open'; open.className = 'quiet-button'; open.textContent = 'Edit original';
    open.addEventListener('click', () => this.options.open(board.id));
    const field = <T extends HTMLElement>(label: string, id: string, control: T): T => {
      const row = document.createElement('label');
      row.className = 'edit-field'; control.id = id; row.append(label, control); section.append(row);
      return control;
    };
    const change = (patch: Partial<ComponentInstance>): void => this.options.change(node.id, { ...component, ...patch });
    section.append(heading, note, open);
    const machine = board.document.stateMachine, { states, ...plain } = component;
    const choices: (readonly [string, ComponentInstance])[] = [...(machine ? [['State machine', { ...plain, clip: null, start: 0, states: states ?? { links: [] } }] as const] : []),
      ['Rest pose', { ...plain, clip: null }], ...board.document.clips.map(({ id, name }) => [name, { ...plain, clip: id }] as const)];
    const clip = field('Plays', 'component-clip', document.createElement('select'));
    clip.append(...choices.map(([text, choice], i) => { const shown = choice.clip === component.clip && !choice.states === !states; return new Option(text, String(i), shown, shown); }));
    clip.disabled = !editable;
    clip.addEventListener('change', () => this.options.change(node.id, choices[Number(clip.value)]![1]));
    if (component.clip === null && !states) return [section];
    const number = (label: string, id: string, value: number, min: number, max: number, apply: (value: number) => void): void => {
      const input = field(label, id, document.createElement('input'));
      input.type = 'number'; input.step = '0.1'; input.min = String(min); input.max = String(max); input.value = String(value); input.disabled = !editable;
      input.addEventListener('change', () => {
        const next = input.valueAsNumber;
        if (next >= min && next <= max) apply(next); else input.value = String(value);
      });
    };
    number('Speed', 'component-speed', component.speed, 0.01, COMPONENT_LIMITS.speed, speed => change({ speed }));
    if (states && machine) {
      const outer = this.options.getDocument()?.stateMachine?.inputs ?? [];
      for (const [i, { name, kind }] of machine.inputs.entries()) {
        const input = field(`Input “${name}”`, `component-input-${i}`, document.createElement('select')), from = states.links.find(link => link.to === name)?.from;
        input.append(new Option('Not connected', '', from === undefined, from === undefined), ...outer.filter(item => item.kind === kind).map(item => new Option(`Follows ${item.name}`, item.name, item.name === from, item.name === from)));
        input.disabled = !editable;
        input.addEventListener('change', () => change({ states: { links: [...states.links.filter(link => link.to !== name), ...(input.selectedIndex ? [{ from: input.value, to: name }] : [])] } }));
      }
      const help = document.createElement('p');
      help.className = 'selection-note';
      help.textContent = 'Its state machine and pointer actions run in the player and in the State machine preview. Here and in SVG exports it shows its first state.'
        + (machine.inputs.length ? ' Connect an input to one of this artboard’s state machine to control it from there or from your page.' : '');
      section.append(help);
      return [section];
    }
    number('Start at (seconds)', 'component-start', component.start, 0, COMPONENT_LIMITS.start, start => change({ start }));
    const row = document.createElement('label'), loop = document.createElement('input');
    row.className = 'selection-note'; loop.type = 'checkbox'; loop.id = 'component-loop'; loop.checked = component.loop; loop.disabled = !editable;
    loop.addEventListener('change', () => change({ loop: loop.checked }));
    row.append(loop, ' Loop'); section.append(row);
    return [section];
  }
}
