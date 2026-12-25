import { decomposeTransform, keyChannel, movedTime, sortMovedKeys } from '../animation/authoring.ts';
import { numberedName } from './names.ts';
import type { KeyReference } from '../animation/authoring.ts';
import { insertSample, isColorProperty, isPivotProperty, isSettledProperty, isShapeProperty, isTransformProperty, isUnitProperty, MAX_EASING_Y, MIN_EASING_Y, sameKeyTime, sampleTrack, stepSignChanges } from '../animation/clips.ts';
import type { AnimationClip, ChannelProperty, Easing, Keyframe, Track } from '../animation/clips.ts';
import { captureTransformKeys, localPivot, setPivot, stageArtworkKeys, stageBoneKeys } from '../animation/stage-authoring.ts';
import type { Affine, Point } from '../math/affine.ts';
import { hexColor, solidColor } from '../scene/color.ts';
import type { BoneEdit, RigSelection } from '../rig/authoring.ts';
import type { ProjectTimeline } from '../project/types.ts';
import type { ArtworkDocument } from './document.ts';

export interface TimelineControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly onAnimate: () => void;
  readonly onClipSwitch: (doc: ArtworkDocument) => void;
  readonly showPivot: (center: boolean | null) => void;
  readonly selectionCenter: () => Point | null;
  readonly onCommand: (label: string, command: (doc: ArtworkDocument) => boolean) => void;
  readonly onPreview: () => void;
  readonly onError: (error: unknown) => void;
  /** A field got a new value; an error about the previous one no longer applies. */
  readonly onRetry: () => void;
  readonly prepare: () => boolean;
  readonly onGestureState: (active: boolean) => void;
  readonly onCommit: () => void;
  /** What a finished drag changed. */
  readonly onMessage: (text: string) => void;
  /** Clicking an object row in the timeline selects that bone or artwork. */
  readonly onSelectTarget?: (target: { readonly target: 'bone' | 'artwork'; readonly id: string }) => void;
}

const MAX_LANE_WIDTH = 15_000_000;
/** Named curves in the Easing list, as cubic X1, Y1, X2, Y2. */
const EASING_PRESETS: Readonly<Record<string, readonly [number, number, number, number]>> = {
  'ease-in': [0.42, 0, 1, 1], 'ease-out': [0, 0, 0.58, 1], 'ease-in-out': [0.42, 0, 0.58, 1], overshoot: [0.34, 1.56, 0.64, 1],
};

type Target = { readonly target: 'bone' | 'artwork'; readonly id: string };
type Property = ChannelProperty;
/** Channels whose stored name would puzzle a reader. */
const CHANNEL_NAMES: Partial<Record<Property, string>> = { ikMix: 'IK blend', fill: 'fill color', stroke: 'stroke color', order: 'draw order' };
interface SelectedKey { readonly track: Track; readonly key: Keyframe; readonly ref: KeyReference }
/** What the channel field edits. `value: null` records each target's own sampled value. */
interface ChannelEdit {
  readonly targets: readonly Target[];
  readonly property: Property;
  readonly value: number | null;
  /** Material rotation/scale centers, measured before the typed value moved anything. */
  readonly pivots: ReadonlyMap<string, Point>;
}
/** A typed value: shown on the stage at `time`, not authored until it is keyed. */
interface PendingValue extends ChannelEdit {
  readonly value: number;
  readonly keys: ReadonlySet<string>;
  readonly context: string;
  readonly time: number;
  /** The previewed clip, or why this value cannot be keyed. */
  readonly clip: AnimationClip | null;
  readonly error: string | null;
}
const CHANNEL_LABELS: Partial<Record<Property, string>> = { x: 'X', y: 'Y', rotation: 'Rotation °', scaleX: 'Scale X', scaleY: 'Scale Y', opacity: 'Opacity', ikMix: 'IK blend', fill: 'Fill', stroke: 'Stroke', order: 'Draw order' };
function shapeName(doc: ArtworkDocument | null, id: string, property: Property): string | null {
  if (!isShapeProperty(property)) return null;
  const node = doc?.nodes.get(id);
  return (node?.kind === 'path' && node.shapes?.find(shape => property === `shape:${shape.id}`)?.name) || 'Shape key';
}
const matchesTrack = (track: Track, target: Target, property: Property): boolean =>
  track.target === target.target && track.id === target.id && track.property === property;

function element<T extends HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error('Missing workspace element: ' + id);
  return result as T;
}
function number(value: number): string { return String(Number(value.toFixed(6))); }
function identity(track: Track, time: number): string { return JSON.stringify([track.target, track.id, track.property, time]); }
function displayValue(property: Property, value: number): number { return property === 'rotation' ? value * 180 / Math.PI : value; }
function authoredValue(property: Property, value: number): number { return property === 'rotation' ? value * Math.PI / 180 : value; }

/** Timeline settings and previews are view state; all authored edits use shared document history. */
export class TimelineControls {
  private readonly options: TimelineControlsOptions;
  private readonly abort = new AbortController();
  private readonly panel = element('timeline-panel');
  private readonly animate = element<HTMLButtonElement>('mode-animate');
  private readonly clips = element<HTMLSelectElement>('timeline-clip');
  private readonly name = element<HTMLInputElement>('timeline-clip-name');
  private readonly duration = element<HTMLInputElement>('timeline-duration');
  private readonly eventName = element<HTMLInputElement>('timeline-event-name');
  private readonly eventList = element<HTMLSelectElement>('timeline-event-list');
  private readonly removeEvent = element<HTMLButtonElement>('timeline-event-remove');
  private eventClip: AnimationClip | null = null;
  private readonly fpsInput = element<HTMLInputElement>('timeline-fps');
  private readonly frame = element<HTMLInputElement>('timeline-frame');
  private readonly seconds = element<HTMLInputElement>('timeline-seconds');
  private readonly time = element<HTMLOutputElement>('timeline-time');
  private readonly play = element<HTMLButtonElement>('timeline-play');
  private readonly loop = element<HTMLInputElement>('timeline-loop');
  private readonly speedInput = element<HTMLInputElement>('timeline-speed');
  private readonly targetOutput = element<HTMLOutputElement>('timeline-target');
  private readonly property = element<HTMLSelectElement>('timeline-property');
  private readonly pivot = element<HTMLSelectElement>('timeline-pivot');
  /** Imported artwork usually has its origin at the artboard corner, so new tracks turn and scale about the center. */
  private defaultPivot = 'center';
  private readonly value = element<HTMLInputElement>('timeline-key-value');
  /** Picker for color channels. The number field stays the one value every command reads. */
  private readonly color = element<HTMLInputElement>('timeline-key-color');
  private readonly tracks = element('timeline-tracks');
  private readonly keyFrame = element<HTMLInputElement>('timeline-key-frame');
  private readonly keyTime = element<HTMLInputElement>('timeline-key-time');
  private readonly easing = element<HTMLSelectElement>('timeline-easing');
  private readonly cubic = ['x1', 'y1', 'x2', 'y2'].map(part => element<HTMLInputElement>('timeline-cubic-' + part));
  private document: ArtworkDocument | null = null;
  private clipId: string | null = null;
  private playhead = 0;
  /** Playing time since playback started, which runs on when the clip loops. */
  private elapsed = 0;
  private fps = 24;
  private speed = 1;
  private selected = new Set<string>();
  private valueContext = '';
  private targetContext = '';
  private clipContext: AnimationClip | null = null;
  private trackContext = '';
  private running = false;
  private request = 0;
  private originTime = 0;
  /** Apply sends a value only after the user edits the field; otherwise easing-only edits keep each key's value. */
  private pending: PendingValue | null = null;
  /** The chosen channel of every selected target; missing tracks sit at rest. */
  private channels: { readonly target: Target; readonly track: Track | undefined; readonly rest: number }[] = [];
  private readonly deletedViews = new WeakMap<readonly AnimationClip[], ProjectTimeline>();
  private originSeconds = 0;
  private readonly autoKey = element<HTMLInputElement>('timeline-auto-key');
  private readonly snap = element<HTMLInputElement>('timeline-snap');
  private readonly zoom = element<HTMLInputElement>('timeline-zoom');
  private readonly ruler = element('timeline-time-ruler');
  private readonly curve = document.getElementById('timeline-curve') as unknown as SVGSVGElement;
  private zoomLevel = 120;
  private tickPage = '';
  /** Zoom as shown. Very long clips stay narrower than the widest element every browser can lay out. */
  private get pixelsPerSecond(): number { return Math.min(this.zoomLevel, MAX_LANE_WIDTH / (this.clip()?.duration ?? 2)); }
  private readonly collapsed = new Set<string>();
  private graphVisible = false;
  private readonly graphToggle = element<HTMLButtonElement>('timeline-graph-toggle');
  private graphRange: readonly [number, number] = [0, 1];
  private graphEdit: { range: readonly [number, number]; pointer: number; x: number; y: number; clip: AnimationClip; trackIndex: number; time: number; value: number; handle: 0 | 1 | 2;
    scale: number; moved: boolean; valid: boolean; selection: Set<string>; lastX: number; lastY: number } | null = null;
  private marquee: { pointer: number; x: number; y: number; additive: boolean; base: Set<string>; box: HTMLDivElement } | null = null;
  private staged: AnimationClip | null = null;
  private stagedBase: AnimationClip | null = null;
  private stageEdit: { clip: AnimationClip; authored: AnimationClip; draft: AnimationClip | null; auto: boolean; ids: readonly string[]; center: Point | null } | null = null;
  private copied: { document: ArtworkDocument; keys: readonly { track: Track; key: Keyframe }[] } | null = null;
  private pointerEdit: { pointer: number; x: number; clip: AnimationClip; keys: SelectedKey[]; duplicate: boolean; moved: boolean; valid: boolean; clickSelection: string | null; clickMembers: readonly string[] } | null = null;
  private scrubbing: number | null = null;
  private curveEdit: { pointer: number; index: number; values: string[]; easing: string; moved: boolean } | null = null;

