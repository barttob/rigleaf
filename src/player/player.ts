import { blendClipValues, type AnimationClip, type BoneValues, type ClipValues } from '../animation/clips.ts';
import { layerClip, layerPose, type LayerPose } from '../animation/layers.ts';
import type { AnimationPreview } from '../animation/preview.ts';
import { StateMachineRun, type StateInput, type StateStep } from '../animation/state-machine.ts';
import type { Affine } from '../math/affine.ts';
import { componentsMove } from '../runtime/components.ts';
import { boardLibrary, decodeRuntimeAsset, evaluateRuntimeValues, sampleRuntimeClip, type RuntimeArtboard, type RuntimeAsset } from '../runtime/asset.ts';
import { Playhead } from './playhead.ts';
import { PointerActions, type PointerTargets } from './pointer.ts';
import { CanvasRenderer } from './render.ts';

export type Fit = 'contain' | 'cover' | 'fill' | 'none';
const FITS: readonly Fit[] = ['contain', 'cover', 'fill', 'none'];
/** Longest frame step after a stall (debugger, long task); avoids jumping ahead. */
const MAX_STEP_SECONDS = 0.1;
const DEFAULT_CROSSFADE_SECONDS = 0.25;

export interface PlayerOptions {
  readonly canvas: HTMLCanvasElement;
  /** Exactly one of `src` (URL fetched as JSON), `source` (JSON text) or `asset` (decoded). */
  readonly src?: string | URL;
  readonly source?: string;
  readonly asset?: RuntimeAsset;
  /** Artboard ID; defaults to the first. */
  readonly artboard?: string;
  /** Clip ID or name. Without it the artboard's state machine runs, or else its first clip (rest pose when it has none). */
  readonly clip?: string;
  /** Default true. Suppressed when the user prefers reduced motion and `reducedMotion` is `'respect'`. */
  readonly autoplay?: boolean;
  readonly loop?: boolean;
  readonly speed?: number;
  readonly fit?: Fit;
  /** Device pixels per CSS pixel; defaults to `devicePixelRatio` and follows its changes. */
  readonly pixelRatio?: number;
  /** CSS color painted behind the artwork; null (default) keeps the canvas transparent. */
  readonly background?: string | null;
  /** `'respect'` (default): no autoplay under `prefers-reduced-motion: reduce`, and pause when it turns on. */
  readonly reducedMotion?: 'respect' | 'ignore';
  readonly signal?: AbortSignal;
}
/** Absolute bone-local values that replace animated ones. Rotation is in degrees. */
export interface BoneOverride {
  readonly x?: number;
  readonly y?: number;
  readonly rotation?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  /** On the lower bone of an IK limb: 0 follows the bones' rotations, 1 the IK target. */
  readonly ikMix?: number;
}
export interface PlayerEvent<T extends string = string> {
  readonly type: T;
  /** Current clip ID (null for the rest pose) and its time in seconds. */
  readonly clip: string | null;
  readonly time: number;
}
export interface PlayerEventMap {
  play: PlayerEvent<'play'>;
  pause: PlayerEvent<'pause'>;
  /** The current looping clip wrapped past its end. */
  loop: PlayerEvent<'loop'>;
  /** A play-once clip reached its final frame (after any crossfade finished); playback stopped. A state machine that
   * holds the final frame emits this too and stays ready for inputs. */
  animationEnd: PlayerEvent<'animationEnd'>;
  crossFadeEnd: PlayerEvent<'crossFadeEnd'>;
  /** A named marker on the active clip or a layer's clip. Time is the authored marker time. */
  clipEvent: PlayerEvent<'clipEvent'> & { readonly clip: string; readonly name: string };
  /** The state machine entered `state`, whose clip is `clip`. `layer` is null for the main states. */
  stateChange: PlayerEvent<'stateChange'> & { readonly state: string; readonly from: string; readonly layer: string | null };
  /** An input was sent, by the page or by the pointer: a trigger fired (`value` null) or an on/off input changed.
   * Comes before the state changes it causes. */
  input: PlayerEvent<'input'> & { readonly input: string; readonly value: boolean | null };
  /** A frame failed to evaluate or draw; playback paused. Unhandled errors go to `reportError`. */
  error: PlayerEvent<'error'> & { readonly error: Error };
}
type Handler<K extends keyof PlayerEventMap> = (event: PlayerEventMap[K]) => void;
/** A clip the page plays over everything else. */
interface PageLayer { readonly clipId: string; readonly head: Playhead<LayerPose>; fade: number; leaving: boolean }

