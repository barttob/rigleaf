import { blendClipValues, type AnimationClip, type ClipValues } from '../animation/clips.ts';
import { layerClip, layerPose, type LayerPose } from '../animation/layers.ts';
import type { AnimationPreview } from '../animation/preview.ts';
import { StateMachineRun, type StateStep } from '../animation/state-machine.ts';
import { boardLibrary, evaluateBoardValues, sampleRuntimeClip, type RuntimeArtboard, type RuntimeAsset } from '../runtime/asset.ts';
import type { PlacedRun } from '../runtime/components.ts';
import { componentsIn } from '../scene/components.ts';
import type { ComponentInstance } from '../scene/types.ts';
import type { PlayerEventMap } from './player.ts';
import { Playhead, type Advance } from './playhead.ts';

export type PlaybackEvent = PlayerEventMap[keyof PlayerEventMap];
export interface Sent {
  /** False when an on/off input already had the value. */
  readonly changed: boolean;
  /** State changes of this artboard. */
  readonly changes: readonly PlayerEventMap['stateChange'][];
  /** A state changed here or in an artboard placed in this one. */
  readonly moved: boolean;
}

/** The main clip and state machine of one artboard, and of those placed in it that run a state machine. Placed
 * artboards that play a clip follow the player's clock instead and need nothing here. */
export class BoardPlayback implements PlacedRun {
  readonly board: RuntimeArtboard;
  readonly main = new Playhead<ClipValues>();
  readonly placed: ReadonlyMap<string, BoardPlayback>;
  run: StateMachineRun | null = null;
  /** Layers of the running state machine by name, bottom to top. */
  private layers: ReadonlyMap<string, Playhead<LayerPose>> = new Map();
  private readonly asset: RuntimeAsset;
  /** How it is placed; null for the player's own artboard. */
  private readonly component: ComponentInstance | null;
  private evaluated: AnimationPreview | null = null;

  constructor(asset: RuntimeAsset, board: RuntimeArtboard, component: ComponentInstance | null = null) {
    this.asset = asset; this.board = board; this.component = component;
    this.placed = new Map(componentsIn(board.scene.root).flatMap(({ node, component }) => {
      const inner = new BoardPlayback(asset, boardLibrary(asset).get(component.artboardId)!, component);
      return component.states || inner.placed.size ? [[node.id, inner] as const] : [];
    }));
  }

  /** Start the state machine over, and those of placed artboards with it. `outer` runs the surrounding artboard. */
  begin(outer: StateMachineRun | null = null): void {
    const { stateMachine } = this.board, links = this.component?.states?.links;
    if (stateMachine && (!this.component || links)) {
      const run = this.run = new StateMachineRun({ ...stateMachine, inputs: stateMachine.inputs.map(input => {
        const link = input.kind === 'toggle' && outer && links?.find(({ to }) => to === input.name);
        return link ? { ...input, value: outer.value(link.from) } : input;
      }) });
      const start = <T extends Playhead<ClipValues> | Playhead<LayerPose>>(head: T, layer: string | null): T => {
        const { clip, loop } = run.state(layer);
        head.start(this.clipOf(clip), loop);
        return head;
      };
      start(this.main, null);
      this.layers = new Map((stateMachine.layers ?? []).map(({ name }) => [name, start(new Playhead<LayerPose>(), name)]));
      this.evaluated = null;
    }
    this.beginPlaced();
  }
  beginPlaced(): void { for (const inner of this.placed.values()) inner.begin(this.run); }
  /** Placed artboards keep running. */
  leave(): void { this.run = null; this.layers = new Map(); }

  /** Own clips only; `componentsMove` looks inside placed artboards. */
  get moving(): boolean { return !this.main.resting || [...this.layers.values()].some(head => !head.resting); }
  /** Whether this or a placed artboard waits for inputs. */
  get listening(): boolean { return this.run !== null || [...this.placed.values()].some(inner => inner.listening); }

  /** Sends an input: null fires a trigger. Connected inputs of placed artboards follow. */
  send(input: string, value: boolean | null, playing: boolean): Sent {
    const run = this.run!, before = run.value(input);
    const steps = value === null ? run.fire(input, !playing) : run.set(input, value, !playing);
    if (value === before) return { changed: false, changes: [], moved: false };
    const changes = steps.map(step => this.change(step, playing));
    let moved = changes.length > 0;
    for (const inner of this.placed.values()) for (const { from, to } of inner.component!.states?.links ?? []) {
      if (from === input && inner.send(to, value, playing).moved) moved = true;
    }
    return { changed: true, changes, moved };
  }