  constructor(options: TimelineControlsOptions) {
    this.options = options;
    try {
      if (localStorage.getItem('rigleaf.rotationPivot') === 'origin') this.defaultPivot = 'origin';
    } catch { /* Storage may be disabled; authored pivots live in the project. */ }
    const { signal } = this.abort;
    const on = (id: string, action: () => void): void => {
      element(id).addEventListener('click', () => this.guard(action), { signal });
    };
    const change = (input: HTMLElement, action: () => void): void => {
      input.addEventListener('change', () => { this.options.onRetry(); this.guard(action); }, { signal });
    };
    on('mode-animate', () => {
      if (!this.options.getDocument() || !this.prepare()) return;
      this.options.onAnimate();
      this.render();
    });
    on('timeline-create', () => this.createClip(this.name.value.trim()));
    on('timeline-duplicate-clip', () => {
      const source = this.clip();
      if (!source) return;
      this.command(`Clip “${source.name}” duplicated.`, doc => doc.duplicateClip(source.id), () => {
        const clips = this.options.getDocument()!.clips;
        this.clipId = clips[clips.findIndex(clip => clip.id === source.id) + 1]!.id;
        this.selected.clear();
      });
    });
    const rename = (): void => {
      const id = this.clipId, name = this.name.value;
      if (id) this.command(`Clip renamed to “${name.trim()}”.`, doc => doc.renameClip(id, name));
    };
    on('timeline-rename', rename);
    this.name.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.guard(rename); }
    }, { signal });
    on('timeline-delete-clip', () => {
      const id = this.clipId;
      if (id) this.command(`Clip “${this.clip()!.name}” deleted. Undo brings it back.`, doc => {
        const before = doc.clips, view = this.projectState();
        if (!doc.deleteClip(id)) return false;
        this.deletedViews.set(before, view);
        return true;
      });
    });
    change(this.clips, () => {
      if (!this.prepare()) { this.render(); return; }
      const id = this.clips.value;
      this.promote();
      if (!this.hasPreview) this.selectClip(id);
      else void this.resolvePreview().then(ok => { if (ok) this.selectClip(id); else this.render(); });
    });
    change(this.duration, () => {
      const id = this.clipId, clip = this.clip();
      if (!id || !clip) return;
      // A rejected length must not look accepted.
      const settle = (): void => {
        this.duration.value = number(this.clip()?.duration ?? clip.duration);
        this.duration.removeAttribute('aria-invalid');
      };
      const apply = (duration: number): void => {
        this.command(`Clip length set to ${number(duration)} s.`, doc => doc.setClipDuration(id, duration));
      };
      try {
        const duration = this.readNumber(this.duration, 0, true);
        if (this.hasPreview) void this.resolvePreview().then(ok => { if (ok) this.guard(() => apply(duration)); settle(); });
        else apply(duration);
      } finally { if (!this.hasPreview) settle(); }
    });
    const addEvent = (): void => {
      const id = this.clipId;
      if (!id) return;
      const event = { time: this.playhead, name: this.eventName.value };
      this.command(`Event “${event.name.trim()}” added at ${number(event.time)} s.`, doc => doc.addClipEvent(id, event), () => { this.eventName.value = ''; });
    };
    on('timeline-event-add', addEvent);
    this.eventName.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      this.guard(addEvent);
    }, { signal });
    change(this.eventList, () => this.selectEvent(this.eventList.value));
    this.ruler.addEventListener('click', event => {
      const index = (event.target as Element).closest<HTMLElement>('[data-event-index]')?.dataset.eventIndex;
      if (index !== undefined) this.guard(() => this.selectEvent(index));
    }, { signal });
    on('timeline-event-remove', () => {
      const id = this.clipId, index = this.eventList.value;
      if (id && index !== '') this.command('Event removed.', doc => doc.removeClipEvent(id, Number(index)));
    });
    change(this.fpsInput, () => {
      if (!this.prepare()) return;
      this.fps = this.setting(this.fpsInput, this.fps);
      if (this.selected.size) this.keyFrame.value = number(this.readNumber(this.keyTime, 0) * this.fps);
      this.render();
    });
    change(this.speedInput, () => {
      if (!this.prepare()) return;
      this.speed = this.setting(this.speedInput, this.speed);
    });
    change(this.loop, () => { this.prepare(); });
    change(this.frame, () => this.seek(this.frameTime(this.setting(this.frame, this.playhead * this.fps))));
    this.seconds.addEventListener('input', () => this.guard(() => this.seek(this.readNumber(this.seconds, 0))), { signal });
    on('timeline-play', () => this.togglePlayback());
    change(this.pivot, () => {
      const mode = this.pivot.value, tracked = this.channels.filter(channel => channel.track);
      // Changing one track is an undoable edit; only a choice for a new track becomes the default.
      if (!tracked.length) {
        this.defaultPivot = mode;
        try { localStorage.setItem('rigleaf.rotationPivot',mode); } catch { /* Session only. */ }
        const edit = this.pending;
        if (edit) this.pending = { ...edit, ...this.buildEdit(edit, edit.time) };
        this.render(); this.options.onPreview();
        return;
      }
      this.command('Pivot changed.', doc => {
        const points = this.materialPivots(tracked.map(channel => channel.target));
        let clip = this.clip()!;
        for (const { target, track } of tracked) {
          const point = mode === 'center' ? points.get(target.id) : null;
          if (point === undefined) throw new Error('Show the selected layers to set their pivot.');
          if (isPivotProperty(track!.property)) clip = setPivot(clip,target.id,track!.property,point);
        }
        return doc.setClipKeys(clip,'Change pivot');
      });
    });
    change(this.snap, () => this.renderTransport());
    change(this.property, () => {
      if (!this.prepare()) return;
      this.promote();
      this.selected.clear();
      this.valueContext = '';
      this.render();
      this.options.onPreview();
    });
    change(this.keyFrame, () => {
      if (!this.prepare()) return;
      this.keyTime.value = String(this.frameTime(this.readNumber(this.keyFrame, 0)));
    });
    change(this.keyTime, () => {
      if (!this.prepare()) return;
      this.keyFrame.value = number(this.readNumber(this.keyTime, 0) * this.fps);
    });
    const insertKey = (): void => {
      const targets = this.targets();
      if ((!this.clipId && !this.staged) || !targets.length) return;
      if (this.pending) this.readNumber(this.value);
      const time = this.prepareRecording();
      // Without a typed value, sample every layer; never round-trip the formatted field.
      this.recordChannels(this.pending ?? {
        targets, property: this.property.value as Property, value: null, pivots: this.materialPivots(targets),
      }, time);
    };
    on('timeline-insert-key', insertKey);
    on('timeline-move-keys', () => this.moveKeys(false));
    on('timeline-duplicate-keys', () => this.moveKeys(true));
    on('timeline-delete-keys', () => this.deleteKeys());
    this.value.addEventListener('input', () => this.guard(() => {
      this.pause();
      const targets = this.targets(), property = (this.selectedKeys()[0]?.track.property ?? this.property.value) as Property;
      const edit = { targets, property, value: authoredValue(property, this.value.valueAsNumber),
        pivots: this.pending?.pivots ?? this.materialPivots(targets), keys: new Set(this.selected), context: this.editContext(), time: this.playhead };
      this.pending = { ...edit, ...this.buildEdit(edit, edit.time) };
      this.renderOverride();
      this.options.onPreview();
    }), { signal });
    this.color.addEventListener('input', () => {
      this.value.value = String(parseInt(this.color.value.slice(1), 16));
      this.value.dispatchEvent(new Event('input'));
    }, { signal });
    const applyKeys = (): void => {
      const id = this.clipId, keys = this.selectedKeys();
      if (!id || !keys.length) return;
      const easing = this.readEasing();
      const property = keys[0]!.track.property;
      const change = this.pending && keys.every(entry => entry.track.property === property)
        ? { value: authoredValue(property, this.readNumber(this.value)), easing } : { easing };
      const held = typeof easing === 'object' && [easing.y1, easing.y2].some(y => y < 0 || y > 1) && keys.some(entry => isSettledProperty(entry.track.property));
      const switched = easing !== 'stepped' && keys.some(entry => entry.track.property === 'order');
      this.command(held ? 'Keys updated. Opacity, color and IK blend cannot overshoot, so they settle at their keys.'
        : switched ? 'Keys updated. Draw order always changes at its key.' : 'Keys updated.',
        doc => doc.updateKeys(id, keys.map(entry => entry.ref), change), () => this.resetValue(), !this.staged);
    };
    on('timeline-apply-keys', applyKeys);
    // Easing takes effect as soon as it is chosen; without selected keys it is the choice for the next key.
    change(this.easing, () => {
      const [x1, y1, x2, y2] = this.cubic.map(input => Number(input.value));
      // A straight curve would move exactly like Linear, so Cubic starts from a smooth one.
      const preset = EASING_PRESETS[this.easing.value] ?? (this.easing.value === 'cubic' && x1 === y1 && x2 === y2 ? EASING_PRESETS['ease-in-out'] : undefined);
      if (preset) this.fillCurve(preset);
      this.renderEasing(); applyKeys();
    });
    for (const input of this.cubic) change(input, applyKeys);
    for (const input of [this.keyFrame, this.keyTime]) input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || !this.selected.size) return;
      event.preventDefault();
      this.guard(() => {
        if (input === this.keyFrame) this.keyTime.value = String(this.frameTime(this.readNumber(this.keyFrame, 0)));
        this.moveKeys(false);
      });
    }, { signal });
    // Enter commits like every number field: to the selected keys, or as a key at the playhead.
    for (const field of [this.value, this.color]) field.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || !this.pending) return;
      event.preventDefault();
      this.guard(() => {
        if (this.pending!.keys.size) applyKeys();
        else if (this.autoKey.checked) insertKey();
        else { this.readNumber(this.value); this.promote(); this.render(); this.options.onPreview(); }
      });
    }, { signal });
    on('timeline-set-key', () => this.setStageKeys());
    change(this.zoom, () => {
      this.zoomLevel = this.setting(this.zoom, this.zoomLevel);
      this.trackContext = '';
      this.renderTracks(this.clip());
      this.renderTransport();
    });
    change(this.autoKey, () => {
      this.autoKey.closest('label')!.classList.toggle('is-active', this.autoKey.checked);
      this.render();
    });
    this.tracks.addEventListener('pointerdown', event => this.guard(() => {
      if (this.hasPreview) { void this.resolvePreview(); return; }
      const target = event.target as Element;
      const toggle = target.closest<HTMLElement>('[data-group-toggle]'), name = target.closest<HTMLElement>('[data-group-name]');
      if (toggle) { const group = toggle.dataset.groupToggle!; if (!this.collapsed.delete(group)) this.collapsed.add(group); this.render(); return; }
      if (name) {
        const [kind, ...rest] = name.dataset.groupName!.split('|');
        this.options.onSelectTarget?.({ target: kind as 'bone' | 'artwork', id: rest.join('|') }); return;
      }
      if (target.closest('[data-graph-key],[data-graph-handle]')) this.beginGraphEdit(event);
      else if (target.closest('[data-key],[data-summary]')) this.beginKeyDrag(event);
      else if (event.button === 0 && target.closest('.timeline-track-keys') && !target.closest('.timeline-graph-lane')) this.beginMarquee(event);
    }), { signal });
    this.tracks.addEventListener('pointermove', event => this.guard(() => {
      if (this.graphEdit) this.dragGraph(event); else if (this.marquee) this.dragMarquee(event); else this.dragKeys(event);
    }), { signal });
    this.tracks.addEventListener('pointerup', event => {
      if (this.graphEdit?.pointer === event.pointerId) this.guard(() => {
        this.dragGraph(event);
        this.finishGraph(false);
      });
      else if (this.marquee?.pointer === event.pointerId) this.finishMarquee(false);
      else if (this.pointerEdit?.pointer === event.pointerId) this.guard(() => this.finishKeyDrag(false));
    }, { signal });
    this.tracks.addEventListener('pointercancel', () => { this.finishGraph(true); this.finishMarquee(true); this.finishKeyDrag(true); }, { signal });
    this.tracks.addEventListener('lostpointercapture', () => { this.finishGraph(true); this.finishMarquee(true); this.finishKeyDrag(true); }, { signal });
    this.graphToggle.addEventListener('click', () => {
      this.graphVisible = !this.graphVisible;
      this.trackContext = '';
      this.render();
      const graph = this.graphVisible ? this.tracks.querySelector('.timeline-graph-row') : null;
      if (!graph) return;
      // With room to spare keep the clip controls in view; a cramped panel centres the graph instead.
      const roomy = this.tracks.closest('.timeline-content')!.clientHeight >= 1.5 * graph.clientHeight;
      graph.scrollIntoView({block:roomy ? 'nearest' : 'center', inline:'nearest'});
    }, { signal });
    // Ctrl / Cmd + wheel zooms time around the pointer; plain wheel keeps native scrolling.
    this.tracks.parentElement!.addEventListener('wheel', event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const scroller = this.tracks.parentElement!, ticks = this.ruler.querySelector('.timeline-ruler-ticks');
      if (!ticks) return;
      const at = (event.clientX - ticks.getBoundingClientRect().left) / this.pixelsPerSecond;
      const next = Math.max(Number(this.zoom.min), Math.min(Number(this.zoom.max), Math.round(this.pixelsPerSecond * Math.exp(-event.deltaY * 0.002))));
      const before = this.pixelsPerSecond;
      this.zoomLevel = next; this.zoom.value = String(Math.round(next));
      this.render();
      scroller.scrollLeft += at * (this.pixelsPerSecond - before);
    }, { signal, passive: false });
    this.tracks.parentElement!.addEventListener('scroll', () => this.renderTicks(), { signal, passive: true });
    const resized = new ResizeObserver(() => this.renderTicks());
    resized.observe(this.tracks.parentElement!);
    signal.addEventListener('abort', () => resized.disconnect(), { once: true });
    this.ruler.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !this.clip() || (event.target as Element).closest('[data-event-index]')) return;
      this.scrubbing = event.pointerId;
      this.ruler.setPointerCapture(event.pointerId);
      this.guard(() => this.scrubRuler(event));
    }, { signal });
    this.ruler.addEventListener('pointermove', event => { if (this.scrubbing === event.pointerId) this.guard(() => this.scrubRuler(event)); }, { signal });
    const stopScrub = (): void => { this.scrubbing = null; };
    this.ruler.addEventListener('pointerup', stopScrub, { signal });
    this.ruler.addEventListener('pointercancel', stopScrub, { signal });
    this.curve.addEventListener('pointerdown', event => this.beginCurve(event), { signal });
    this.curve.addEventListener('pointermove', event => this.dragCurve(event), { signal });
    this.curve.addEventListener('pointerup', () => this.guard(() => this.finishCurve(false)), { signal });
    this.curve.addEventListener('pointercancel', () => this.finishCurve(true), { signal });
    this.curve.addEventListener('lostpointercapture', () => this.finishCurve(true), { signal });
    this.cubic.forEach(input => input.addEventListener('input', () => this.renderCurve(), { signal }));
    this.tracks.addEventListener('click', event => this.guard(() => this.selectKey(event)), { signal });
    // Timeline controls never invoke the workspace's artwork/bone shortcuts, except global save and undo/redo.
    this.panel.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y', 's'].includes(event.key.toLowerCase())) return;
      if (event.shiftKey && event.key.toLowerCase() === 'f' && !(event.target instanceof HTMLInputElement)) return;
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        if (this.revertValue()) return;
        this.finishKeyDrag(true); this.finishCurve(true); this.finishGraph(true); this.finishMarquee(true);
        this.discardStagePreview();
        return;
      }
      if (!(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLSelectElement)) {
        if (event.defaultPrevented) return;
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault();
          this.guard(() => this.deleteKeys());
        } else if (event.key === ' ' && event.target === this.panel) {
          event.preventDefault();
          this.playPause();
        } else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
          event.preventDefault();
          this.guard(() => this.selectAllKeys());
        } else if (this.stepPlayhead(event, true)) event.preventDefault();
      }
    }, { signal });
    this.panel.addEventListener('pointerdown', event => {
      if (event.target !== this.play) this.pause();
    }, { signal });
    this.panel.addEventListener('focusin', event => {
      if (event.target !== this.play && event.target !== this.panel) this.pause();
    }, { signal });
    this.panel.addEventListener('input', event => {
      if (event.target !== this.seconds) this.pause();
    }, { signal });
    for (const id of ['mode-setup', 'mode-pose']) element(id).addEventListener('click', () => this.pause(), { signal });
    window.addEventListener('blur', () => this.pause(), { signal });
    window.addEventListener('pagehide', () => this.pause(), { signal });
    window.addEventListener('beforeunload', event => {
      if (this.hasPreview) { event.preventDefault(); event.returnValue = true; }
    }, { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.pause(); }, { signal });
    window.addEventListener('blur', () => { this.finishKeyDrag(true); this.finishCurve(true); this.finishGraph(true); this.finishMarquee(true); }, { signal });
    this.render();
  }

  /** Seconds for artboards placed in this one. They keep their own loops while this clip repeats. */
  get clock(): number { return this.running ? this.elapsed : this.playhead; }

  get preview(): { clipId: string; seconds: number; loop: boolean } | null {
    const doc = this.options.getDocument();
    if (!doc?.animating || doc !== this.document) return null;
    const clip = this.staged ?? this.clip() ?? (this.stageEdit && doc.clips[0]);
    // Scrubbed final frames remain inclusive; playback already wraps loop time.
    return clip ? { clipId: clip.id, seconds: this.playhead, loop: false } : null;
  }
  get playing(): boolean { return this.running; }
  /** Unrecorded motion on the stage: a manual draft, or a value typed at this frame. */
  get previewClip(): AnimationClip | null {
    const edit = this.pending;
    return edit?.clip && !this.running && edit.time === this.playhead ? edit.clip : this.staged;
  }
  /** True while a draft or typed value would be lost by leaving the clip. */
  get hasPreview(): boolean { return this.staged !== null || !!this.pending?.clip; }

  /** What a layer's channel shows at the playhead, including a value that is not keyed yet. */
  channelValue(id: string, property: Property): number {
    const track = (this.previewClip ?? this.clip())?.tracks.find(candidate => matchesTrack(candidate, { target: 'artwork', id }, property));
    return track ? sampleTrack(track.keys, this.playhead, false, property) : this.restValue({ target: 'artwork', id }, property);
  }
  /** Same as typing into the channel field for the selected layer; `finish` keys it, or keeps a draft without auto-key. */
  editChannel(property: Property, value: number, finish: boolean): void {
    if (!this.clip()) this.guard(() => this.createClip(''));
    if (this.property.value !== property || this.selected.size) {
      this.property.value = property;
      this.property.dispatchEvent(new Event('change'));
    }
    this.value.value = String(displayValue(property, value));
    this.value.dispatchEvent(new Event('input'));
    if (finish) this.value.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  }

  /** Drop a typed value without touching drafts or history. False when nothing was typed. */
  revertValue(): boolean {
    if (!this.pending) return false;
    this.resetValue();
    this.render();
    this.options.onPreview();
    return true;
  }

  restoreDeletedClip(): void {
    const doc = this.options.getDocument();
    const view = doc && this.deletedViews.get(doc.clips);
    if (view?.clipId) this.selectClip(view.clipId,view.seconds);
  }

  selectClip(id: string, seconds = 0): void {
    this.clipId = id; this.playhead = seconds; this.selected.clear();
    this.render(); this.options.onPreview();
  }

  async resolvePreview(): Promise<boolean> {
    if (this.pending) { this.promote(); this.render(); this.options.onPreview(); }
    if (!this.staged) return true;
    const dialog = element<HTMLDialogElement>('preview-dialog');
    if (dialog.open) return false;
    dialog.returnValue = 'cancel';
    // ES2023 target, as in the other confirmation dialogs.
    await new Promise<void>(resolve => {
      dialog.addEventListener('close', () => resolve(), {once:true,signal:this.abort.signal});
      dialog.showModal();
    });
    if (dialog.returnValue === 'discard') this.discardStagePreview();
    else if (dialog.returnValue === 'record') this.guard(() => this.setStageKeys());
    else return false;
    return !this.staged;
  }

  discardStagePreview(): void {
    this.staged = null; this.stagedBase = null;
    this.resetValue();
    this.render(); this.options.onPreview();
  }

  /** End view-only and authored previews before switching the owning artboard. */
  cancelInteractions(): void {
    this.pause();
    this.finishKeyDrag(true);
    this.finishCurve(true);
    this.finishGraph(true);
    this.finishMarquee(true);
    const pointer = this.scrubbing;
    this.scrubbing = null;
    if (pointer !== null && this.ruler.hasPointerCapture(pointer)) this.ruler.releasePointerCapture(pointer);
    if (this.stageEdit) {
      this.options.getDocument()?.cancelGesture();
      this.stageEdit = null;
      this.options.onGestureState(false);
    }
    this.render();
    this.options.onPreview();
  }

  artworkGesture(phase: 'start' | 'preview' | 'commit' | 'cancel', delta: Affine, turn = 0): boolean {
    return this.stageGesture(phase, null, clip => {
      const doc = this.options.getDocument()!;
      const { ids, center } = this.stageEdit!;
      return stageArtworkKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, this.playhead, ids, delta, center, turn);
    });
  }

  boneGesture(phase: 'start' | 'preview' | 'commit' | 'cancel', selection: RigSelection, edit: BoneEdit, turn = 0): boolean {
    return this.stageGesture(phase, { target: 'bone', id: selection.id }, clip => {
      const doc = this.options.getDocument()!;
      return stageBoneKeys(doc.scene, doc.rig, doc.bindings, doc.weightedBindings, clip, this.playhead, selection.id, edit, turn);
    });
  }

  private stageGesture(phase: 'start' | 'preview' | 'commit' | 'cancel', target: Target | null, edit: (clip: AnimationClip) => AnimationClip): boolean {
    const doc = this.options.getDocument();
    if (!doc?.animating) return false;
    try {
      if (phase === 'start') {
        if (!this.prepare()) return false;
        // Dragging continues from what is on the stage, including a typed value.
        this.promote();
        this.prepareRecording();
        // A first clip belongs to this gesture, not a separate history command.
        const authored = doc.beginClipGesture(this.clipId, target ? 'Pose animation bone' : 'Transform animation artwork');
        const auto = this.autoKey.checked;
        this.stageEdit = { clip: this.staged ?? authored, authored, draft: this.staged, auto, ids: doc.selection,
          center: target ? null : this.options.selectionCenter() };
        if (auto) { this.staged = null; this.stagedBase = null; }
        this.options.onGestureState(true);
        return true;
      }
      const gesture = this.stageEdit;
      if (!gesture) return false;
      const clip = phase === 'cancel' ? gesture.clip : edit(gesture.clip);
      let message = '';
      // A click that moved nothing must not record an earlier draft.
      if (phase === 'cancel' || (phase === 'commit' && clip === gesture.clip)) {
        doc.cancelGesture();
        this.staged = gesture.draft;
        this.stagedBase = gesture.draft ? this.clip() : null;
      } else {
        // Validate previews through the shared authoring boundary in both keying modes.
        doc.previewClip(clip);
        if (!gesture.auto) {
          doc.previewClip(gesture.authored);
          this.staged = clip === gesture.clip ? gesture.draft : clip;
          this.stagedBase = this.staged ? this.clip() : null;
        }
        if (phase === 'preview') { this.options.onPreview(); return true; }
        const subject = target ? 'Bone' : 'Artwork';
        if (gesture.auto) {
          if (doc.commitGesture()) message = `${subject} keyed at ${number(this.playhead)} s.`;
          this.staged = null; this.stagedBase = null;
        } else { doc.cancelGesture(); message = `${subject} changed in the preview. Key transform to keep it.`; }
      }
      this.stageEdit = null;
      this.options.onGestureState(false);
      this.render();
      this.options.onCommit();
      if (message) this.options.onMessage(message);
      return true;
    } catch (error) {
      doc.cancelGesture();
      this.staged = this.stageEdit?.draft ?? null;
      this.stagedBase = this.staged ? this.clip() : null;
      this.stageEdit = null;
      this.options.onGestureState(false);
      this.options.onCommit();
      this.options.onError(error);
      return false;
    }
  }


  private get centered(): boolean {
    return !this.pivot.disabled && this.pivot.value === 'center';
  }

  /** Selection center in each layer's own coordinates. Fixed to the artwork, so it holds at every frame. */
  private materialPivots(targets: readonly Target[]): Map<string, Point> {
    const points = new Map<string, Point>(), doc = this.options.getDocument()!, clip = this.staged ?? this.clip();
    if (!clip || targets[0]?.target !== 'artwork') return points;
    const center = this.options.selectionCenter();
    if (center) for (const { id } of targets) {
      points.set(id, localPivot(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,clip,this.playhead,id,center));
    }
    return points;
  }

  /** Key one channel of every target. Existing tracks keep their pivot; new ones use the chosen default. */
  private applyChannel(clip: AnimationClip, edit: ChannelEdit, time: number): AnimationClip {
    const doc = this.options.getDocument()!, { property } = edit;
    for (const target of edit.targets) {
      const track = clip.tracks.find(candidate => matchesTrack(candidate, target, property));
      const value = edit.value ?? (track ? sampleTrack(track.keys, time, false, property) : this.restValue(target, property));
      const easing = track?.keys.find(key => sameKeyTime(key.time, time))?.easing ?? this.readEasing();
      clip = keyChannel(doc.scene, doc.rig, clip, target.target, target.id, property, { time, value, easing });
      const point = !track && this.defaultPivot === 'center' ? edit.pivots.get(target.id) : undefined;
      if (point && isPivotProperty(property)) clip = setPivot(clip, target.id, property, point);
    }
    return clip;
  }

  /** The clip a typed value would produce, or the reason it cannot be keyed. */
  private buildEdit(edit: Omit<PendingValue, 'clip' | 'error'>, time: number): Pick<PendingValue, 'clip' | 'error'> {
    const doc = this.options.getDocument(), base = this.staged ?? this.clip();
    if (!doc || !base) return { clip: null, error: 'Create a clip to key this value' };
    if (!Number.isFinite(edit.value)) return { clip: null, error: 'Enter a number' };
    try {
      for (const target of edit.targets) doc.requireKeyTarget(target.target, target.id, edit.property);
      const clip = edit.keys.size ? { ...base, tracks: base.tracks.map(track => track.property !== edit.property ? track : { ...track,
        keys: stepSignChanges(track.property, track.keys.map(key => edit.keys.has(identity(track, key.time)) ? { ...key, value: edit.value } : key)) } as Track) }
        : this.applyChannel(base, edit, time);
      doc.validateClips([clip]);
      return { clip, error: null };
    } catch (error) { return { clip: null, error: error instanceof Error ? error.message : String(error) }; }
  }

  /** Turn a typed value into a manual draft, so moving on to another channel, layer or key cannot lose it. */
  private promote(): void {
    const edit = this.pending;
    if (!edit) return;
    this.resetValue();
    if (!edit.keys.size) this.playhead = this.recordingTime();
    const { clip, error } = edit.time === this.playhead ? edit : this.buildEdit(edit, this.playhead);
    if (clip) { this.staged = clip; this.stagedBase = this.clip(); }
    else this.options.onError(new Error(`Typed value discarded. ${error}`));
  }

  private resetValue(): void {
    this.pending = null;
    this.valueContext = '';
    this.value.removeAttribute('aria-invalid');
  }

  private recordChannels(edit: ChannelEdit, time: number): void {
    const base = this.clip(), draft = this.staged ?? base!;
    if (!this.staged && edit.value === null && edit.targets.every(target => base!.tracks.some(track =>
      matchesTrack(track, target, edit.property) && track.keys.some(key => sameKeyTime(key.time, time))))) return;
    const keyed = this.applyChannel(draft, edit, time);
    const affected = (track: Track): boolean => edit.targets.some(target => matchesTrack(track, target, edit.property));
    // Stage edits path-copy only changed tracks. Keep other edits over the new
    // authored snapshot, never the old one (otherwise a later commit undoes this key).
    const remaining = this.staged ? draft.tracks.filter(track => !affected(track) && !base?.tracks.includes(track)) : [];
    const commit = this.overlayTracks(base ?? { ...draft, tracks: [] }, keyed.tracks.filter(affected));
    this.command(`Key added at ${number(time)} s.`, doc => doc.setClipKeys(commit, 'Insert key'), () => this.keepDraft(remaining), true);
  }

  private keepDraft(remaining: readonly Track[]): void {
    this.resetValue();
    this.staged = this.stagedBase = null;
    if (!remaining.length) return;
    const authored = this.clip()!;
    this.stagedBase = authored;
    this.staged = this.overlayTracks(authored,remaining);
  }

  private overlayTracks(base: AnimationClip, edits: readonly Track[]): AnimationClip {
    const tracks = [...base.tracks];
    for (const edit of edits) {
      const index = tracks.findIndex(track => track.id === edit.id && track.target === edit.target && track.property === edit.property);
      if (index < 0) tracks.push(edit); else tracks[index] = edit;
    }
    return { ...base, tracks };
  }

  private setStageKeys(): void {
    const doc = this.options.getDocument(), targets = this.targets();
    if (!doc) return;
    let clip = this.staged ?? this.clip();
    if (!clip) return;
    if (this.pending) this.readNumber(this.value);
    const time = this.prepareRecording();
    if (this.pending) clip = this.applyChannel(clip, this.pending, time);
    if (!this.staged) {
      if (!targets.length) return;
      const centers = this.defaultPivot === 'center' ? this.pending?.pivots ?? this.materialPivots(targets) : undefined;
      clip = captureTransformKeys(doc.scene, doc.rig, clip, time, targets, centers);
    }
    const keyed = clip;
    this.command(`Transform keyed at ${number(time)} s.`, current => current.setClipKeys(keyed), () => this.keepDraft([]), true);
  }

  projectState(): ProjectTimeline {
    return Object.freeze({
      clipId: this.clipId, seconds: this.playhead, fps: this.fps, speed: this.speed, loop: this.loop.checked,
    });
  }

  /** Restore view metadata without commands, preview callbacks, or a running playback clock. */
  restoreProjectState(state: ProjectTimeline): void {
    this.pause();
    // Let render observe a replacement document before installing its saved timeline context.
    this.render();
    this.clipId = state.clipId;
    this.playhead = state.seconds;
    this.fps = state.fps;
    this.speed = state.speed;
    this.loop.checked = state.loop;
    this.fpsInput.value = String(this.fps);
    this.speedInput.value = String(this.speed);
    this.selected.clear();
    this.valueContext = '';
    this.targetContext = '';
    this.clipContext = null;
    this.trackContext = '';
    this.value.value = '';
    this.pending = null;
    this.value.title = '';
    this.keyTime.value = '0';
    this.keyFrame.value = '0';
    this.setEasing('linear');
    this.render();
  }

  render(): void {
    const doc = this.options.getDocument();
    if (doc !== this.document) {
      this.pause();
      this.document = doc;
      this.staged = null; this.stagedBase = null;
      this.clipId = null;
      this.playhead = 0;
      this.selected.clear();
      this.resetValue();
      this.clipContext = null;
    }
    if (!doc?.animating) this.pause();
    if (this.panel.hidden !== !doc?.animating) this.panel.hidden = !doc?.animating;
    this.animate.disabled = !doc;
    this.animate.setAttribute('aria-pressed', String(!!doc?.animating));
    if (!doc) return;
    if (!doc.clips.some(clip => clip.id === this.clipId)) {
      this.pause();
      this.clipId = doc.clips[0]?.id ?? null;
      this.playhead = 0;
      this.selected.clear();
    }
    const clip = this.clip();
    if (this.staged && (this.stagedBase !== clip || !doc.animating)) { this.staged = null; this.stagedBase = null; }
    if (clip !== this.clipContext) {
      if (this.clipContext && this.clipContext.id !== clip?.id) this.options.onClipSwitch(doc);
      this.pause();
      this.clipContext = clip;
      this.resetValue();
    }
    const targets = this.targets(), target = targets[0] ?? null, targetContext = JSON.stringify(targets);
    if (targetContext !== this.targetContext) {
      this.targetContext = targetContext;
      this.selected.clear();
      this.valueContext = '';
    }
    if (this.pending && this.pending.context !== this.editContext()) this.promote();
    this.playhead = Math.min(this.playhead, clip?.duration ?? 0);
    const validKeys = new Set(clip?.tracks.flatMap(track => track.keys.map(key => identity(track, key.time))) ?? []);
    for (const key of this.selected) if (!validKeys.has(key)) this.selected.delete(key);
    const clipOptions = doc.clips.map(item => {
      const option = document.createElement('option');
      option.value = item.id; option.textContent = item.name; return option;
    });
    this.clips.replaceChildren(...clipOptions);
    this.clips.value = this.clipId ?? '';
    this.clips.disabled = !clip;
    if (document.activeElement !== this.name) this.name.value = clip?.name ?? '';
    if (document.activeElement !== this.duration) this.duration.value = number(clip?.duration ?? 2);
    this.duration.disabled = !clip;
    this.play.disabled = !clip;
    this.frame.disabled = !clip;
    this.seconds.disabled = !clip;
    for (const id of ['timeline-rename', 'timeline-duplicate-clip', 'timeline-delete-clip']) element<HTMLButtonElement>(id).disabled = !clip;
    element('timeline-events').hidden = !clip;
    if (this.eventClip !== clip) {
      this.eventClip = clip;
      this.eventList.replaceChildren(new Option('Select an event', ''),
        ...(clip?.events ?? []).map((event, index) => new Option(`${number(event.time)} s · ${event.name}`, String(index))));
      this.eventList.disabled = !clip?.events?.length;
      this.removeEvent.disabled = true;
    }
    this.renderTransport();
    this.renderTracks(clip);
    this.targetOutput.textContent = targets.length > 1 ? `Artwork · ${targets.length} layers` : target ? `${target.target === 'bone' ? 'Bone' : 'Artwork'} · ${(target.target === 'bone'
      ? doc.rig.bones.find(bone => bone.id === target.id)?.name : doc.nodes.get(target.id)?.name) ?? target.id}` : 'Select a bone or artwork';
    const opacity = this.property.querySelector<HTMLOptionElement>('option[value="opacity"]')!;
    opacity.disabled = target?.target !== 'artwork';
    const blend = this.property.querySelector<HTMLOptionElement>('option[value="ikMix"]')!;
    blend.disabled = target?.target !== 'bone' || !doc.rig.bones.find(bone => bone.id === target.id)?.ik;
    const shape = target?.target === 'artwork' ? doc.nodes.get(target.id) : undefined;
    for (const paint of ['fill', 'stroke'] as const) {
      this.property.querySelector<HTMLOptionElement>(`option[value="${paint}"]`)!.disabled = shape?.kind !== 'path' || !solidColor(shape.paint[paint]);
    }
    const shapes = shape?.kind === 'path' ? shape.shapes ?? [] : [], channel = this.property.value;
    for (const option of this.property.querySelectorAll('[data-shape]')) option.remove();
    this.property.append(...shapes.map(item => {
      const option = new Option(`Shape: ${item.name} (0–1)`, `shape:${item.id}`);
      option.dataset.shape = item.id; return option;
    }));
    this.property.value = [...this.property.options].some(option => option.value === channel) ? channel : 'x';
    this.property.querySelector<HTMLOptionElement>('option[value="order"]')!.disabled = !shape || shape.id === doc.scene.root.id;
    if (this.property.selectedOptions[0]?.disabled) this.property.value = 'x';
    this.property.disabled = !target;
    element('timeline-locate').hidden = target?.target !== 'artwork';
    const property = this.property.value as Property;
    const showPivot = doc.animating && target?.target === 'artwork' && isPivotProperty(property);
    this.channels = targets.map(item => {
      const track = (this.staged ?? clip)?.tracks.find(candidate => matchesTrack(candidate, item, property));
      return { target: item, track, rest: track ? 0 : this.restValue(item, property) };
    });
    const tracked = this.channels.flatMap(channel => channel.track?.target === 'artwork' ? [channel.track] : []);
    if (showPivot) this.pivot.value = tracked.length ? (tracked.every(track => track.pivot) ? 'center' : 'origin') : this.defaultPivot;
    this.pivot.disabled = !showPivot;
    element('timeline-pivot-row').hidden = !showPivot;
    this.options.showPivot(showPivot ? this.centered : null);
    element('timeline-center-note').hidden = !this.centered;
    element<HTMLButtonElement>('timeline-insert-key').disabled = (!clip && !this.staged) || !target;
    element<HTMLButtonElement>('timeline-set-key').disabled = !this.staged && (!clip || !target);
    const keys = this.selectedKeys();
    this.keyFrame.disabled = this.keyTime.disabled = !keys.length;
    const owners = new Set(keys.map(({track}) => `${track.target}|${track.id}`));
    const first = keys[0];
    element('timeline-selected-count').textContent = !first ? 'No keys selected' : keys.length === 1
      ? `1 key selected · ${CHANNEL_NAMES[first.track.property] ?? shapeName(doc, first.track.id, first.track.property) ?? first.track.property} at ${number(first.key.time)} s`
      : `${keys.length} keys selected${owners.size > 1 ? ` across ${owners.size} objects` : ''}`;
    for (const id of ['timeline-move-keys', 'timeline-duplicate-keys', 'timeline-delete-keys', 'timeline-apply-keys']) {
      element<HTMLButtonElement>(id).disabled = !keys.length;
    }
    const context = this.editContext();
    if (context !== this.valueContext) {
      this.valueContext = context;
      const selected = keys[0];
      if (selected) {
        this.value.value = String(Number(displayValue(selected.track.property, selected.key.value).toFixed(4)));
        this.setEasing(selected.key.easing ?? 'linear');
        const earliest = Math.min(...keys.map(entry => entry.key.time));
        this.keyTime.value = String(earliest);
        this.keyFrame.value = number(earliest * this.fps);
      } else {
        this.keyFrame.value = this.keyTime.value = '';
        this.setEasing('linear');
      }
    }
    if (!keys.length && !this.pending) this.displayChannel();
    this.renderOverride();
    const scrubbed = keys[0]?.track.property ?? this.property.value;
    this.value.dataset.scrubStep = scrubbed === 'scaleX' || scrubbed === 'scaleY' || isUnitProperty(scrubbed) ? '0.01' : '1';
    this.value.disabled = (!target && !keys.length) || keys.some(entry => entry.track.property !== keys[0]?.track.property);
    this.color.disabled = this.value.disabled;
    element('timeline-color-row').hidden = !isColorProperty(scrubbed);
    this.value.closest('label')!.hidden = isColorProperty(scrubbed);
    this.renderEasing();
  }

  pause(): void {
    this.running = false;
    if (this.request) cancelAnimationFrame(this.request);
    this.request = 0;
    this.play.textContent = 'Play';
    this.play.setAttribute('aria-pressed', 'false');
  }

  destroy(): void { this.pause(); this.abort.abort(); }

  private clip(): AnimationClip | null {
    return this.options.getDocument()?.clips.find(clip => clip.id === this.clipId) ?? null;
  }
  /** The selected bone, or every selected layer. Layers inside a selected group follow the group. */
  private targets(): Target[] {
    const doc = this.options.getDocument();
    if (!doc) return [];
    if (doc.rigSelection) return [{ target: 'bone', id: doc.rigSelection.id }];
    const selected = new Set(doc.selection);
    return doc.selection.filter(id => {
      for (let parent = doc.parentId(id); parent; parent = doc.parentId(parent)) if (selected.has(parent)) return false;
      return true;
    }).map(id => ({ target: 'artwork', id }));
  }
  private target(): Target | null { return this.targets()[0] ?? null; }
  private editContext(): string { return JSON.stringify([this.targets(), this.property.value, [...this.selected]]); }
  private restValue(target: Target, property: Property): number {
    const doc = this.options.getDocument()!, node = target.target === 'artwork' ? doc.nodes.get(target.id) : null;
    if (property === 'opacity') return node?.opacity ?? 1;
    if (property === 'ikMix') return doc.rig.bones.find(bone => bone.id === target.id)?.ik?.mix ?? 1;
    if (isColorProperty(property)) return solidColor(node?.paint[property] ?? null)?.rgb ?? 0;
    if (!isTransformProperty(property)) return 0;
    const local = node?.transform ?? doc.rig.bones.find(bone => bone.id === target.id)?.restLocal;
    return local ? decomposeTransform(local).values[property] : 0;
  }
  private createClip(requested: string): void {
    const doc = this.options.getDocument();
    if (!doc) return;
    const names = new Set(doc.clips.map(clip => clip.name));
    const name = !requested || requested === this.clip()?.name ? numberedName('Clip',names) : requested;
    if (names.has(name)) throw new Error('A clip with this name already exists. Choose another name.');
    this.command(`Clip “${name}” created.`, current => current.createClip(name), () => {
      this.clipId = doc.clips.find(clip => clip.name === name)?.id ?? null;
      this.playhead = 0;
      this.selected.clear();
    });
  }
  private guard(action: () => void): void {
    try { action(); } catch (error) { this.pause(); this.options.onError(error); }
  }
  private prepare(): boolean { this.pause(); return this.options.prepare(); }
  private command(label: string, action: (doc: ArtworkDocument) => boolean, after?: () => void, recordsPreview = false): void {
    if (this.hasPreview && !recordsPreview) {
      void this.resolvePreview().then(ok => { if (ok) this.guard(() => this.command(label, action, after)); else this.render(); });
      return;
    }
    if (!this.prepare() || !this.options.getDocument()?.animating) return;
    // A validated no-op still consumes a numeric edit or a pending preview.
    // A rejected command (including a thrown validation error) must keep both.
    let completed = false;
    this.options.onCommand(label, doc => {
      const changed = action(doc);
      completed = changed || recordsPreview;
      return changed;
    });
    if (completed) after?.();
    this.render();
    if (completed) this.options.onPreview();
  }
  private setting(input: HTMLInputElement, previous: number): number {
    try {
      const value = this.readNumber(input, Number(input.min));
      if (input.validity.stepMismatch) throw new Error(`${input.closest('label')!.textContent!.trim()} needs a valid increment`);
      if (input.max && value > Number(input.max)) throw new Error(`${input.closest('label')!.textContent!.trim()} must be at most ${input.max}`);
      return value;
    } catch (error) {
      input.value = number(previous);
      input.removeAttribute('aria-invalid');
      throw error;
    }
  }
  private readNumber(input: HTMLInputElement, minimum = -Infinity, exclusive = false): number {
    const value = input.valueAsNumber;
    const valid = Number.isFinite(value) && (exclusive ? value > minimum : value >= minimum);
    input.setAttribute('aria-invalid', String(!valid));
    if (!valid) throw new Error(`${input.closest('label')?.textContent?.trim() ?? 'Value'} must be finite${minimum === -Infinity ? '' : ` and ${exclusive ? 'greater than' : 'at least'} ${minimum}`}`);
    return value;
  }
  private readEasing(): Easing {
    if (this.easing.value === 'stepped' || this.easing.value === 'linear') return this.easing.value;
    const [x1, y1, x2, y2] = this.cubic.map((input, index) => {
      const vertical = index % 2 === 1, min = vertical ? MIN_EASING_Y : 0, max = vertical ? MAX_EASING_Y : 1;
      const value = this.readNumber(input);
      if (value < min || value > max) {
        input.setAttribute('aria-invalid', 'true');
        throw new Error(vertical ? `Cubic easing Y must be between ${min} and ${max}` : 'Cubic easing X must be between 0 and 1');
      }
      return value;
    });
    return { kind: 'cubic', x1: x1!, y1: y1!, x2: x2!, y2: y2! };
  }
  private fillCurve(curve: readonly number[]): void {
    this.cubic.forEach((input, index) => { input.value = number(curve[index]!); input.removeAttribute('aria-invalid'); });
  }
  private setEasing(easing: Easing): void {
    if (typeof easing === 'string') {
      this.easing.value = easing;
      // On the straight line, so dragging a handle bends Linear without a jump.
      this.fillCurve([0.25, 0.25, 0.75, 0.75]);
      return;
    }
    const curve = [easing.x1, easing.y1, easing.x2, easing.y2];
    this.fillCurve(curve);
    this.easing.value = Object.keys(EASING_PRESETS).find(name => EASING_PRESETS[name]!.every((value, index) => value === curve[index])) ?? 'cubic';
  }
  private renderEasing(): void {
    const curved = this.easing.value !== 'linear' && this.easing.value !== 'stepped';
    for (const input of this.cubic) {
      input.disabled = !curved;
      input.closest<HTMLElement>('label')!.hidden = !curved;
    }
    this.renderCurve();
  }
  private displayChannel(): void {
    const values = new Set(this.channels.map(({ track, rest }) =>
      number(displayValue(this.property.value as Property, track ? sampleTrack(track.keys, this.playhead, false, track.property) : rest))));
    // Layers that differ show no single value; typing one applies it to all of them.
    this.value.value = values.size === 1 ? [...values][0]! : '';
    this.value.placeholder = values.size > 1 ? 'Mixed' : '';
    this.value.removeAttribute('aria-invalid');
    this.syncColor();
  }

  /** Layers with different colors keep the last swatch. */
  private syncColor(): void {
    const packed = this.value.valueAsNumber;
    if (Number.isInteger(packed) && packed >= 0 && packed <= 0xffffff) this.color.value = hexColor(packed);
  }

  private renderOverride(): void {
    const note = element('timeline-override');
    note.hidden = !this.pending;
    this.value.classList.toggle('is-modified', !!this.pending);
    this.syncColor();
    if (this.pending) {
      const { time: from, error, property, value } = this.pending, time = this.recordingTime();
      this.value.setAttribute('aria-invalid', String(error !== null));
      const flips = (property === 'scaleX' || property === 'scaleY') && this.channels.some(({ track, rest }) =>
        Math.sign(track ? sampleTrack(track.keys, from) : rest) === -Math.sign(value));
      note.textContent = error ? `${error} · Esc to revert`
        : `Modified${from !== time ? ` at ${number(from * this.fps)} → key at frame ${number(time * this.fps)}` : ''}${flips ? ' · Flips at this key' : ''} · Enter to keep, Esc to revert`;
    }
  }

  private renderTransport(): void {
    const duration = this.clip()?.duration ?? 0;
    this.seconds.max = String(duration);
    this.seconds.value = String(this.playhead);
    this.frame.max = String(duration * this.fps);
    this.frame.value = number(this.playhead * this.fps);
    element('timeline-insertion-frame').textContent = `at frame ${number(this.recordingTime() * this.fps)}`;
    this.time.value = number(this.playhead) + ' s';
    if (this.pending) this.renderOverride();
    const state = element('timeline-stage-state');
    const message = this.staged ? 'Unkeyed preview · Not saved or exported. Key channel for one, Key transform for all, Esc to discard.'
      : this.autoKey.checked ? 'Auto-key ON · Stage edits create keys' : 'Auto-key OFF · Key transform to keep stage edits';
    if (state.textContent !== message) state.textContent = message;
    state.classList.toggle('is-unkeyed', !!this.staged);
    for (const marker of this.panel.querySelectorAll<HTMLElement>('.timeline-playhead')) marker.style.left = `${this.playhead * this.pixelsPerSecond}px`;
    for (const line of this.panel.querySelectorAll('.timeline-graph-playhead')) {
      line.setAttribute('x1', String(this.playhead * this.pixelsPerSecond)); line.setAttribute('x2', String(this.playhead * this.pixelsPerSecond));
    }
  }
  /** Ruler marks for the visible stretch and one more screen on each side; a long clip has far too many to draw them all. */
  private renderTicks(): void {
    const holder = this.ruler.querySelector<HTMLElement>('.timeline-ruler-marks');
    if (!holder) return;
    const scroller = this.tracks.parentElement!, scale = this.pixelsPerSecond, screen = scroller.clientWidth || 2000;
    const page = Math.floor(scroller.scrollLeft / screen), key = JSON.stringify([page, screen, scale, this.fps, this.clip()?.duration]);
    if (key === this.tickPage && holder.childElementCount) return;
    this.tickPage = key;
    const step = Math.max(1, Math.ceil(this.fps * 60 / scale)), count = Math.floor((this.clip()?.duration ?? 2) * this.fps);
    const frameAt = (pixels: number): number => pixels / scale * this.fps;
    const last = Math.min(count, frameAt((page + 2) * screen)), marks: HTMLElement[] = [];
    for (let frame = Math.max(0, Math.floor(frameAt((page - 1) * screen) / step)) * step; frame <= last; frame += step) {
      const tick = document.createElement('span'); tick.className = 'timeline-tick'; tick.style.left = `${frame / this.fps * scale}px`;
      tick.textContent = `${number(frame / this.fps)}s · ${frame}`; marks.push(tick);
    }
    holder.replaceChildren(...marks);
  }
  private renderTracks(clip: AnimationClip | null): void {
    const names = this.options.getDocument();
    const context = JSON.stringify([clip, !!this.staged, this.targetContext, this.fps, this.pixelsPerSecond, [...this.selected], [...this.collapsed], this.graphVisible, this.property.value,
      names?.rig.bones.map(bone => bone.name), clip?.tracks.map(track => track.target === 'artwork' ? [names?.nodes.get(track.id)?.name, shapeName(names, track.id, track.property)] : '')]);
    if (context === this.trackContext) return;
    this.trackContext = context;
    const token = (item: HTMLElement): string => item.dataset.key ?? JSON.stringify(item.dataset);
    const active = document.activeElement, held = active instanceof HTMLButtonElement && this.tracks.parentElement!.contains(active) ? token(active) : null;
    const width = Math.max(1, (clip?.duration ?? 2) * this.pixelsPerSecond);
    this.ruler.style.width = `calc(var(--timeline-track-label-width) + ${width}px)`;
    const rulerLabel = document.createElement('span'); rulerLabel.className = 'timeline-track-name'; rulerLabel.textContent = 'Seconds / frames';
    const ticks = document.createElement('div'); ticks.className = 'timeline-ruler-ticks'; ticks.style.width = `${width}px`;
    const marks = document.createElement('div'); marks.className = 'timeline-ruler-marks'; ticks.append(marks);
    clip?.events?.forEach((event, index) => {
      const flag = document.createElement('button'); flag.type = 'button'; flag.className = 'timeline-event'; flag.dataset.eventIndex = String(index);
      flag.style.left = `${event.time * this.pixelsPerSecond}px`;
      flag.title = `${event.name} · ${number(event.time)} s`; flag.setAttribute('aria-label', `Event ${event.name} at ${number(event.time)} s`);
      ticks.append(flag);
    });
    const marker = document.createElement('span'); marker.className = 'timeline-playhead'; marker.style.left = `${this.playhead * this.pixelsPerSecond}px`; ticks.append(marker);
    this.ruler.replaceChildren(rulerLabel, ticks);
    this.renderTicks();
    const doc = this.options.getDocument();
    const label = (target: Track['target'], id: string): string => (target === 'bone'
      ? doc?.rig.bones.find(bone => bone.id === id)?.name : doc?.nodes.get(id)?.name) ?? id;
    const groups = new Map<string, { target: Track['target']; id: string; tracks: { track: Track; index: number }[] }>();
    clip?.tracks.forEach((track, index) => {
      const key = `${track.target}|${track.id}`;
      if (!groups.has(key)) groups.set(key, { target: track.target, id: track.id, tracks: [] });
      groups.get(key)!.tracks.push({ track, index });
    });
    const keyLane = (): HTMLDivElement => {
      const keys = document.createElement('div'); keys.className = 'timeline-track-keys'; keys.style.width = `${width}px`;
      const playhead = document.createElement('span'); playhead.className = 'timeline-playhead'; playhead.style.left = `${this.playhead * this.pixelsPerSecond}px`; keys.append(playhead);
      return keys;
    };
    const rows: HTMLElement[] = [];
    for (const [groupKey, group] of groups) {
      const name = label(group.target, group.id), expanded = !this.collapsed.has(groupKey);
      const header = document.createElement('div'); header.className = 'timeline-track timeline-group'; header.dataset.group = groupKey;
      const title = document.createElement('span'); title.className = 'timeline-track-name timeline-group-label';
      const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'timeline-group-toggle';
      toggle.dataset.groupToggle = groupKey; toggle.textContent = expanded ? '▾' : '▸';
      toggle.setAttribute('aria-expanded', String(expanded)); toggle.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${name}`);
      const select = document.createElement('button'); select.type = 'button'; select.className = 'timeline-group-name';
      select.dataset.groupName = groupKey; select.textContent = name; select.title = `Select ${group.target === 'bone' ? 'bone' : 'artwork'} ${name}`;
      title.append(toggle, select);
      const summary = keyLane();
      // One diamond per time on the object row moves every channel keyed at that time.
      for (const time of [...new Set(group.tracks.flatMap(entry => entry.track.keys.map(key => key.time)))].sort((a, b) => a - b)) {
        const keysAt = group.tracks.filter(entry => entry.track.keys.some(key => key.time === time)).map(entry => identity(entry.track, time));
        const diamond = document.createElement('button'); diamond.type = 'button'; diamond.className = 'timeline-summary';
        diamond.dataset.summary = groupKey; diamond.dataset.summaryTime = String(time); diamond.textContent = '◆';
        diamond.style.left = `${time * this.pixelsPerSecond}px`;
        diamond.title = `${name}, frame ${number(time * this.fps)}, ${keysAt.length} channel${keysAt.length === 1 ? '' : 's'}`;
        diamond.setAttribute('aria-label', diamond.title);
        diamond.setAttribute('aria-pressed', String(keysAt.every(key => this.selected.has(key))));
        summary.append(diamond);
      }
      header.append(title, summary); rows.push(header);
      if (!expanded) continue;
      for (const { track, index: trackIndex } of group.tracks) {
        const row = document.createElement('div'); row.className = 'timeline-track timeline-channel';
        const labelElement = document.createElement('span'); labelElement.className = 'timeline-track-name timeline-channel-name';
        labelElement.textContent = CHANNEL_LABELS[track.property] ?? shapeName(doc, track.id, track.property) ?? track.property;
        const full = `${name} · ${labelElement.textContent}`; labelElement.title = full;
        const keys = keyLane(); keys.setAttribute('role', 'group'); keys.setAttribute('aria-label', full);
        track.keys.forEach((key, keyIndex) => {
          const next = track.keys[keyIndex + 1];
          if (next) {
            const segment = document.createElement('span');
            const easing = key.easing ?? 'linear';
            segment.className = `timeline-segment is-${typeof easing === 'string' ? easing : 'cubic'}`;
            segment.style.left = `${key.time * this.pixelsPerSecond}px`; segment.style.width = `${(next.time - key.time) * this.pixelsPerSecond}px`;
            keys.append(segment);
          }
        });
        for (const key of track.keys) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'timeline-key';
          button.dataset.key = identity(track, key.time);
          button.dataset.trackIndex = String(trackIndex);
          button.dataset.keyTime = String(key.time);
          button.textContent = '◆';
          button.style.left = `${key.time * this.pixelsPerSecond}px`;
          button.title = `${full}, frame ${number(key.time * this.fps)}, ${number(key.time)} s, value ${isColorProperty(track.property) ? hexColor(key.value) : number(displayValue(track.property, key.value))}`;
          button.setAttribute('aria-label', button.title);
          button.setAttribute('aria-pressed', String(this.selected.has(button.dataset.key)));
          keys.append(button);
        }
        row.append(labelElement, keys); rows.push(row);
      }
    }
    if (!rows.length) {
      const empty = document.createElement('p'); empty.className = 'timeline-note';
      empty.textContent = this.staged ? (clip ? 'Key transform to add the preview to this clip.' : 'Key transform to create a clip with this preview.')
        : clip ? 'No keys yet. Drag a bone or artwork on the canvas (Auto-key), or use Key transform.' : 'Create a clip, or drag on the canvas to start one.';
      this.tracks.replaceChildren(empty);
    } else this.tracks.replaceChildren(...rows);
    this.renderGraph(clip);
    // The rebuilt rows replace the focused key; keep the keyboard where it was, or on the timeline if the key is gone.
    if (held !== null && !active!.isConnected) {
      const again = [...this.tracks.parentElement!.querySelectorAll<HTMLButtonElement>('button')].find(item => token(item) === held);
      (again ?? this.panel).focus({ preventScroll: true });
    }
  }
  /** Value-over-time curves for the selected keys' channels (or the chosen channel of the target),
   * drawn with the playback interpolator; keys and cubic handles are draggable. */
  private renderGraph(clip: AnimationClip | null): void {
    this.graphToggle.setAttribute('aria-pressed', String(this.graphVisible));
    this.tracks.parentElement!.classList.toggle('has-graph', this.graphVisible);
    if (!this.graphVisible || !clip) return;
    const selectedTracks = new Set(this.selectedKeys().map(entry => entry.ref.track));
    const targets = this.targets(), property = this.property.value as Property;
    if (!selectedTracks.size) clip.tracks.forEach((track, index) => {
      if (targets.some(target => matchesTrack(track, target, property))) selectedTracks.add(index);
    });
    // A packed color is not a height; colors only mix between their keys.
    const shown = [...selectedTracks].map(index => ({ index, track: clip.tracks[index]! })).filter(({ track }) => !isColorProperty(track.property));
    const width = Math.max(1, clip.duration * this.pixelsPerSecond), height = 180, pad = 14;
    const row = document.createElement('div'); row.className = 'timeline-track timeline-graph-row';
    const legend = document.createElement('span'); legend.className = 'timeline-track-name timeline-graph-legend';
    const lane = document.createElement('div'); lane.className = 'timeline-track-keys timeline-graph-lane'; lane.style.width = `${width}px`;
    row.append(legend, lane); this.tracks.append(row);
    if (!shown.length) { legend.textContent = selectedTracks.size ? 'Graph · colors have no value curve' : 'Graph · select keys or a keyed channel'; return; }
    // Overshoot leaves the range of the keys, so measure the drawn curve and any visible handles too.
    let min = Infinity, max = -Infinity;
    const include = (value: number): void => { min = Math.min(min, value); max = Math.max(max, value); };
    const curves = shown.map(({ track }) => {
      const points: [number, number][] = [];
      const add = (time: number, value: number): void => { const shown = displayValue(track.property, value); include(shown); points.push([time * this.pixelsPerSecond, shown]); };
      add(0, track.keys[0]!.value);
      track.keys.forEach((key, index) => {
        const next = track.keys[index + 1];
        add(key.time, key.value);
        if (!next) return;
        if (key.easing === 'stepped') add(next.time, key.value);
        else if (typeof key.easing === 'object') {
          // Enough samples to look smooth, however wide the zoom makes the segment.
          const count = Math.max(8, Math.min(128, Math.ceil((next.time - key.time) * this.pixelsPerSecond / 2)));
          for (let k = 1; k < count; k++) { const time = key.time + (next.time - key.time) * k / count; add(time, sampleTrack(track.keys, time)); }
        }
      });
      add(clip.duration, track.keys.at(-1)!.value);
      track.keys.forEach((key, index) => {
        const value = displayValue(track.property, key.value), next = track.keys[index + 1]; include(value);
        if (next && typeof key.easing === 'object' && this.selected.has(identity(track, key.time))) {
          const change = displayValue(track.property, next.value) - value;
          include(value + key.easing.y1 * change); include(value + key.easing.y2 * change);
        }
      });
      return points;
    });
    if (max - min < 1e-9) { min -= 1; max += 1; }
    // Rescaling mid-drag would slide the handle out from under the pointer.
    if (this.graphEdit) [min, max] = this.graphEdit.range; else this.graphRange = [min, max];
    const span = max - min;
    const x = (time: number): number => time * this.pixelsPerSecond;
    const y = (value: number): number => pad + (max - value) / span * (height - 2 * pad);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(width)); svg.setAttribute('height', String(height)); svg.setAttribute('class', 'timeline-graph');
    svg.dataset.graphScale = String(span / (height - 2 * pad));
    const make = <K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string>): SVGElementTagNameMap[K] => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
      return node;
    };
    for (const value of [min, (min + max) / 2, max]) {
      svg.append(make('line', { x1: '0', x2: String(width), y1: String(y(value)), y2: String(y(value)), class: 'timeline-graph-grid' }));
      const text = make('text', { x: '2', y: String(y(value) - 2), class: 'timeline-graph-value' }); text.textContent = number(Number(value.toFixed(2))); svg.append(text);
    }
    svg.append(make('line', { x1: String(x(this.playhead)), x2: String(x(this.playhead)), y1: '0', y2: String(height), class: 'timeline-graph-playhead' }));
    const channel: Record<string, string> = { x: 'X', y: 'Y', rotation: 'Rot°', scaleX: 'Scale X', scaleY: 'Scale Y', opacity: 'Opacity', ikMix: 'IK blend', order: 'Draw order' };
    const doc = this.options.getDocument(), owners = new Set(shown.map(({ track }) => `${track.target}|${track.id}`));
    legend.replaceChildren(...shown.map(({ track }, order) => {
      const item = document.createElement('span'); item.className = `timeline-graph-key-${order % 5}`;
      const owner = (track.target === 'bone' ? doc?.rig.bones.find(bone => bone.id === track.id)?.name : doc?.nodes.get(track.id)?.name) ?? track.id;
      item.textContent = `${owners.size > 1 ? `${owner} · ` : ''}${channel[track.property] ?? track.property}`; return item;
    }));
    shown.forEach(({ index, track }, order) => {
      const d = curves[order]!.map(([px, value], point) => `${point ? 'L' : 'M'}${px} ${y(value)}`).join('');
      svg.append(make('path', { d, class: `timeline-graph-curve timeline-graph-key-${order % 5}` }));
      track.keys.forEach((key, keyIndex) => {
        const id = identity(track, key.time), next = track.keys[keyIndex + 1];
        const selected = this.selected.has(id);
        if (selected && next && typeof key.easing === 'object') {
          const dt = next.time - key.time, v0 = displayValue(track.property, key.value), dv = displayValue(track.property, next.value) - v0;
          const handles = [[key.time, v0, key.easing.x1, key.easing.y1], [next.time, v0 + dv, key.easing.x2, key.easing.y2]] as const;
          handles.forEach(([anchorTime, anchorValue, hx, hy], which) => {
            const hxTime = key.time + hx * dt, hyValue = v0 + hy * dv;
            svg.append(make('line', { x1: String(x(anchorTime)), y1: String(y(anchorValue)), x2: String(x(hxTime)), y2: String(y(hyValue)), class: 'timeline-graph-handle-line' }));
            const handle = make('circle', { cx: String(x(hxTime)), cy: String(y(hyValue)), r: '5', class: 'timeline-graph-handle' });
            handle.dataset.graphHandle = String(which + 1); handle.dataset.trackIndex = String(index); handle.dataset.keyTime = String(key.time);
            svg.append(handle);
          });
        }
        const point = make('circle', { cx: String(x(key.time)), cy: String(y(displayValue(track.property, key.value))), r: selected ? '6' : '4.5',
          class: `timeline-graph-point timeline-graph-key-${order % 5}${selected ? ' is-selected' : ''}` });
        point.dataset.graphKey = id; point.dataset.trackIndex = String(index); point.dataset.keyTime = String(key.time);
        svg.append(point);
      });
    });
    lane.append(svg);
  }

  private beginGraphEdit(event: PointerEvent): void {
    const element = (event.target as Element).closest<SVGElement>('[data-graph-key],[data-graph-handle]');
    const clip = this.clip(), svg = (event.target as Element).closest<SVGSVGElement>('svg.timeline-graph');
    if (event.button !== 0 || !element || !clip || !svg || !this.prepare()) return;
    const trackIndex = Number(element.dataset.trackIndex), time = Number(element.dataset.keyTime), track = clip.tracks[trackIndex];
    const key = track?.keys.find(candidate => candidate.time === time);
    if (!track || !key) return;
    const handle = element.dataset.graphHandle ? Number(element.dataset.graphHandle) as 1 | 2 : 0;
    if (!handle) {
      const id = identity(track, time);
      if (event.shiftKey || event.ctrlKey || event.metaKey) { if (this.selected.has(id)) this.selected.delete(id); else this.selected.add(id); }
      else if (!this.selected.has(id)) this.selected = new Set([id]);
    }
    this.syncKeyTarget();
    this.graphEdit = { pointer: event.pointerId, x: event.clientX, y: event.clientY, clip, trackIndex, time, value: displayValue(track.property, key.value), handle,
      scale: Number(svg.dataset.graphScale), range: this.graphRange, moved: false, valid: true, selection: this.selected, lastX: event.clientX, lastY: event.clientY };
    this.options.getDocument()!.beginClipGesture(this.clipId!, handle ? 'Edit animation easing' : 'Edit animation key');
    this.options.onGestureState(true);
    this.tracks.setPointerCapture(event.pointerId);
    event.preventDefault(); event.stopPropagation();
    this.trackContext = ''; this.renderTracks(clip);
  }

  private dragGraph(event: PointerEvent): void {
    const edit = this.graphEdit;
    if (!edit || edit.pointer !== event.pointerId || (edit.lastX === event.clientX && edit.lastY === event.clientY)) return;
    edit.lastX = event.clientX; edit.lastY = event.clientY;
    if (!edit.moved && Math.hypot(event.clientX - edit.x, event.clientY - edit.y) < 3) return;
    edit.moved = true;
    edit.valid = false;
    const track = edit.clip.tracks[edit.trackIndex]!, keyIndex = track.keys.findIndex(key => key.time === edit.time), key = track.keys[keyIndex]!;
    let keys: Keyframe[];
    if (edit.handle) {
      const next = track.keys[keyIndex + 1];
      if (!next || typeof key.easing !== 'object') return;
      const dt = next.time - key.time, v0 = displayValue(track.property, key.value), dv = displayValue(track.property, next.value) - v0;
      const ticks = this.ruler.querySelector('.timeline-ruler-ticks')!.getBoundingClientRect();
      const time = (event.clientX - ticks.left) / this.pixelsPerSecond;
      const anchorY = edit.handle === 1 ? key.easing.y1 : key.easing.y2;
      const startValue = v0 + anchorY * dv - (event.clientY - edit.y) * edit.scale;
      const hx = Math.max(0, Math.min(1, (time - key.time) / dt));
      const [low, high] = isUnitProperty(track.property) ? [0, 1] : [MIN_EASING_Y, MAX_EASING_Y];
      const hy = Math.abs(dv) < 1e-12 ? anchorY : Math.max(low!, Math.min(high!, (startValue - v0) / dv));
      const easing = edit.handle === 1 ? { ...key.easing, x1: hx, y1: hy } : { ...key.easing, x2: hx, y2: hy };
      keys = track.keys.map((candidate, index) => index === keyIndex ? { ...candidate, easing } : candidate);
    } else {
      const time = Math.max(0, Math.min(edit.clip.duration, this.snapped(edit.time + (event.clientX - edit.x) / this.pixelsPerSecond)));
      const dragged = authoredValue(track.property, edit.value - (event.clientY - edit.y) * edit.scale);
      const value = track.property === 'order' ? Math.round(dragged) : dragged;
      if (track.keys.some((candidate, index) => index !== keyIndex && sameKeyTime(candidate.time,time))) {
        this.options.onError(new Error('A key already exists at this time. Drop on a free frame.'));
        return;
      }
      keys = track.keys.map((candidate, index) => index === keyIndex ? { ...candidate, time, value } : candidate).sort((a, b) => a.time - b.time);
    }
    const clip = { ...edit.clip, tracks: edit.clip.tracks.map((candidate, index) => index === edit.trackIndex ? { ...candidate, keys } as Track : candidate) };
    try {
      this.options.getDocument()!.previewClip(clip);
      edit.valid = true;
      if (!edit.handle) {
        const moved = keys.find(candidate => !track.keys.includes(candidate))!;
        this.selected = new Set([identity(track, moved.time)]);
      }
      this.trackContext = ''; this.renderTracks(clip); this.options.onPreview();
    } catch (error) { this.options.onError(error); }
  }

  private finishGraph(cancel: boolean): void {
    const edit = this.graphEdit;
    if (!edit) return;
    this.graphEdit = null;
    const doc = this.options.getDocument()!;
    let changed = false;
    try {
      if (cancel || !edit.moved || !edit.valid) {
        doc.cancelGesture();
        this.selected = edit.selection;
      } else changed = doc.commitGesture();
    } catch (error) {
      doc.cancelGesture();
      this.selected = edit.selection;
      this.options.onError(error);
    } finally {
      if (this.tracks.hasPointerCapture(edit.pointer)) this.tracks.releasePointerCapture(edit.pointer);
      this.options.onGestureState(false);
      if (!cancel && edit.valid && !edit.handle) this.followSelection();
      this.trackContext = ''; this.render(); this.options.onCommit();
      if (changed) this.options.onMessage(edit.handle ? 'Easing changed.' : 'Key updated.');
    }
  }

  private beginMarquee(event: PointerEvent): void {
    if (!this.prepare() || !this.clip()) return;
    const box = document.createElement('div'); box.className = 'timeline-marquee';
    this.tracks.append(box);
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    this.marquee = { pointer: event.pointerId, x: event.clientX, y: event.clientY, additive, base: new Set(additive ? this.selected : []), box };
    this.tracks.setPointerCapture(event.pointerId);
    this.dragMarquee(event);
    event.preventDefault();
  }
  private dragMarquee(event: PointerEvent): void {
    const marquee = this.marquee;
    if (!marquee || event.pointerId !== marquee.pointer) return;
    const origin = this.tracks.getBoundingClientRect();
    const left = Math.min(marquee.x, event.clientX), top = Math.min(marquee.y, event.clientY);
    const right = Math.max(marquee.x, event.clientX), bottom = Math.max(marquee.y, event.clientY);
    Object.assign(marquee.box.style, { left: `${left - origin.left}px`, top: `${top - origin.top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    const hits = new Set(marquee.base);
    for (const button of this.tracks.querySelectorAll<HTMLButtonElement>('[data-key]')) {
      const rect = button.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (x >= left && x <= right && y >= top && y <= bottom) hits.add(button.dataset.key!);
    }
    for (const button of this.tracks.querySelectorAll<HTMLButtonElement>('[data-key]')) button.setAttribute('aria-pressed', String(hits.has(button.dataset.key!)));
    this.marqueeHits = hits;
  }
  private marqueeHits = new Set<string>();
  private finishMarquee(cancel: boolean): void {
    const marquee = this.marquee;
    if (!marquee) return;
    this.marquee = null;
    marquee.box.remove();
    if (this.tracks.hasPointerCapture(marquee.pointer)) this.tracks.releasePointerCapture(marquee.pointer);
    if (!cancel) this.selected = this.marqueeHits;
    if (!cancel) this.syncKeyTarget();
    this.marqueeHits = new Set();
    this.trackContext = '';
    this.render();
  }
  private syncKeyTarget(): void {
    const keys = this.selectedKeys(), first = keys[0]?.track;
    if (!first || keys.some(({track}) => track.target !== first.target || track.id !== first.id)) return;
    if (keys.every(({track}) => track.property === first.property)) this.property.value = first.property;
    const target = { target: first.target, id: first.id };
    const context = JSON.stringify([target]);
    if (context === this.targetContext) return;
    // The selection callback re-renders synchronously. Keep these keys, unlike a layer-tree selection.
    this.targetContext = context;
    this.options.onSelectTarget?.(target);
  }
  private selectedKeys(): SelectedKey[] {
    const result: SelectedKey[] = [];
    this.clip()?.tracks.forEach((track, index) => {
      for (const key of track.keys) if (this.selected.has(identity(track, key.time))) result.push({ track, key, ref: { track: index, time: key.time } });
    });
    return result;
  }
  /** A summary diamond stands for every channel of its object keyed at that time. */
  private keysOf(button: HTMLButtonElement): string[] {
    const { key, summary } = button.dataset, time = Number(button.dataset.summaryTime);
    return key ? [key] : this.clip()!.tracks.filter(track => `${track.target}|${track.id}` === summary && track.keys.some(item => item.time === time))
      .map(track => identity(track, time));
  }
  private toggleKeys(members: readonly string[]): void {
    const all = members.every(key => this.selected.has(key));
    for (const key of members) if (all) this.selected.delete(key); else this.selected.add(key);
  }
  private selectKey(event: MouseEvent): void {
    if (event.detail > 0) return; // Pointer selection is handled at gesture start; clicks remain keyboard accessible.
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-key],[data-summary]');
    if (!button || !this.prepare() || !this.clip()) return;
    const time = Number(button.dataset.summaryTime ?? button.dataset.keyTime), members = this.keysOf(button);
    if (event.shiftKey || event.ctrlKey || event.metaKey) this.toggleKeys(members);
    else { this.selected = new Set(members); this.playhead = time; }
    this.syncKeyTarget();
    this.render();
    this.options.onPreview();
  }
  /** Right-click selection: a key (or object summary diamond) joins nothing, it replaces the selection unless it is
   * already selected, matching a plain click. Returns false when the target is not a key. */
  selectKeyTarget(target: Element): boolean {
    const summary = target.closest<HTMLButtonElement>('[data-summary]');
    const button = summary ?? target.closest<HTMLButtonElement>('[data-key]');
    const clip = this.clip();
    if (!button || !this.tracks.contains(button) || !clip || !this.prepare()) return false;
    const time = Number(summary ? summary.dataset.summaryTime : button.dataset.keyTime);
    const members = summary ? clip.tracks.filter(track => `${track.target}|${track.id}` === summary.dataset.summary && track.keys.some(key => key.time === time))
      .map(track => identity(track, time)) : [button.dataset.key!];
    if (!members.every(key => this.selected.has(key))) this.selected = new Set(members);
    this.syncKeyTarget();
    this.render();
    return true;
  }
  private snapped(seconds: number): number { return this.snap.checked ? Math.round(seconds * this.fps) / this.fps : seconds; }

  /** A typed frame copied from the ruler must seek to the original sample, not
   * a neighboring instant created by formatting its fractional frame. */
  private frameTime(frame: number): number {
    const time = frame / this.fps;
    const match = (key: Keyframe): boolean => Math.abs(key.time-time)*this.fps <= 0.0000005
      && Number(number(key.time*this.fps)) === frame;
    for (const { track } of this.channels) {
      const key = track?.keys.find(match);
      if (key) return key.time;
    }
    for (const track of this.clip()?.tracks ?? []) {
      const key = track.keys.find(match);
      if (key) return key.time;
    }
    return time;
  }

  private recordingTime(): number {
    const duration = this.clip()?.duration ?? 0;
    // Explicitly selected subframe keys and existing drafts keep their authored time.
    if (!this.snap.checked || this.staged || this.selected.size || this.playhead === duration) return this.playhead;
    return Math.min(duration,this.snapped(this.playhead));
  }

  prepareRecording(): number {
    const time = this.recordingTime();
    if (time !== this.playhead) {
      this.playhead = time;
      if (!this.pending) this.displayChannel();
      this.renderTransport();
      this.options.onPreview();
    }
    return time;
  }

  private followSelection(): void {
    const keys = this.selectedKeys();
    if (keys.length) this.playhead = Math.min(...keys.map(entry => entry.key.time));
  }

  /** Seek to an event and offer it for removal; an empty index clears the choice. */
  private selectEvent(index: string): void {
    const event = index === '' ? undefined : this.clip()?.events?.[Number(index)];
    this.eventList.value = event ? index : '';
    this.removeEvent.disabled = !event;
    if (!event) return;
    element<HTMLDetailsElement>('timeline-events').open = true;
    this.seek(event.time);
  }

  private scrubRuler(event: PointerEvent): void {
    const ticks = this.ruler.querySelector('.timeline-ruler-ticks')!;
    this.seek(this.snapped(Math.max(0, (event.clientX - ticks.getBoundingClientRect().left) / this.pixelsPerSecond)));
  }

  private beginKeyDrag(event: PointerEvent): void {
    const summary = (event.target as Element).closest<HTMLButtonElement>('[data-summary]');
    const button = summary ?? (event.target as Element).closest<HTMLButtonElement>('[data-key]');
    if (event.button !== 0 || !button || !this.prepare() || !this.clip()) return;
    const members = this.keysOf(button), identityKey = members[0]!;
    if (event.shiftKey || event.ctrlKey || event.metaKey) this.toggleKeys(members);
    else if (!members.every(key => this.selected.has(key))) { this.selected = new Set(members); }
    this.syncKeyTarget();
    this.render();
    const keys = this.selectedKeys();
    if (!keys.length) return;
    this.pointerEdit = { pointer: event.pointerId, x: event.clientX, clip: this.clip()!, keys, duplicate: event.altKey, moved: false, valid: true,
      clickSelection: event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ? null : identityKey, clickMembers: members };
    this.options.getDocument()!.beginClipGesture(this.clipId!, event.altKey ? 'Duplicate animation keys' : 'Move animation keys');
    this.options.onGestureState(true);
    this.panel.focus({ preventScroll: true });
    this.tracks.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  private dragKeys(event: PointerEvent): void {
    const gesture = this.pointerEdit;
    if (!gesture || event.pointerId !== gesture.pointer || Math.abs(event.clientX - gesture.x) < 3 && !gesture.moved) return;
    const first = Math.min(...gesture.keys.map(key => key.key.time));
    const last = Math.max(...gesture.keys.map(key => key.key.time));
    const time = Math.max(0, Math.min(gesture.clip.duration - (last - first), this.snapped(first + (event.clientX - gesture.x) / this.pixelsPerSecond)));
    if (gesture.duplicate && sameKeyTime(time,first)) { gesture.valid = false; return; }
    const refs = new Set(gesture.keys.map(key => identity(key.track, key.key.time)));
    const destination = (key: Keyframe) => movedTime(key.time,first,time,gesture.clip.duration);
    try {
      const clip = { ...gesture.clip, tracks: gesture.clip.tracks.map(track => ({ ...track, keys: sortMovedKeys(track.keys.flatMap(key => {
        if (!refs.has(identity(track, key.time))) return [key];
        const moved = { ...key, time: destination(key) };
        return gesture.duplicate ? [key, moved] : [moved];
      })) })) };
      this.options.getDocument()!.previewClip(clip);
      gesture.moved = true; gesture.valid = true;
      this.selected = new Set(gesture.keys.map(key => identity(key.track, destination(key.key))));
      this.renderTracks(clip); this.options.onPreview();
    } catch (error) { gesture.valid = false; this.options.onError(error); }
  }

  private finishKeyDrag(cancel: boolean): void {
    const gesture = this.pointerEdit;
    if (!gesture) return;
    this.pointerEdit = null;
    const doc = this.options.getDocument()!;
    let changed = false;
    try {
      if (cancel || !gesture.moved || !gesture.valid) {
        doc.cancelGesture();
        this.selected = new Set(gesture.keys.map(key => identity(key.track, key.key.time)));
        if (!cancel && !gesture.moved && gesture.clickSelection) {
          this.selected = new Set(gesture.clickMembers);
          this.playhead = gesture.keys.find(({track,key}) => identity(track,key.time) === gesture.clickSelection)!.key.time;
        }
      } else {
        changed = doc.commitGesture();
        this.followSelection();
      }
    } catch (error) { doc.cancelGesture(); this.options.onError(error); }
    finally {
      if (this.tracks.hasPointerCapture(gesture.pointer)) this.tracks.releasePointerCapture(gesture.pointer);
      this.options.onGestureState(false); this.syncKeyTarget(); this.render(); this.options.onCommit();
      if (changed) {
        const count = gesture.keys.length;
        this.options.onMessage(`${count === 1 ? 'Key' : count + ' keys'} ${gesture.duplicate ? 'duplicated' : 'moved'}.`);
      }
    }
  }

  private renderCurve(): void {
    const values = this.cubic.map(input => Number(input.value));
    if (values.some(value => !Number.isFinite(value))) return;
    const [x1, y1, x2, y2] = values as [number, number, number, number];
    const point = (x: number, y: number): string => `${20 + x * 160},${180 - y * 160}`;
    // Make room for overshoot, but never rescale under a handle being dragged.
    if (!this.curveEdit) {
      const low = Math.min(0, y1, y2), high = Math.max(1, y1, y2);
      this.curve.setAttribute('viewBox', `0 ${160 - high * 160} 200 ${(high - low) * 160 + 40}`);
    }
    this.curve.querySelector('#timeline-curve-path')!.setAttribute('d', this.easing.value === 'stepped' ? 'M20 180H180V20' : this.easing.value === 'linear' ? 'M20 180L180 20' : `M20 180C${point(x1,y1)} ${point(x2,y2)} 180 20`);
    this.curve.querySelector('#timeline-curve-guides')!.setAttribute('d', `M20 180L${point(x1,y1)}M180 20L${point(x2,y2)}`);
    this.curve.querySelectorAll<SVGCircleElement>('[data-curve-handle]').forEach((handle, index) => {
      handle.setAttribute('cx', String(20 + values[index * 2]! * 160)); handle.setAttribute('cy', String(180 - values[index * 2 + 1]! * 160));
    });
  }

  private beginCurve(event: PointerEvent): void {
    const handle = (event.target as Element).closest('[data-curve-handle]');
    if (!handle || event.button !== 0 || !this.prepare()) return;
    this.curveEdit = { pointer: event.pointerId, index: Number(handle.getAttribute('data-curve-handle')), values: this.cubic.map(input => input.value), easing: this.easing.value, moved: false };
    this.easing.value = 'cubic'; this.renderEasing();
    this.curve.setPointerCapture(event.pointerId); event.preventDefault();
  }

  private dragCurve(event: PointerEvent): void {
    const gesture = this.curveEdit;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const matrix = this.curve.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    this.cubic[gesture.index * 2]!.value = number(Math.max(0, Math.min(1, (point.x - 20) / 160)));
    this.cubic[gesture.index * 2 + 1]!.value = number(Math.max(MIN_EASING_Y, Math.min(MAX_EASING_Y, (180 - point.y) / 160)));
    gesture.moved = true; this.renderCurve();
  }

  private finishCurve(cancel: boolean): void {
    const gesture = this.curveEdit;
    if (!gesture) return;
    this.curveEdit = null;
    if (this.curve.hasPointerCapture(gesture.pointer)) this.curve.releasePointerCapture(gesture.pointer);
    if (cancel || !gesture.moved) {
      this.cubic.forEach((input, index) => { input.value = gesture.values[index]!; });
      this.easing.value = gesture.easing; this.renderEasing(); return;
    }
    const keys = this.selectedKeys(), id = this.clipId, easing = this.readEasing();
    if (id && keys.length) this.command('Easing changed.', doc => doc.updateKeys(id, keys.map(key => key.ref), { easing }));
  }

  playPause(): void { this.guard(() => this.togglePlayback()); }

  /** Comma/period (and arrows, inside the timeline) step one frame, ten with Shift; Home/End jump to the clip's ends.
   * Shifted punctuation differs between layouts, so the physical key decides. False when the key means nothing here. */
  stepPlayhead(event: KeyboardEvent, arrows = false): boolean {
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    const clip = this.clip(), key = event.key;
    const direction = key === ',' || event.code === 'Comma' || (arrows && key === 'ArrowLeft') ? -1
      : key === '.' || event.code === 'Period' || (arrows && key === 'ArrowRight') ? 1 : 0;
    if (!clip || (!direction && key !== 'Home' && key !== 'End')) return false;
    const step = direction * (event.shiftKey ? 10 : 1);
    this.guard(() => {
      if (!step) { this.seek(key === 'Home' ? 0 : clip.duration); return; }
      // Between frames, one step reaches the neighbouring whole frame.
      const frame = this.playhead * this.fps;
      const next = (step > 0 ? Math.floor(frame + 1e-6) : Math.ceil(frame - 1e-6)) + step;
      this.seek(Math.max(0, this.frameTime(next)));
    });
    return true;
  }

  private selectAllKeys(): void {
    const clip = this.clip();
    if (!clip || !this.prepare()) return;
    this.selected = new Set(clip.tracks.flatMap(track => track.keys.map(key => identity(track, key.time))));
    this.syncKeyTarget();
    this.render();
    this.options.onPreview();
  }

  /** Number of copied keys; zero leaves the previous copy alone. */
  copyKeys(): number {
    const keys = this.selectedKeys(), doc = this.options.getDocument();
    if (keys.length && doc) this.copied = { document: doc, keys };
    return doc ? keys.length : 0;
  }

  cutKeys(): void { this.guard(() => this.deleteKeys()); }

  /** Paste copied keys onto the same objects and channels of the open clip, starting at the playhead. */
  pasteKeys(): void {
    this.guard(() => {
      const copied = this.copied, clip = this.clip(), doc = this.options.getDocument();
      if (!copied || !doc) return;
      if (copied.document !== doc) throw new Error('These keys belong to another artboard. Copy keys in this artboard to paste them here.');
      if (!clip || !doc.animating) throw new Error('Open a clip in Animate to paste keys.');
      const times = copied.keys.map(entry => entry.key.time), first = Math.min(...times), time = this.snapped(this.playhead);
      if (time + Math.max(...times) - first > clip.duration + 1e-9) throw new Error('The copied keys would run past the end of the clip. Move the playhead earlier or lengthen the clip.');
      const tracks = [...clip.tracks], pasted = new Set<string>();
      // Latest first: each key then lands before its successor and keeps its own easing.
      for (const { track, key } of [...copied.keys].sort((a, b) => b.key.time - a.key.time)) {
        if (track.target === 'bone' ? !doc.rig.bones.some(bone => bone.id === track.id) : !doc.nodes.has(track.id)) {
          throw new Error('A copied key belongs to a layer or bone that no longer exists.');
        }
        const at = movedTime(key.time, first, time, clip.duration);
        const index = tracks.findIndex(other => other.target === track.target && other.id === track.id && other.property === track.property);
        const old = tracks[index];
        const next = { ...(old ?? track), keys: stepSignChanges(track.property, insertSample(old?.keys ?? [], { ...key, time: at }, track.property)) } as Track;
        if (old) tracks[index] = next; else tracks.push(next);
        pasted.add(identity(track, at));
      }
      this.command(`${pasted.size} ${pasted.size === 1 ? 'key' : 'keys'} pasted.`, current => current.setClipKeys({ ...clip, tracks }, 'Paste keys'), () => {
        this.selected = pasted;
        this.followSelection();
        this.valueContext = '';
      });
    });
  }

  /** Menu action: the playhead is the destination, unlike the button's Move to frame field. */
  duplicateKeysAtPlayhead(): void {
    this.guard(() => {
      const times = this.selectedKeys().map(entry => entry.key.time);
      if (!times.length) return;
      const first = Math.min(...times), time = this.snapped(this.playhead);
      if (sameKeyTime(time, first)) throw new Error('Move the playhead to the frame for the copy, then duplicate the keys.');
      if (time + Math.max(...times) - first > this.clip()!.duration + 1e-9) throw new Error('The copied keys would run past the end of the clip. Move the playhead earlier or lengthen the clip.');
      this.moveKeys(true, time);
    });
  }
  private moveKeys(duplicate: boolean, time = this.readNumber(this.keyTime, 0)): void {
    const id = this.clipId, keys = this.selectedKeys();
    if (!id || !keys.length) return;
    const first = Math.min(...keys.map(entry => entry.key.time));
    const duration = this.clip()!.duration;
    const destination = keys.map(entry => identity(entry.track, movedTime(entry.key.time,first,time,duration)));
    this.command(duplicate ? 'Keys duplicated.' : 'Keys moved.', doc => doc.updateKeys(id, keys.map(entry => entry.ref), { time }, duplicate), () => {
      this.selected = new Set(destination);
      this.followSelection();
      this.valueContext = '';
    });
  }
  private deleteKeys(): void {
    const id = this.clipId, keys = this.selectedKeys();
    if (!id || !keys.length) return;
    this.command(`${keys.length} ${keys.length === 1 ? 'key' : 'keys'} deleted.`, doc => doc.deleteKeys(id, keys.map(entry => entry.ref)), () => this.selected.clear());
  }
  private seek(seconds: number): void {
    if (!this.prepare()) { this.renderTransport(); return; }
    // A new value for the channel travels with the playhead; one for selected keys cannot.
    if (this.staged || this.pending?.keys.size) {
      this.renderTransport();
      void this.resolvePreview().then(ok => { if (ok) this.seek(seconds); });
      return;
    }
    this.playhead = Math.min(this.clip()?.duration ?? 0, seconds);
    if (this.selected.size) {
      this.selected.clear();
      this.render();
    } else {
      if (!this.pending) this.displayChannel();
      this.renderTransport();
    }
    this.options.onPreview();
  }
  private togglePlayback(): void {
    if (this.running) { this.pause(); return; }
    if (!this.prepare()) return;
    const clip = this.clip(), doc = this.options.getDocument();
    if (!clip || !doc?.animating) return;
    if (this.staged || this.pending?.keys.size) { void this.resolvePreview().then(ok => { if (ok) this.guard(() => this.togglePlayback()); }); return; }
    if (this.playhead >= clip.duration) this.playhead = 0;
    if (this.selected.size) { this.selected.clear(); this.render(); }
    if (!this.pending) this.displayChannel();
    this.originTime = performance.now();
    this.originSeconds = this.elapsed = this.playhead;
    this.running = true;
    this.play.textContent = 'Pause';
    this.play.setAttribute('aria-pressed', 'true');
    const tick = (now: number): void => {
      if (!this.running) return;
      if (this.options.getDocument() !== doc || !doc.animating || this.clip() !== clip || document.hidden) { this.pause(); return; }
      const absolute = this.originSeconds + (now - this.originTime) / 1000 * this.speed;
      this.elapsed = absolute;
      this.playhead = this.loop.checked ? absolute % clip.duration : Math.min(clip.duration, absolute);
      if (!this.pending && this.channels.some(channel => channel.track)) this.displayChannel();
      this.renderTransport();
      this.options.onPreview();
      if (!this.loop.checked && absolute >= clip.duration) { this.pause(); return; }
      this.request = requestAnimationFrame(tick);
    };
    this.renderTransport();
    this.options.onPreview();
    this.request = requestAnimationFrame(tick);
  }
}