function positive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive finite number`);
  return value;
}
function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }
function report(error: unknown): void {
  if (typeof globalThis.reportError === 'function') globalThis.reportError(error);
  else console.error(error);
}

async function readAsset(options: PlayerOptions): Promise<RuntimeAsset> {
  const sources = [options.src, options.source, options.asset].filter(value => value !== undefined).length;
  if (sources !== 1) throw new Error('Provide exactly one of src, source or asset');
  if (options.asset) return options.asset;
  let text = options.source;
  if (text === undefined) {
    const url = String(options.src);
    let response: Response;
    try { response = await fetch(url, { signal: options.signal ?? null, credentials: 'same-origin' }); }
    catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Error(`Could not load animation ${url}: ${asError(error).message}`);
    }
    if (!response.ok) throw new Error(`Could not load animation ${url}: HTTP ${response.status}`);
    text = await response.text();
  }
  try { return decodeRuntimeAsset(text); }
  catch (error) { throw new Error(`Invalid animation asset: ${asError(error).message}`); }
}

/** Framework-independent canvas player for Riglf runtime assets.
 * Per bone property, precedence is: bone override > layers, topmost first > crossfade blend > clip track > rest default. */
export class AnimationPlayer {
  readonly asset: RuntimeAsset;
  readonly artboard: RuntimeArtboard;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: CanvasRenderer;
  private readonly background: string | null;
  private readonly fixedRatio: number | undefined;
  private readonly observer: ResizeObserver | null;
  private readonly intersection: IntersectionObserver | null;
  private readonly motionQuery: MediaQueryList | null;
  private ratioQuery: MediaQueryList | null = null;
  private readonly listeners = new Map<keyof PlayerEventMap, Set<Handler<keyof PlayerEventMap>>>();
  private readonly overrides = new Map<string, Partial<BoneValues>>();
  private readonly onRatio = (): void => { this.watchRatio(); this.layout(); };
  private readonly onMotion = (): void => { if (this.motionQuery?.matches && this.wantPlay) this.pause(); };
  private readonly onVisibility = (): void => { this.pageVisible = document.visibilityState !== 'hidden'; this.schedule(); };
  private readonly main = new Playhead<ClipValues>();
  private run: StateMachineRun | null = null;
  private readonly pointer: PointerActions | null;
  /** What the canvas shows, for finding the layer under the pointer. */
  private shown: AnimationPreview | null = null;
  /** Layers of the running state machine by name, bottom to top. */
  private machineLayers: ReadonlyMap<string, Playhead<LayerPose>> = new Map();
  private pageLayers: readonly PageLayer[] = [];
  /** Playing time so far. Placed artboards follow it, so they run on through clip changes and loops. */
  private clock = 0;
  private rate: number;
  private fitMode: Fit;
  private wantPlay = false;
  private inView = true;
  private pageVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  private frame = 0;
  private last: number | null = null;
  private destroyed = false;
  private measured = false;

  /** Loads, validates and draws the first frame. Rejects with an actionable error; never draws partial data. */
  static async load(options: PlayerOptions): Promise<AnimationPlayer> {
    const asset = await readAsset(options);
    options.signal?.throwIfAborted();
    const player = new AnimationPlayer(asset, options);
    try { player.layout(true); }
    catch (error) {
      player.destroy();
      throw new Error(`Could not draw the initial animation frame: ${asError(error).message}`, { cause: error });
    }
    if ((options.autoplay ?? true) && !player.prefersReducedMotion) player.start();
    return player;
  }

  private constructor(asset: RuntimeAsset, options: PlayerOptions) {
    const artboard = options.artboard === undefined ? asset.artboards[0]! : asset.artboards.find(board => board.id === options.artboard);
    if (!artboard) throw new Error(`Unknown artboard ${options.artboard}`);
    this.asset = asset;
    this.artboard = artboard;
    this.main.start(options.clip === undefined ? artboard.clips[0] ?? null : this.findClip(options.clip), options.loop ?? true);
    if (options.clip === undefined && artboard.stateMachine) this.beginMachine();
    this.rate = positive(options.speed ?? 1, 'Speed');
    this.fitMode = this.checkFit(options.fit ?? 'contain');
    this.fixedRatio = options.pixelRatio === undefined ? undefined : positive(options.pixelRatio, 'Pixel ratio');
    this.background = options.background ?? null;
    this.canvas = options.canvas;
    this.renderer = new CanvasRenderer(this.canvas);
    const pointers = artboard.stateMachine?.pointers;
    this.pointer = pointers?.length ? new PointerActions(this.canvas, pointers, event => this.targetsAt(event), ({ send }) => {
      // A handler of an earlier action may have left the state machine.
      if (this.run) this.send(send.input, send.kind === 'trigger' ? null : send.value === 'flip' ? !this.run.value(send.input) : send.value);
    }) : null;
    this.observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.layout());
    this.observer?.observe(this.canvas);
    // Offscreen canvases and hidden pages suspend the clock; `playing` stays true.
    this.intersection = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      this.inView = entries.at(-1)!.isIntersecting;
      if (this.inView) this.draw();
      this.schedule();
    });
    this.intersection?.observe(this.canvas);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    this.motionQuery = (options.reducedMotion ?? 'respect') === 'respect' && typeof matchMedia !== 'undefined'
      ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    this.motionQuery?.addEventListener('change', this.onMotion);
    if (this.fixedRatio === undefined) this.watchRatio();
  }

  get clips(): readonly { readonly id: string; readonly name: string; readonly duration: number }[] {
    return this.artboard.clips.map(({ id, name, duration }) => ({ id, name, duration }));
  }
  get bones(): readonly { readonly id: string; readonly name: string }[] {
    return this.artboard.rig.bones.map(({ id, name }) => ({ id, name }));
  }
  get clip(): string | null { return this.main.clip?.id ?? null; }
  get duration(): number { return this.main.duration; }
  get time(): number { return this.main.seconds; }
  /** Requested playback state; true while suspended offscreen or in a hidden page. */
  get playing(): boolean { return this.wantPlay; }
  /** True while the canvas is offscreen or the page is hidden. */
  get suspended(): boolean { return !this.inView || !this.pageVisible; }
  get crossFading(): boolean { return this.main.fade !== null; }
  get speed(): number { return this.rate; }
  get loop(): boolean { return this.main.loop; }
  get fit(): Fit { return this.fitMode; }
  get pixelRatio(): number { return this.fixedRatio ?? (globalThis.devicePixelRatio || 1); }
  get prefersReducedMotion(): boolean { return this.motionQuery?.matches ?? false; }

  /** IDs of clips started with `playLayer`, bottom to top, until they have faded out. */
  get layers(): readonly string[] { return this.pageLayers.map(layer => layer.clipId); }
  /** Current state name, or null when no state machine is running. */
  get state(): string | null { return this.run?.state().name ?? null; }
  /** Current state of a state machine layer, or null when no state machine is running. */
  stateOf(layer: string): string | null { return this.run?.state(layer).name ?? null; }
  /** Inputs of the artboard's state machine with their current values. Triggers have none. */
  get inputs(): readonly StateInput[] {
    return (this.artboard.stateMachine?.inputs ?? []).map(input => input.kind === 'toggle' && this.run ? { ...input, value: this.run.value(input.name) } : input);
  }

  /** Fire a trigger. False when no current state has a transition waiting for it. While paused, inputs skip the
   * motion and show where it would come to rest. */
  fire(trigger: string): boolean {
    return this.send(trigger, null);
  }
  /** Turn an on/off input on or off. */
  setInput(input: string, value: boolean): void {
    if (typeof value !== 'boolean') throw new Error(`Input ${input} must be true or false`);
    this.send(input, value);
  }
  /** Start the artboard's state machine over, also after a clip was chosen by hand. Keeps the play/pause state. */
  resetStateMachine(): void {
    this.alive();
    if (!this.artboard.stateMachine) throw new Error('This artboard has no state machine');
    this.beginMachine();
    this.pointer?.reset();
    this.schedule();
    this.draw();
  }

  /** Subscribe; returns an unsubscribe function. Handler exceptions are reported, never break playback. */
  on<K extends keyof PlayerEventMap>(type: K, handler: Handler<K>): () => void {
    this.alive();
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    const entry = handler as Handler<keyof PlayerEventMap>;
    set.add(entry);
    return () => { set.delete(entry); };
  }

  /** Select a clip by ID or name, keeping the current play/pause state. Leaves the state machine. */
  setClip(clip: string): void {
    this.alive();
    const target = this.findClip(clip), ran = this.run !== null;
    this.leaveMachine();
    if (target === this.main.clip && !ran) return;
    this.main.start(target, this.main.loop);
    this.schedule();
    this.draw();
  }
  /** Plays the current clip or state machine, or leaves it for `clip` (ID or name) from time 0. Cancels a crossfade when switching. */
  play(clip?: string, options: { readonly loop?: boolean } = {}): void {
    this.alive();
    if (clip !== undefined) {
      const target = this.findClip(clip);
      this.leaveMachine();
      this.main.start(target, options.loop ?? this.main.loop);
    } else if (options.loop !== undefined) this.main.setLoop(options.loop);
    if (!this.run && this.main.atEnd && !this.main.fade) this.main.start(this.main.clip, this.main.loop);
    this.start();
    this.draw();
  }
  /** Blends from the current pose into `clip` (from time 0) over `duration` seconds and plays. Leaves the state machine. */
  crossFade(clip: string, options: { readonly duration?: number; readonly loop?: boolean } = {}): void {
    this.alive();
    const target = this.findClip(clip), duration = positive(options.duration ?? DEFAULT_CROSSFADE_SECONDS, 'Crossfade duration');
    this.leaveMachine();
    this.main.crossFade(target, options.loop ?? this.main.loop, duration, () => this.mainValues());
    this.start();
    this.draw();
  }
  /** Plays `clip` over whatever else is playing, and starts playback. It replaces only the channels it animates. By
   * default it plays once and then fades out. A clip that is already a layer starts again from time 0. */
  playLayer(clip: string, options: { readonly loop?: boolean; readonly fade?: number } = {}): void {
    this.alive();
    const target = this.findClip(clip), fade = this.layerFade(options.fade);
    let layer = this.pageLayers.find(candidate => candidate.clipId === target.id);
    if (!layer) this.pageLayers = [...this.pageLayers, layer = { clipId: target.id, head: new Playhead(), fade, leaving: false }];
    layer.fade = fade;
    layer.leaving = false;
    this.fadeLayer(layer.head, target, options.loop ?? false, fade);
    this.start();
    this.draw();
  }
  /** Fades a layer out, or every layer started with `playLayer`. While paused they disappear at once. */
  stopLayer(clip?: string, options: { readonly fade?: number } = {}): void {
    this.alive();
    const id = clip === undefined ? null : this.findClip(clip).id, fade = this.layerFade(options.fade);
    const stopped = this.pageLayers.filter(layer => (id === null || layer.clipId === id) && !layer.leaving);
    if (this.wantPlay) for (const layer of stopped) this.leaveLayer(layer, fade);
    else this.pageLayers = this.pageLayers.filter(layer => !stopped.includes(layer));
    this.schedule();
    this.draw();
  }
  pause(): void {
    this.alive();
    if (!this.wantPlay) return;
    this.wantPlay = false;
    this.schedule();
    this.emit('pause');
  }
  /** Absolute clip seconds; play-once clamps to [0,duration], loops wrap to [0,duration). Cancels a crossfade. Layers keep
   * their own time; placed artboards move along, also without a clip on this artboard. */
  seek(seconds: number): void {
    this.alive();
    if (!Number.isFinite(seconds)) throw new Error('Seek time must be finite');
    this.main.seek(seconds);
    this.clock = this.main.clip ? this.main.seconds : Math.max(0, seconds);
    this.schedule();
    this.draw();
  }
  setSpeed(speed: number): void { this.alive(); this.rate = positive(speed, 'Speed'); }
  /** For the current clip; a state machine sets it again with each state. */
  setLoop(loop: boolean): void {
    this.alive();
    this.main.setLoop(loop);
    this.schedule();
    this.draw();
  }
  setFit(fit: Fit): void { this.alive(); this.fitMode = this.checkFit(fit); this.draw(); }
  /** Replace animated values of a bone (ID or name); omitted properties stay animated. `null` clears. */
  setBoneOverride(bone: string, override: BoneOverride | null): void {
    this.alive();
    const id = this.findBone(bone);
    if (override === null) this.overrides.delete(id);
    else {
      const values: { -readonly [K in keyof BoneValues]?: number } = {};
      for (const key of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'ikMix'] as const) {
        const value = override[key];
        if (value === undefined) continue;
        if (!Number.isFinite(value)) throw new Error(`Bone override ${key} must be finite`);
        if (key === 'ikMix') {
          if (value < 0 || value > 1) throw new Error('Bone override ikMix must be within 0–1');
          if (!this.artboard.rig.bones.some(candidate => candidate.id === id && candidate.ik)) throw new Error(`Bone ${bone} has no IK to blend`);
        }
        values[key] = key === 'rotation' ? value * Math.PI / 180 : value;
      }
      if (Object.keys(values).length) this.overrides.set(id, values); else this.overrides.delete(id);
    }
    this.draw();
  }
  /** Absolute local rotation in degrees; `null` returns the bone's rotation to the animation. */
  setBoneRotation(bone: string, degrees: number | null): void {
    this.alive();
    const id = this.findBone(bone), values = { ...this.overrides.get(id) };
    if (degrees === null) delete values.rotation;
    else if (!Number.isFinite(degrees)) throw new Error('Bone override rotation must be finite');
    else values.rotation = degrees * Math.PI / 180;
    if (Object.keys(values).length) this.overrides.set(id, values); else this.overrides.delete(id);
    this.draw();
  }
  clearBoneOverrides(): void { this.alive(); this.overrides.clear(); this.draw(); }
  /** Sets the CSS size when given, then re-measures; resizes are otherwise observed automatically. */
  resize(width?: number, height?: number): void {
    this.alive();
    if (width !== undefined) this.canvas.style.width = `${positive(width, 'Width')}px`;
    if (height !== undefined) this.canvas.style.height = `${positive(height, 'Height')}px`;
    this.layout();
  }
  /** Stops playback, removes observers/listeners/subscribers, frees scratch memory and clears the canvas. Idempotent. */
  destroy(): void {
    if (this.destroyed) return;
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.wantPlay = false;
    this.observer?.disconnect();
    this.intersection?.disconnect();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    this.motionQuery?.removeEventListener('change', this.onMotion);
    this.ratioQuery?.removeEventListener('change', this.onRatio);
    this.ratioQuery = null;
    this.pointer?.destroy();
    this.listeners.clear();
    this.renderer.dispose();
    this.canvas.getContext('2d')?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.destroyed = true;
  }

  private machine(): StateMachineRun {
    this.alive();
    if (!this.run) throw new Error(this.artboard.stateMachine ? 'The state machine is not running; call resetStateMachine()' : 'This artboard has no state machine');
    return this.run;
  }
  private beginMachine(): void {
    const machine = this.artboard.stateMachine!, run = this.run = new StateMachineRun(machine);
    const begin = <T extends Playhead<ClipValues> | Playhead<LayerPose>>(head: T, layer: string | null): T => {
      const { clip, loop } = run.state(layer);
      head.start(this.clipOf(clip), loop);
      return head;
    };
    begin(this.main, null);
    this.machineLayers = new Map((machine.layers ?? []).map(({ name }) => [name, begin(new Playhead<LayerPose>(), name)]));
  }
  private leaveMachine(): void { this.run = null; this.machineLayers = new Map(); this.pointer?.reset(); }
  private targetsAt(event: PointerEvent): PointerTargets {
    const rect = this.canvas.getBoundingClientRect(), { width, height } = this.artboard.scene;
    if (!this.run || !this.shown || !rect.width || !rect.height) return new Set();
    const point = { x: (event.clientX - rect.left) / rect.width * this.canvas.width, y: (event.clientY - rect.top) / rect.height * this.canvas.height };
    const view = this.view(), x = (point.x - view[4]) / view[0], y = (point.y - view[5]) / view[3];
    const onCanvas = point.x >= 0 && point.y >= 0 && point.x < this.canvas.width && point.y < this.canvas.height;
    if (!onCanvas || x < 0 || y < 0 || x > width || y > height) return new Set();
    return new Set([null, ...this.renderer.hit(this.artboard, this.shown, view, point)]);
  }
  private clipOf(id: string | null): AnimationClip | null { return this.artboard.clips.find(clip => clip.id === id) ?? null; }
  private layerFade(fade: number | undefined): number {
    if (fade === undefined) return DEFAULT_CROSSFADE_SECONDS;
    if (!Number.isFinite(fade) || fade < 0) throw new Error('Layer fade must be a finite number of seconds, 0 or more');
    return fade;
  }
  private fadeLayer(head: Playhead<LayerPose>, clip: AnimationClip | null, loop: boolean, duration: number): void {
    head.crossFade(clip, loop, duration, () => {
      const from = head.fade!.from, before = 'pose' in from ? from.pose.clips : from.clip ? [from.clip] : [];
      return { values: this.layered(this.valuesBelow(head), head), clips: head.clip ? [...before, head.clip] : before };
    });
  }
  private leaveLayer(layer: PageLayer, fade: number): void {
    layer.leaving = true;
    this.fadeLayer(layer.head, null, true, fade);
  }
  /** Shows the state `step` led to. Returns its event for the caller to send once the frame is drawn. */
  private change(step: StateStep): PlayerEventMap['stateChange'] {
    const { layer } = step, state = this.run!.state(layer), clip = this.clipOf(state.clip);
    const head = layer === null ? this.main : this.machineLayers.get(layer)!;
    if (!this.wantPlay) { head.start(clip, state.loop); head.settle(); }
    else if (layer === null) this.main.crossFade(clip, state.loop, step.duration, () => this.mainValues());
    else this.fadeLayer(this.machineLayers.get(layer)!, clip, state.loop, step.duration);
    return { type: 'stateChange', state: step.to, from: step.from, layer, clip: state.clip, time: head.seconds };
  }
  /** Fires a trigger (`value` null) or sets an on/off input. True when it changed a state. */
  private send(input: string, value: boolean | null): boolean {
    const run = this.machine(), before = run.value(input);
    const steps = value === null ? run.fire(input, !this.wantPlay) : run.set(input, value, !this.wantPlay);
    if (value === before) return false;
    const event = { type: 'input', input, value, clip: this.clip, time: this.time } as const, changes = steps.map(step => this.change(step));
    if (changes.length) {
      this.schedule();
      if (!this.draw()) return true;
    }
    for (const item of [event, ...changes]) this.dispatch(item);
    return changes.length > 0;
  }
  private get moving(): boolean {
    return !this.main.resting || componentsMove(this.artboard.scene.root, boardLibrary(this.asset), this.clock) || this.pageLayers.some(layer => !layer.head.resting) || [...this.machineLayers.values()].some(head => !head.resting);
  }
  private start(): void {
    const was = this.wantPlay;
    this.wantPlay = true;
    this.schedule();
    if (!was) this.emit('play');
  }
  private schedule(): void {
    const run = this.wantPlay && !this.suspended && !this.destroyed && this.moving;
    if (run && this.frame === 0) { this.last = null; this.frame = requestAnimationFrame(this.tick); }
    else if (!run && this.frame !== 0) { cancelAnimationFrame(this.frame); this.frame = 0; }
  }
  private readonly tick = (now: number): void => {
    this.frame = 0;
    if (this.destroyed || !this.wantPlay) return;
    const step = this.last === null ? 0 : Math.min(MAX_STEP_SECONDS, (now - this.last) / 1000) * this.rate;
    this.last = now;
    const events: PlayerEventMap[keyof PlayerEventMap][] = [];
    const { main } = this;
    const note = (type: 'crossFadeEnd' | 'loop' | 'animationEnd'): void => { events.push({ type, clip: this.clip, time: main.seconds }); };
    /** Markers are noted before a state change replaces the clip they belong to. */
    const advance = (head: Playhead<ClipValues> | Playhead<LayerPose>) => {
      const { clip } = head, result = head.advance(step);
      for (const { time, name } of result.markers) events.push({ type: 'clipEvent', clip: clip!.id, time, name });
      return result;
    };
    this.clock += step;
    const { fadeEnded, wrapped, finished, held } = advance(main);
    if (fadeEnded) note('crossFadeEnd');
    if (wrapped) note('loop');
    const next = wrapped || finished ? this.run?.end() : null;
    if (next) events.push(this.change(next));
    else if (held) note('animationEnd');
    for (const [name, head] of this.machineLayers) {
      const result = advance(head), step = result.wrapped || result.finished ? this.run!.end(name) : null;
      if (step) events.push(this.change(step));
    }
    for (const layer of this.pageLayers) if (advance(layer.head).finished) this.leaveLayer(layer, layer.fade);
    if (this.pageLayers.some(layer => layer.leaving && layer.head.resting)) this.pageLayers = this.pageLayers.filter(layer => !layer.leaving || !layer.head.resting);
    // A clip played once stops the player, unless a layer or a placed artboard still moves.
    if (!this.run && main.atEnd && !this.moving) this.wantPlay = false;
    if (!this.draw()) return;
    // Continue the same clock; schedule() would restart it with a zero step.
    if (this.wantPlay && !this.suspended && !this.destroyed && this.moving && this.frame === 0) this.frame = requestAnimationFrame(this.tick);
    for (const event of events) this.dispatch(event);
  };

  private emit(type: 'play' | 'pause'): void;
  private emit(type: 'error', error: Error): void;
  private emit(type: 'play' | 'pause' | 'error', error?: Error): void {
    if (type === 'error') this.dispatch({ type, clip: this.clip, time: this.time, error: error! });
    else this.dispatch({ type, clip: this.clip, time: this.time });
  }
  private dispatch(event: PlayerEventMap[keyof PlayerEventMap]): void {
    const set = this.listeners.get(event.type);
    if (event.type === 'error' && !set?.size) { report(event.error); return; }
    for (const handler of [...(set ?? [])]) {
      try { handler(event); } catch (failure) { report(failure); }
    }
  }
  private findClip(clip: string): AnimationClip {
    const found = this.artboard.clips.find(c => c.id === clip) ?? this.artboard.clips.find(c => c.name === clip);
    if (!found) throw new Error(`Unknown clip ${clip}; available: ${this.artboard.clips.map(c => c.name).join(', ') || 'none'}`);
    return found;
  }
  private findBone(bone: string): string {
    const bones = this.artboard.rig.bones;
    const found = bones.find(b => b.id === bone) ?? bones.find(b => b.name === bone);
    if (!found) throw new Error(`Unknown bone ${bone}; available: ${bones.map(b => b.name).join(', ') || 'none'}`);
    return found.id;
  }
  private checkFit(fit: Fit): Fit {
    if (!FITS.includes(fit)) throw new Error(`Fit must be ${FITS.join(', ')}`);
    return fit;
  }
  private alive(): void { if (this.destroyed) throw new Error('This player was destroyed'); }

  /** A canvas without author CSS sizes itself from its backing store; pin its CSS size once so DPR scaling cannot grow it. */
  private pinIntrinsicSize(rect: DOMRect): void {
    const canvas = this.canvas, width = canvas.width, height = canvas.height;
    canvas.width = width + 7; canvas.height = height + 7;
    const probe = canvas.getBoundingClientRect();
    canvas.width = width; canvas.height = height;
    if (probe.width !== rect.width) canvas.style.width = `${rect.width}px`;
    if (probe.height !== rect.height) canvas.style.height = `${rect.height}px`;
  }
  private watchRatio(): void {
    this.ratioQuery?.removeEventListener('change', this.onRatio);
    this.ratioQuery = typeof matchMedia === 'undefined' ? null : matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
    this.ratioQuery?.addEventListener('change', this.onRatio);
  }
  private layout(initial = false): void {
    if (this.destroyed) return;
    const rect = this.canvas.getBoundingClientRect(), ratio = this.pixelRatio;
    // A hidden canvas needs its original attributes to acquire a size when revealed.
    if (!this.measured) {
      if (!rect.width || !rect.height) {
        if (initial) this.draw(true);
        return;
      }
      this.pinIntrinsicSize(rect);
      this.measured = true;
    }
    const width = Math.max(0, Math.round(rect.width * ratio)), height = Math.max(0, Math.round(rect.height * ratio));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.draw(initial);
  }
  private view(): Affine {
    const { width, height } = this.artboard.scene, w = this.canvas.width, h = this.canvas.height;
    let sx: number, sy: number;
    if (this.fitMode === 'fill') { sx = w / width; sy = h / height; }
    else {
      const s = this.fitMode === 'contain' ? Math.min(w / width, h / height)
        : this.fitMode === 'cover' ? Math.max(w / width, h / height) : this.pixelRatio;
      sx = sy = s;
    }
    return [sx, 0, 0, sy, (w - width * sx) / 2, (h - height * sy) / 2];
  }
  private mainValues(): ClipValues {
    const sample = (clip: AnimationClip | null, seconds: number, loop: boolean): ClipValues => sampleRuntimeClip(this.asset, this.artboard.id, clip?.id ?? null, seconds, loop);
    const { clip, seconds, loop, fade } = this.main, values = sample(clip, seconds, loop);
    if (!fade) return values;
    const { from, elapsed, duration } = fade;
    return blendClipValues('pose' in from ? from.pose : sample(from.clip, from.seconds, from.loop), values, elapsed / duration);
  }
  private layered(below: ClipValues, { clip, seconds, fade }: Playhead<LayerPose>): ClipValues {
    const values = clip ? layerClip(below, clip, seconds) : below;
    if (!fade) return values;
    const { from, elapsed, duration } = fade;
    const outgoing = 'pose' in from ? layerPose(below, from.pose) : from.clip ? layerClip(below, from.clip, from.seconds) : below;
    return blendClipValues(outgoing, values, elapsed / duration);
  }
  /** Main clip and the layers under `top`, or all of them. */
  private valuesBelow(top?: Playhead<LayerPose>): ClipValues {
    let values = this.mainValues();
    for (const head of [...this.machineLayers.values(), ...this.pageLayers.map(layer => layer.head)]) {
      if (head === top) break;
      values = this.layered(values, head);
    }
    return values;
  }
  /** Rest defaults → clip → crossfade blend → layers → bone overrides, then the shared deformation evaluator. */
  private values(): ClipValues {
    const values = this.valuesBelow();
    if (!this.overrides.size) return values;
    const bones: Record<string, BoneValues> = Object.create(null);
    for (const [id, value] of Object.entries(values.bones)) bones[id] = { ...value, ...this.overrides.get(id) };
    return { ...values, bones };
  }
  private draw(initial = false): boolean {
    const visibleSize = this.measured && this.canvas.width > 0 && this.canvas.height > 0;
    if (this.destroyed) return false;
    if (!initial && !visibleSize) return true;
    try {
      const frame = evaluateRuntimeValues(this.asset, this.artboard.id, this.values(), this.clock);
      if (visibleSize) this.renderer.render(this.artboard, frame, this.view(), this.background);
      this.shown = frame;
      return true;
    } catch (error) {
      if (initial) throw error;
      this.wantPlay = false;
      this.schedule();
      this.emit('error', asError(error));
      return false;
    }
  }
}