  /** Moves every clip on by `step` seconds. Only the player's own artboard reports events. */
  advance(step: number, playing: boolean, events: PlaybackEvent[] | null = null): void {
    if (!this.component || this.run) this.advanceOwn(step, playing, events);
    for (const inner of this.placed.values()) inner.advance(step * inner.component!.speed, playing);
  }
  private advanceOwn(step: number, playing: boolean, events: PlaybackEvent[] | null): void {
    if (this.moving) this.evaluated = null;
    const { main } = this;
    const note = (type: 'crossFadeEnd' | 'loop' | 'animationEnd'): void => { events?.push({ type, clip: main.clip?.id ?? null, time: main.seconds }); };
    const follow = (next: StateStep): void => { const event = this.change(next, playing); events?.push(event); };
    const { fadeEnded, wrapped, finished, held } = this.advanceHead(main, step, events);
    if (fadeEnded) note('crossFadeEnd');
    if (wrapped) note('loop');
    const next = wrapped || finished ? this.run?.end() : null;
    if (next) follow(next);
    else if (held) note('animationEnd');
    for (const [name, head] of this.layers) {
      const result = this.advanceHead(head, step, events), next = result.wrapped || result.finished ? this.run!.end(name) : null;
      if (next) follow(next);
    }
  }
  /** Markers are noted before a state change replaces the clip they belong to. */
  advanceHead(head: Playhead<ClipValues> | Playhead<LayerPose>, step: number, events: PlaybackEvent[] | null): Advance {
    const { clip } = head, result = head.advance(step);
    for (const { time, name } of result.markers) events?.push({ type: 'clipEvent', clip: clip!.id, time, name });
    return result;
  }
  /** Shows the state `step` led to. Returns its event for the caller to send once the frame is drawn. */
  private change(step: StateStep, playing: boolean): PlayerEventMap['stateChange'] {
    const { layer } = step, state = this.run!.state(layer), clip = this.clipOf(state.clip), { main } = this;
    const head = layer === null ? main : this.layers.get(layer)!;
    if (!playing) { head.start(clip, state.loop); head.settle(); }
    else if (layer === null) main.crossFade(clip, state.loop, step.duration, () => this.mainValues());
    else { const target = this.layers.get(layer)!; this.fadeLayer(target, clip, state.loop, step.duration, () => this.values(target)); }
    this.evaluated = null;
    return { type: 'stateChange', state: step.to, from: step.from, layer, clip: state.clip, time: head.seconds };
  }
  /** `below` gives the values under the layer, for blending on from an interrupted fade. */
  fadeLayer(head: Playhead<LayerPose>, clip: AnimationClip | null, loop: boolean, duration: number, below: () => ClipValues): void {
    head.crossFade(clip, loop, duration, () => {
      const from = head.fade!.from, before = 'pose' in from ? from.pose.clips : from.clip ? [from.clip] : [];
      return { values: this.layered(below(), head), clips: head.clip ? [...before, head.clip] : before };
    });
  }

  mainValues(): ClipValues {
    const sample = (clip: AnimationClip | null, seconds: number, loop: boolean): ClipValues => sampleRuntimeClip(this.asset, this.board.id, clip?.id ?? null, seconds, loop);
    const { clip, seconds, loop, fade } = this.main, values = sample(clip, seconds, loop);
    if (!fade) return values;
    const { from, elapsed, duration } = fade;
    return blendClipValues('pose' in from ? from.pose : sample(from.clip, from.seconds, from.loop), values, elapsed / duration);
  }
  layered(below: ClipValues, { clip, seconds, fade }: Playhead<LayerPose>): ClipValues {
    const values = clip ? layerClip(below, clip, seconds) : below;
    if (!fade) return values;
    const { from, elapsed, duration } = fade;
    const outgoing = 'pose' in from ? layerPose(below, from.pose) : from.clip ? layerClip(below, from.clip, from.seconds) : below;
    return blendClipValues(outgoing, values, elapsed / duration);
  }
  /** Main clip and the state machine's layers under `top`, or all of them. */
  values(top?: Playhead<LayerPose>): ClipValues {
    let values = this.mainValues();
    for (const head of this.layers.values()) {
      if (head === top) break;
      values = this.layered(values, head);
    }
    return values;
  }
  get frame(): AnimationPreview | null { return this.run && (this.evaluated ??= evaluateBoardValues(this.board, this.values())); }
  private clipOf(id: string | null): AnimationClip | null { return this.board.clips.find(clip => clip.id === id) ?? null; }
}
