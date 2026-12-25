import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { applyAnimation, EASINGS } from '../src/ai/animation-recipe.ts';
import { message, SceneMap } from '../src/ai/layers.ts';
import { framingWarnings } from '../src/ai/pictures.ts';
import { buildRig } from '../src/ai/rig-recipe.ts';
import type { ArtworkValues, Track } from '../src/animation/clips.ts';
import type { PointerAction, StateInput, StateMachine, StateTransition } from '../src/animation/state-machine.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { ArtworkWorkspace, defaultEditor } from '../src/editor/workspace.ts';
import { bakePosterSvg } from '../src/export/bake.ts';
import { parsePath } from '../src/import/path.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../src/project/types.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { ComponentInstance, GroupNode, SceneNode, SvgImportResult, SvgScene } from '../src/scene/types.ts';

export const KITCHEN_DIRECTORY = 'examples/kitchen';
export const KITCHEN_PROJECT_PATH = `${KITCHEN_DIRECTORY}/kitchen.rigleaf-project.json`;
declare global { interface Window { RigleafKitchen: { importSvg(source: string): SvgImportResult } } }

type Point = readonly [number, number];
type Key<T> = readonly [time: number, value: T, easing?: string];
interface Motion { readonly rotate?: readonly Key<number>[]; readonly move?: readonly Key<Point>[]; readonly scale?: readonly Key<number | Point>[] }
/** A layer in ai/ANIMATION.md's recipe format, plus the channels that format leaves out. */
interface LayerMotion extends Motion {
  readonly opacity?: readonly Key<number>[];
  readonly pivot?: Point;
  readonly fill?: readonly Key<string>[];
  readonly stroke?: readonly Key<string>[];
  /** Steps in front of (positive) or behind its siblings. */
  readonly order?: readonly Key<number>[];
  readonly shapes?: Readonly<Record<string, readonly Key<number>[]>>;
}
interface Clip {
  readonly name: string;
  readonly duration: number;
  readonly loop: boolean;
  readonly bones?: Readonly<Record<string, Motion>>;
  readonly layers?: Readonly<Record<string, LayerMotion>>;
  readonly events?: readonly { readonly time: number; readonly name: string }[];
}
/** `component` is the name of the artboard to show. */
type Placed = Omit<ComponentInstance, 'artboardId'> & { readonly artboard: string };
interface Character {
  readonly name: string;
  readonly art: string;
  readonly rig?: Readonly<Record<string, unknown>>;
  /** Layer → name of the shape key → outline. */
  readonly shapes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly clips: readonly Clip[];
  /** Clips and layers by name. */
  readonly machine: StateMachine;
  /** Artboards shown instead of a group's own content, or on top at a position and scale. */
  readonly placed?: readonly { readonly name: string; readonly at: string | { readonly point: Point; readonly scale: number }; readonly shows: Placed }[];
}

// ── Building blocks for the motions ────────────────────────────────────────────────────────────────────────────────
const round = (value: number): number => Math.round(value * 1000) / 1000;
/** A seamless sine around the drawn pose; `phase` in turns delays it. */
const sway = (duration: number, amount: number, phase = 0, cycles = 1): readonly Key<number>[] =>
  Array.from({ length: 8 * cycles + 1 }, (_, i) => [round(duration * i / (8 * cycles)), round(amount * Math.sin(2 * Math.PI * (i / 8 - phase)))]);
const shift = (keys: readonly Key<number>[], direction: Point): readonly Key<Point>[] =>
  keys.map(([time, value]) => [time, [round(value * direction[0]), round(value * direction[1])]]);
/** Breathing: a little taller, a little narrower. */
const breathe = (duration: number, amount: number, phase = 0): readonly Key<Point>[] =>
  sway(duration, amount, phase).map(([time, value]) => [time, [round(1 - value * 0.6), round(1 + value)]]);
/** Rapid back and forth between two times, at rest on both ends. */
const shake = (from: number, to: number, step: number, amount: number): readonly Key<number>[] => {
  const count = Math.round((to - from) / step);
  return Array.from({ length: count + 1 }, (_, i) => [round(from + i * step), i === 0 || i === count ? 0 : i % 2 ? amount : -amount]);
};
const always = <T>(value: T): readonly Key<T>[] => [[0, value]];
/** The same motion on both halves of the face. */
const pair = (layer: string, motion: LayerMotion): Readonly<Record<string, LayerMotion>> => ({ [`Left_${layer}`]: motion, [`Right_${layer}`]: motion });
/** Laughing eyes between two times: arcs instead of eyeballs. */
const laugh = (from: number, to: number): Readonly<Record<string, LayerMotion>> => ({
  ...pair('Eye', { opacity: [[0, 1, 'hold'], [from, 0, 'hold'], [to, 1]] }), ...pair('Happy', { opacity: [[0, 0, 'hold'], [from, 1, 'hold'], [to, 0]] }) });
const blink = (duration: number, ...times: readonly number[]): Readonly<Record<string, LayerMotion>> =>
  pair('Eye', { scale: [[0, 1], ...times.flatMap((time): Key<number | Point>[] => [[time, 1], [round(time + 0.07), [1, 0.06]], [round(time + 0.16), 1]]), [duration, 1]] });
/** A puff that rises, grows and fades, then returns unseen. It has to be gone before `end`. */
const puff = (start: number, length: number, end: number, drift: number, size = 1.7): LayerMotion => {
  const gone = round(start + length), keys = <T>(from: T, to: T): readonly Key<T>[] => [...(start ? [[0, from] as Key<T>] : []), [start, from], [gone, to, 'hold'], [end, from]];
  return { move: keys<Point>([0, 0], [drift, -210]), scale: keys<number>(0.3, size),
    opacity: [...(start ? [[0, 0] as Key<number>] : []), [start, 0], [round(start + length * 0.25), 0.95], [gone, 0], [end, 0]] };
};
const MOUTH = {
  whistle: 'M-24 38C-24 30 -20 22 -14 18C-6 12 8 12 15 18C21 22 24 30 24 38C24 56 14 68 0 68C-14 68 -24 56 -24 38Z',
  shout: 'M-56 0C-58 -10 -50 -18 -38 -16C-12 -12 12 -12 38 -16C50 -18 58 -10 56 0C54 56 34 104 -1 106C-36 104 -54 58 -56 0Z',
  sleep: 'M-26 40C-26 36 -22 34 -18 37C-8 44 8 44 18 37C22 34 27 37 25 41C18 54 8 56 -1 56C-12 56 -22 52 -26 40Z',
};
const on = (input: string, value: boolean): StateTransition['when'] => ({ kind: 'toggle', input, value });
const trigger = (input: string): StateTransition['when'] => ({ kind: 'trigger', input });
const END: StateTransition['when'] = { kind: 'end' };
const toggle = (name: string, value: boolean): StateInput => ({ name, kind: 'toggle', value });
const click = (node: string, input: string): PointerAction => ({ node, on: 'click', send: { kind: 'trigger', input } });
const hover = (node: string, input: string): readonly PointerAction[] => [
  { node, on: 'enter', send: { kind: 'toggle', input, value: true } }, { node, on: 'leave', send: { kind: 'toggle', input, value: false } }];

// ── The cast ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** Bending spout, colors that heat up, a mouth that changes shape. */
const teapot: Character = {
  name: 'Teapot', art: 'teapot',
  shapes: { Mouth_Cavity: { Whistle: MOUTH.whistle } },
  rig: {
    bones: [
      { name: 'body', parent: null, start: [480, 850], end: [480, 600] },
      { name: 'lid', parent: 'body', start: [345, 384], end: [480, 384] },
      { name: 'spout-1', parent: 'body', start: [690, 690], end: [782, 638] },
      { name: 'spout-2', parent: 'spout-1', start: [782, 638], end: [845, 505] },
      { name: 'spout-3', parent: 'spout-2', start: [845, 505], end: [890, 398] },
    ],
    attach: [{ bone: 'body', layers: ['Handle', 'Body'] }, { bone: 'lid', layers: ['Lid'] }, { bone: 'spout-3', layers: ['Spout_Lip'] }],
    bend: [{ bones: ['spout-1', 'spout-2', 'spout-3'], layers: ['Spout_Base', 'Spout_Light'], smooth: 0.7 }],
    still: ['Shadow', 'Steam', 'Left_Foot', 'Right_Foot'],
  },
  clips: [
    { name: 'Idle', duration: 4, loop: true,
      bones: { body: { rotate: sway(4, 1.4) }, lid: { rotate: sway(4, -1.2, 0.1, 2) }, 'spout-1': { rotate: sway(4, 2, 0.1) }, 'spout-2': { rotate: sway(4, 3, 0.2) }, 'spout-3': { rotate: sway(4, 4, 0.3) } },
      layers: { Character: { pivot: [480, 920], scale: breathe(4, 0.012) }, ...blink(4, 1.1, 3.1),
        ...pair('Pupil', { move: [[0, [0, 0]], [1.3, [0, 0]], [1.5, [14, -8]], [2.6, [14, -8]], [2.8, [0, 0]], [4, [0, 0]]] }),
        Puff_1: puff(0.4, 2.4, 4, 26, 1.2) } },
    { name: 'Simmer', duration: 1.2, loop: true,
      bones: { body: { rotate: shake(0, 1.2, 0.1, 1.1) }, lid: { rotate: [[0, 0], [0.12, -9, 'out'], [0.25, 0, 'in'], [0.4, -5, 'out'], [0.52, 0, 'in'], [0.7, -11, 'out'], [0.86, 0, 'in'], [1.2, 0]] },
        'spout-1': { rotate: sway(1.2, 2) }, 'spout-2': { rotate: sway(1.2, 5, 0.12) }, 'spout-3': { rotate: sway(1.2, 7, 0.24) } },
      layers: { Character: { pivot: [480, 920], scale: breathe(1.2, 0.02) },
        Body_Base: { fill: always('#cf3425') }, Body_Light: { fill: always('#ff7352') }, Lid_Base: { fill: always('#cf3425') }, Lid_Light: { fill: always('#ff7352') },
        Knob: { fill: always('#cf3425') }, Knob_Light: { fill: always('#ff7352') }, Spout_Base: { fill: always('#cf3425') }, Spout_Light: { fill: always('#ff7352') },
        Handle_Base: { stroke: always('#cf3425') }, Handle_Light: { stroke: always('#ff7352') },
        Left_Eyebrow: { rotate: always(24), move: always([8, 18]) }, Right_Eyebrow: { rotate: always(-24), move: always([-8, 18]) },
        ...pair('Pupil', { scale: always(0.86) }), Mouth_Cavity: { shapes: { Whistle: always(0.55) } }, Tongue: { opacity: always(0) },
        Puff_1: puff(0, 0.7, 1.2, 20), Puff_2: puff(0.25, 0.75, 1.2, 10), Puff_3: puff(0.5, 0.65, 1.2, -14) } },
    { name: 'Whistle', duration: 2.4, loop: false, events: [{ time: 0.45, name: 'whistle' }, { time: 1.7, name: 'land' }],
      bones: { body: { rotate: [[0, 0], [0.3, 1], [0.5, -5, 'out'], [1.5, -4], [1.75, 0], [2.4, 0]] },
        lid: { rotate: [[0, 0], [0.4, 0], [0.55, -30, 'out'], [0.75, -20], [0.95, -31], [1.15, -21], [1.4, -28], [1.68, 0, 'out'], [1.78, -6], [1.9, 0], [2.4, 0]] },
        'spout-1': { rotate: [[0, 0], [0.3, 1], [0.52, -9, 'out'], [1.5, -7], [1.8, 1], [2.4, 0]] }, 'spout-2': { rotate: [[0, 0], [0.33, 2], [0.57, -12, 'out'], [1.5, -9], [1.85, 2], [2.4, 0]] },
        'spout-3': { rotate: [[0, 0], [0.36, 3], [0.62, -13, 'out'], [0.8, -6], [1, -13], [1.2, -6], [1.5, -11], [1.9, 3], [2.4, 0]] } },
      layers: { Character: { pivot: [480, 920], move: [[0, [0, 0]], [0.4, [0, 0]], [0.75, [0, -90], 'smooth'], [1.35, [0, -80]], [1.68, [0, 0]], [2.4, [0, 0]]],
        scale: [[0, 1], [0.3, [1.04, 0.9]], [0.5, [0.94, 1.08]], [0.9, 1], [1.6, [0.96, 1.05]], [1.76, [1.05, 0.9]], [2, [0.98, 1.03]], [2.4, 1]] },
        Shadow: { scale: [[0, 1], [0.4, 1.05], [0.75, 0.78], [1.35, 0.8], [1.7, 1.06], [2.4, 1]] },
        Left_Foot: { rotate: [[0, 0], [0.45, 0], [0.75, 16], [1.35, 14], [1.68, 0], [2.4, 0]] }, Right_Foot: { rotate: [[0, 0], [0.45, 0], [0.75, -16], [1.35, -14], [1.68, 0], [2.4, 0]] },
        Body_Base: { fill: [[0, '#e5674a'], [0.45, '#cf3425'], [1.5, '#cf3425'], [2.2, '#e5674a']] }, Body_Light: { fill: [[0, '#ff9b7d'], [0.45, '#ff7352'], [1.5, '#ff7352'], [2.2, '#ff9b7d']] },
        ...pair('Eyebrow', { move: [[0, [0, 0]], [0.5, [0, -22]], [1.5, [0, -20]], [2, [0, 0]], [2.4, [0, 0]]] }),
        ...pair('Eye', { scale: [[0, 1], [0.3, [1.05, 0.7]], [0.5, 1.12], [1.5, 1.1], [1.78, [1.05, 0.6]], [2.1, 1], [2.4, 1]] }),
        Mouth_Cavity: { shapes: { Whistle: [[0, 0], [0.4, 1], [1.55, 1], [1.9, 0]] } }, Tongue: { opacity: [[0, 1], [0.3, 0], [1.6, 0], [1.9, 1]] },
        Puff_1: puff(0.45, 0.8, 2.4, 0, 2.3), Puff_2: puff(0.65, 0.8, 2.4, -50, 2.2), Puff_3: puff(0.85, 0.8, 2.4, -90, 2.8) } },
  ],
  machine: {
    initial: 'Idle', inputs: [toggle('hot', false), { name: 'whistle', kind: 'trigger' }],
    states: [{ name: 'Idle', clip: 'Idle', loop: true }, { name: 'Simmering', clip: 'Simmer', loop: true }, { name: 'Whistling', clip: 'Whistle', loop: false }],
    transitions: [{ from: null, to: 'Whistling', when: trigger('whistle'), duration: 0.1 }, { from: 'Idle', to: 'Simmering', when: on('hot', true), duration: 0.6 },
      { from: 'Simmering', to: 'Idle', when: on('hot', false), duration: 0.8 }, { from: 'Whistling', to: 'Idle', when: END, duration: 0.25 }],
    pointers: [...hover('Character', 'hot'), click('Character', 'whistle')],
  },
};

const HAND_TURNS: readonly Key<number>[] = [[0, 0], [0.25, -20], [1.7, 1080, 'out'], [2.2, 1080]];
/** Planted feet on IK legs, and a blink that runs beside every state. */
const clock: Character = {
  name: 'Clock', art: 'clock',
  shapes: { Mouth_Cavity: { Shout: MOUTH.shout } },
  rig: {
    bones: [
      { name: 'body', parent: null, start: [500, 720], end: [500, 480] },
      { name: 'hammer', parent: 'body', start: [500, 262], end: [500, 134] },
      { name: 'left-bell', parent: 'body', start: [352, 312], end: [300, 246] },
      { name: 'right-bell', parent: 'body', start: [648, 312], end: [700, 246] },
      { name: 'hour-hand', parent: 'body', start: [490, 544], end: [572, 566] },
      { name: 'minute-hand', parent: 'body', start: [490, 544], end: [396, 573] },
      { name: 'left-thigh', parent: 'body', start: [428, 698], end: [402, 796] },
      { name: 'left-shin', parent: 'left-thigh', start: [402, 796], end: [428, 892] },
      { name: 'right-thigh', parent: 'body', start: [572, 698], end: [598, 796] },
      { name: 'right-shin', parent: 'right-thigh', start: [598, 796], end: [572, 892] },
    ],
    ik: [{ bone: 'left-shin', target: 'left-step', bend: 'counterclockwise' }, { bone: 'right-shin', target: 'right-step', bend: 'clockwise' }],
    attach: [{ bone: 'body', layers: ['Character'] }, { bone: 'hammer', layers: ['Hammer'] }, { bone: 'left-bell', layers: ['Left_Bell'] }, { bone: 'right-bell', layers: ['Right_Bell'] },
      { bone: 'hour-hand', layers: ['Hour_Hand'] }, { bone: 'minute-hand', layers: ['Minute_Hand'] }, { bone: 'left-step', layers: ['Left_Shoe'] }, { bone: 'right-step', layers: ['Right_Shoe'] }],
    bend: [{ bones: ['left-thigh', 'left-shin'], layers: ['Left_Leg'] }, { bones: ['right-thigh', 'right-shin'], layers: ['Right_Leg'] }],
    still: ['Shadow'],
  },
  clips: [
    { name: 'Idle', duration: 4, loop: true,
      bones: { body: { move: shift(sway(4, 1, 0, 2).map(([time, value]): Key<number> => [time, value + 1]), [0, 7]), rotate: sway(4, 2) },
        'minute-hand': { rotate: [0, 1, 2, 3].flatMap((second): Key<number>[] => [[second, second % 2 ? 7 : 0, 'hold'], [second + 0.88, second % 2 ? 7 : 0, 'overshoot']]).concat([[4, 0]]) },
        'hour-hand': { rotate: sway(4, 2.5) }, hammer: { rotate: sway(4, 3, 0.2) }, 'left-bell': { rotate: sway(4, 1.5, 0.1) }, 'right-bell': { rotate: sway(4, 1.5, 0.15) } },
      layers: pair('Pupil', { move: [[0, [0, 0]], [0.9, [0, 0]], [1.05, [-14, 4]], [1.9, [-14, 4]], [2.05, [10, 4]], [2.9, [10, 4]], [3.1, [0, 0]], [4, [0, 0]]] }) },
    { name: 'Walk', duration: 1, loop: true, events: [{ time: 0.45, name: 'left-step' }, { time: 0.95, name: 'right-step' }],
      bones: { body: { move: [[0, [0, 14]], [0.22, [14, 0]], [0.5, [0, 14]], [0.72, [-14, 0]], [1, [0, 14]]], rotate: [[0, 0], [0.22, 5], [0.5, 0], [0.72, -5], [1, 0]] },
        'left-step': { move: [[0, [0, 0]], [0.22, [-14, -66]], [0.45, [0, 0]], [1, [0, 0]]], rotate: [[0, 0], [0.22, 16], [0.45, 0], [1, 0]] },
        'right-step': { move: [[0, [0, 0]], [0.5, [0, 0]], [0.72, [14, -66]], [0.95, [0, 0]], [1, [0, 0]]], rotate: [[0, 0], [0.5, 0], [0.72, -16], [0.95, 0], [1, 0]] },
        hammer: { rotate: sway(1, 12, 0.12) }, 'left-bell': { rotate: sway(1, 4, 0.1, 2) }, 'right-bell': { rotate: sway(1, 4, 0.2, 2) }, 'minute-hand': { rotate: sway(1, 9, 0.2) }, 'hour-hand': { rotate: sway(1, 9, 0.2) } },
      layers: pair('Eyebrow', { move: [[0, [0, 0]], [0.22, [0, -10]], [0.5, [0, 0]], [0.72, [0, -10]], [1, [0, 0]]] }) },
    { name: 'Ring', duration: 2.4, loop: false, events: [{ time: 0.35, name: 'ring' }, { time: 1.8, name: 'quiet' }],
      bones: { body: { move: [[0, [0, 0]], [0.25, [0, 46]], [0.45, [0, -46], 'out'], [0.65, [0, 18]], [0.85, [0, -30]], [1.05, [0, 18]], [1.25, [0, -26]], [1.45, [0, 18]], [1.65, [0, 4]], [1.9, [0, 20]], [2.4, [0, 0]]],
        rotate: [[0, 0], ...shake(0.35, 1.8, 0.0725, 3).map(([time, value]): Key<number> => [time, value]), [2.4, 0]] },
        'left-step': { move: [[0, [0, 0]], [0.3, [0, 0]], [0.45, [-10, -44]], [0.65, [0, 0]], [0.85, [-10, -30]], [1.05, [0, 0]], [1.25, [-10, -26]], [1.45, [0, 0]], [2.4, [0, 0]]] },
        'right-step': { move: [[0, [0, 0]], [0.3, [0, 0]], [0.45, [10, -44]], [0.65, [0, 0]], [0.85, [10, -30]], [1.05, [0, 0]], [1.25, [10, -26]], [1.45, [0, 0]], [2.4, [0, 0]]] },
        hammer: { rotate: [[0, 0], [0.25, 0], ...shake(0.3, 1.8, 0.05, 27), [2.4, 0]] },
        'left-bell': { rotate: [[0, 0], ...shake(0.35, 1.85, 0.05, 6), [2.4, 0]] }, 'right-bell': { rotate: [[0, 0], ...shake(0.35, 1.85, 0.05, -6), [2.4, 0]] },
        'minute-hand': { rotate: HAND_TURNS }, 'hour-hand': { rotate: HAND_TURNS.map(([time, value, easing]) => easing ? [time, value / 3, easing] : [time, value / 3]) } },
      layers: { Shadow: { scale: [[0, 1], [0.25, 1.05], [0.45, 0.9], [0.65, 1], [0.85, 0.94], [1.05, 1], [2.4, 1]] },
        ...pair('Eyebrow', { move: [[0, [0, 0]], [0.4, [0, -20]], [1.7, [0, -18]], [2.1, [0, 0]], [2.4, [0, 0]]] }),
        ...pair('Pupil', { scale: [[0, 1], [0.35, 0.68], [1.7, 0.68], [2.1, 1], [2.4, 1]] }), Mouth_Cavity: { shapes: { Shout: [[0, 0], [0.35, 1], [1.7, 1], [2.1, 0]] } } } },
    { name: 'Blink', duration: 3.4, loop: true, layers: blink(3.4, 0.9, 1.2, 2.8) },
  ],
  machine: {
    initial: 'Idle', inputs: [toggle('walking', false), { name: 'ring', kind: 'trigger' }],
    states: [{ name: 'Idle', clip: 'Idle', loop: true }, { name: 'Walking', clip: 'Walk', loop: true }, { name: 'Ringing', clip: 'Ring', loop: false }],
    transitions: [{ from: null, to: 'Ringing', when: trigger('ring'), duration: 0.1 }, { from: 'Idle', to: 'Walking', when: on('walking', true), duration: 0.25 },
      { from: 'Walking', to: 'Idle', when: on('walking', false), duration: 0.3 }, { from: 'Ringing', to: 'Idle', when: END, duration: 0.2 }],
    layers: [{ name: 'Eyes', initial: 'Blinking', states: [{ name: 'Blinking', clip: 'Blink', loop: true }], transitions: [] }],
    pointers: [...hover('Character', 'walking'), click('Character', 'ring')],
  },
};

const PETALS: readonly (readonly [layer: string, angle: number])[] = [['Petal_1', 180], ['Petal_2', 120], ['Petal_3', -120], ['Petal_4', 60], ['Petal_5', -60], ['Petal_6', 0]];
/** Petals from open (0) to a bud (1): each slims down with a shape key while it swings up around the stem. */
const petals = (closed: readonly Key<number>[]): Readonly<Record<string, LayerMotion>> => Object.fromEntries(PETALS.flatMap(([layer, angle]): [string, LayerMotion][] => [
  [layer, { pivot: [500, 236], rotate: closed.map(([time, value]): Key<number> => [time, round(-angle * 0.84 * value)]) }],
  [`${layer}_Shape`, { shapes: { Bud: closed } }]]));
const pose = (closed: readonly Key<number>[], loop = false): Pick<Clip, 'bones' | 'layers'> => {
  const lean = (bones: Readonly<Record<string, number>>): Readonly<Record<string, Motion>> =>
    Object.fromEntries(Object.entries(bones).map(([bone, angle], i) => [bone, { rotate: loop ? sway(4, 0.9, i * 0.06).map(([time, value]): Key<number> => [time, round(angle + value)]) : closed.map(([time, value]): Key<number> => [time, round(angle * value)]) }]));
  // Eyeballs and closed eyes swap at once, while the eyes are a thin line.
  const shut = closed.map(([time, value], i): Key<number> => [time, value > 0.9 && (closed[i + 1]?.[1] ?? value) > 0.9 ? 1 : 0, 'hold']);
  return { bones: lean({ 'stem-1': 7, 'stem-2': 11, 'stem-3': 17, 'stem-4': 22, bloom: 14, 'left-leaf-1': -22, 'left-leaf-2': -18, 'right-leaf-1': 26, 'right-leaf-2': 18 }),
    layers: { ...petals(closed), Flower_Center: { pivot: [500, 236], scale: closed.map(([time, value]): Key<number> => [time, round(1 - value * 0.45)]), order: closed.flatMap(([time, value], i): Key<number>[] => {
        const next = closed[i + 1], swaps = next && (value > 0.5) !== (next[1] > 0.5);
        return [...(i ? [] : [[time, value > 0.5 ? -6 : 0] as Key<number>]), ...(swaps ? [[round((time + next[0]) / 2), next[1] > 0.5 ? -6 : 0] as Key<number>] : [])];
      }) },
      ...pair('Eye', { scale: closed.map(([time, value]): Key<Point> => [time, [1, round(1 - value * 0.92)]]), opacity: shut.map(([time, value]): Key<number> => [time, 1 - value, 'hold']) }),
      ...pair('Asleep', { opacity: shut }),
      Mouth_Cavity: { shapes: { Sleep: closed } }, Tongue: { opacity: closed.map(([time, value]): Key<number> => [time, round(1 - value)]) } } };
};
/** Bending stem and leaves, and petals that fold into a bud. */
const flower: Character = {
  name: 'Flower', art: 'flower',
  shapes: { Mouth_Cavity: { Sleep: MOUTH.sleep }, ...Object.fromEntries(PETALS.map(([layer]) => [`${layer}_Shape`, { Bud: 'M0 0C-18 -30 -40 -78 -32 -116C-22 -152 22 -152 32 -116C40 -78 18 -30 0 0Z' }])) },
  rig: {
    bones: [
      { name: 'pot', parent: null, start: [500, 886], end: [500, 660] },
      { name: 'stem-1', parent: 'pot', start: [499, 632], end: [492, 548] }, { name: 'stem-2', parent: 'stem-1', start: [492, 548], end: [499, 456] },
      { name: 'stem-3', parent: 'stem-2', start: [499, 456], end: [508, 366] }, { name: 'stem-4', parent: 'stem-3', start: [508, 366], end: [500, 270] },
      { name: 'bloom', parent: 'stem-4', start: [500, 270], end: [500, 150] },
      { name: 'left-leaf-1', parent: 'stem-1', start: [496, 548], end: [390, 494] }, { name: 'left-leaf-2', parent: 'left-leaf-1', start: [390, 494], end: [275, 425] },
      { name: 'right-leaf-1', parent: 'stem-2', start: [505, 494], end: [612, 438] }, { name: 'right-leaf-2', parent: 'right-leaf-1', start: [612, 438], end: [722, 376] },
    ],
    attach: [{ bone: 'pot', layers: ['Pot'] }, { bone: 'bloom', layers: ['Flower'] }],
    bend: [{ bones: ['stem-1', 'stem-2', 'stem-3', 'stem-4'], layers: ['Stem'], smooth: 0.8 }, { bones: ['left-leaf-1', 'left-leaf-2'], layers: ['Left_Leaf', 'Left_Leaf_Light'], smooth: 0.8 },
      { bones: ['right-leaf-1', 'right-leaf-2'], layers: ['Right_Leaf', 'Right_Leaf_Light'], smooth: 0.8 }],
    still: ['Shadow', 'Left_Foot', 'Right_Foot'],
  },
  clips: [
    { name: 'Sway', duration: 4, loop: true,
      bones: { pot: { rotate: sway(4, 1) }, 'stem-1': { rotate: sway(4, 3, 0.04) }, 'stem-2': { rotate: sway(4, 4, 0.1) }, 'stem-3': { rotate: sway(4, 5, 0.16) }, 'stem-4': { rotate: sway(4, 6, 0.22) }, bloom: { rotate: sway(4, 6, 0.3) },
        'left-leaf-1': { rotate: sway(4, 5, 0.2) }, 'left-leaf-2': { rotate: sway(4, 7, 0.32) }, 'right-leaf-1': { rotate: sway(4, 5, 0.25) }, 'right-leaf-2': { rotate: sway(4, 7, 0.37) } },
      layers: { Pot: { pivot: [500, 886], scale: breathe(4, 0.012) }, ...blink(4, 0.7, 2.6),
        ...pair('Pupil', { move: [[0, [0, 0]], [1, [0, 0]], [1.2, [4, -12]], [2.3, [4, -12]], [2.5, [0, 0]], [4, [0, 0]]] }) } },
    { name: 'Fall asleep', duration: 1.6, loop: false, ...pose([[0, 0], [0.5, 0.25], [1.4, 1], [1.6, 1]]) },
    { name: 'Asleep', duration: 4, loop: true, ...pose([[0, 1], [4, 1]], true) },
    { name: 'Wake up', duration: 1.4, loop: false, events: [{ time: 0.8, name: 'bloom' }], ...pose([[0, 1], [0.2, 1], [0.8, -0.08, 'out'], [1.1, 0.03], [1.4, 0]].map(([time, value, easing]): Key<number> => {
      const clamped = Math.max(0, value as number); return easing ? [time as number, clamped, easing as string] : [time as number, clamped]; })) },
    { name: 'Dance', duration: 2.4, loop: false, events: [0.3, 0.9, 1.5, 2.1].map(time => ({ time, name: 'beat' })),
      bones: { pot: { rotate: [[0, 0], [0.3, -6], [0.9, 6], [1.5, -6], [2.1, 4], [2.4, 0]] }, 'stem-1': { rotate: [[0, 0], [0.34, 9], [0.94, -9], [1.54, 9], [2.1, -5], [2.4, 0]] }, 'stem-2': { rotate: [[0, 0], [0.38, 14], [0.98, -14], [1.58, 14], [2.12, -6], [2.4, 0]] },
        'stem-3': { rotate: [[0, 0], [0.42, 16], [1.02, -16], [1.62, 16], [2.14, -7], [2.4, 0]] }, 'stem-4': { rotate: [[0, 0], [0.46, -14], [1.06, 14], [1.66, -14], [2.16, 5], [2.4, 0]] }, bloom: { rotate: [[0, 0], [0.5, -16], [1.1, 16], [1.7, -16], [2.2, 6], [2.4, 0]] },
        'left-leaf-1': { rotate: [[0, 0], [0.3, 24], [0.6, -8], [0.9, 24], [1.2, -8], [1.5, 24], [1.8, -8], [2.4, 0]] }, 'left-leaf-2': { rotate: [[0, 0], [0.36, 18], [0.66, -10], [0.96, 18], [1.26, -10], [1.56, 18], [1.86, -10], [2.4, 0]] },
        'right-leaf-1': { rotate: [[0, 0], [0.3, -24], [0.6, 8], [0.9, -24], [1.2, 8], [1.5, -24], [1.8, 8], [2.4, 0]] }, 'right-leaf-2': { rotate: [[0, 0], [0.36, -18], [0.66, 10], [0.96, -18], [1.26, 10], [1.56, -18], [1.86, 10], [2.4, 0]] } },
      layers: { Left_Foot: { rotate: [[0, 0], [0.3, 0], [0.6, 16], [0.9, 0], [1.5, 0], [1.8, 16], [2.1, 0], [2.4, 0]] }, Right_Foot: { rotate: [[0, 0], [0.3, -16], [0.6, 0], [0.9, 0], [1.2, -16], [1.5, 0], [2.4, 0]] },
        ...laugh(0.2, 2.15) } },
  ],
  machine: {
    initial: 'Awake', inputs: [toggle('awake', true), { name: 'dance', kind: 'trigger' }],
    states: [{ name: 'Awake', clip: 'Sway', loop: true }, { name: 'Falling asleep', clip: 'Fall asleep', loop: false }, { name: 'Asleep', clip: 'Asleep', loop: true }, { name: 'Waking up', clip: 'Wake up', loop: false }, { name: 'Dancing', clip: 'Dance', loop: false }],
    transitions: [{ from: 'Awake', to: 'Dancing', when: trigger('dance'), duration: 0.15 }, { from: 'Awake', to: 'Falling asleep', when: on('awake', false), duration: 0.3 }, { from: 'Falling asleep', to: 'Asleep', when: END, duration: 0.3 },
      { from: 'Asleep', to: 'Waking up', when: on('awake', true), duration: 0.2 }, { from: 'Waking up', to: 'Awake', when: END, duration: 0.4 }, { from: 'Dancing', to: 'Awake', when: END, duration: 0.2 }],
    pointers: [{ node: 'Pot', on: 'click', send: { kind: 'toggle', input: 'awake', value: 'flip' } }, click('Plant', 'dance')],
  },
};

/** Runs inside the toaster with states of its own. */
const toast: Character = {
  name: 'Toast', art: 'toast',
  shapes: { Mouth_Cavity: { Shout: MOUTH.shout } },
  clips: [
    { name: 'Idle', duration: 3.6, loop: true, layers: { Slice: { pivot: [160, 312], scale: breathe(3.6, 0.02) }, ...blink(3.6, 0.6, 2.2),
      ...pair('Pupil', { move: [[0, [0, 0]], [1, [0, 0]], [1.2, [-7, 2]], [1.9, [-7, 2]], [2.1, [6, 2]], [2.9, [6, 2]], [3.1, [0, 0]], [3.6, [0, 0]]] }) } },
    { name: 'Cheer', duration: 3, loop: false, layers: {
      Slice: { pivot: [160, 312], scale: [[0, 1], [0.3, [1.06, 0.9]], [0.5, [0.94, 1.06]], [1.1, 1], [1.22, [1.12, 0.84]], [1.42, [0.95, 1.05]], [1.62, [1.06, 0.92]], [1.82, [0.96, 1.04]], [2.05, [1.1, 0.86]], [2.25, [0.95, 1.05]], [3, 1]] },
      ...laugh(1.15, 2.05),
      Mouth_Cavity: { shapes: { Shout: [[0, 0], [0.45, 1], [2.6, 1], [3, 0]] } } } },
  ],
  machine: {
    initial: 'Idle', inputs: [{ name: 'cheer', kind: 'trigger' }],
    states: [{ name: 'Idle', clip: 'Idle', loop: true }, { name: 'Cheering', clip: 'Cheer', loop: false }],
    transitions: [{ from: null, to: 'Cheering', when: trigger('cheer'), duration: 0.05 }, { from: 'Cheering', to: 'Idle', when: END, duration: 0.2 }],
  },
};
/** A placed artboard that changes its place in the drawing order in mid-air. */
const toaster: Character = {
  name: 'Toaster', art: 'toaster',
  rig: {
    bones: [
      { name: 'body', parent: null, start: [420, 866], end: [420, 600] }, { name: 'lever', parent: 'body', start: [704, 577], end: [760, 577] },
      { name: 'cord-1', parent: 'body', start: [150, 803], end: [50, 822] }, { name: 'cord-2', parent: 'cord-1', start: [50, 822], end: [-30, 776] },
      { name: 'cord-3', parent: 'cord-2', start: [-30, 776], end: [-62, 690] }, { name: 'cord-4', parent: 'cord-3', start: [-62, 690], end: [-40, 600] },
    ],
    attach: [{ bone: 'body', layers: ['Back', 'Toast', 'Front'] }, { bone: 'lever', layers: ['Lever'] }, { bone: 'cord-4', layers: ['Plug'] }],
    bend: [{ bones: ['cord-1', 'cord-2', 'cord-3', 'cord-4'], layers: ['Cord_Line'], smooth: 0.8 }],
    still: ['Shadow', 'Left_Foot', 'Right_Foot'],
  },
  clips: [
    { name: 'Idle', duration: 3.6, loop: true,
      bones: { body: { rotate: sway(3.6, 0.8) }, 'cord-1': { rotate: sway(3.6, 3, 0, 2) }, 'cord-2': { rotate: sway(3.6, 4, 0.12, 2) }, 'cord-3': { rotate: sway(3.6, 6, 0.24, 2) }, 'cord-4': { rotate: sway(3.6, 8, 0.36, 2) } },
      layers: { Front: { pivot: [420, 868], scale: breathe(3.6, 0.01) }, Back: { pivot: [420, 868], scale: breathe(3.6, 0.01) }, Toast: { pivot: [420, 417], move: shift(sway(3.6, 3, 0.1), [0, 1]) },
        ...blink(3.6, 1.4, 3), ...pair('Pupil', { move: [[0, [0, 0]], [1.6, [0, 0]], [1.8, [6, -22]], [2.7, [6, -22]], [2.9, [0, 0]], [3.6, [0, 0]]] }) } },
    { name: 'Toasting', duration: 1.2, loop: true,
      bones: { body: { rotate: shake(0, 1.2, 0.1, 0.7) }, lever: { move: always([0, 120]) }, 'cord-1': { rotate: sway(1.2, 3) }, 'cord-2': { rotate: sway(1.2, 5, 0.15) }, 'cord-3': { rotate: sway(1.2, 8, 0.3) }, 'cord-4': { rotate: sway(1.2, 11, 0.45) } },
      layers: { Slot: { fill: [[0, '#d9480f'], [0.6, '#ff8a2a'], [1.2, '#d9480f']] }, Toast: { pivot: [420, 417], move: [[0, [0, 74]], [0.6, [0, 80]], [1.2, [0, 74]]] },
        Body_Light: { fill: [[0, '#ffd363'], [0.6, '#ffc04a'], [1.2, '#ffd363']] }, Left_Cheek: { fill: always('#ff7d5c') }, Right_Cheek: { fill: always('#ff7d5c') },
        ...pair('Eye', { scale: always([1.04, 0.55]) }), Left_Eyebrow: { rotate: always(16), move: always([6, 26]) }, Right_Eyebrow: { rotate: always(-16), move: always([-6, 26]) } } },
    { name: 'Pop', duration: 3.4, loop: false, events: [{ time: 0.4, name: 'pop' }, { time: 1.15, name: 'land' }, { time: 2.85, name: 'back' }],
      bones: { lever: { move: [[0, [0, 0]], [0.25, [0, 120]], [0.38, [0, 120]], [0.46, [0, -8], 'out'], [0.6, [0, 0]], [3.4, [0, 0]]] },
        'cord-1': { rotate: [[0, 0], [0.45, 5], [0.8, -3], [1.2, 2], [1.6, 0], [3.4, 0]] }, 'cord-2': { rotate: [[0, 0], [0.5, 8], [0.88, -5], [1.28, 3], [1.7, 0], [3.4, 0]] }, 'cord-3': { rotate: [[0, 0], [0.55, 12], [0.95, -7], [1.35, 4], [1.8, 0], [3.4, 0]] }, 'cord-4': { rotate: [[0, 0], [0.6, 16], [1.02, -9], [1.42, 5], [1.9, 0], [3.4, 0]] } },
      layers: {
        Toast: { pivot: [420, 417], order: [[0, 0], [0.75, 1], [2.55, 0]],
          move: [[0, [0, 0]], [0.25, [0, 74]], [0.38, [0, 74]], [0.72, [90, -205], 'smooth'], [0.95, [320, 0], 'linear'], [1.12, [446, 389], 'linear'], [1.4, [446, 389]], [1.58, [446, 335]], [1.74, [446, 389]], [2.05, [446, 389]], [2.4, [170, -205]], [2.62, [0, -170]], [2.85, [0, 26]], [3.05, [0, -6]], [3.4, [0, 0]]],
          rotate: [[0, 0], [0.45, 0], [1.12, 360], [2.1, 360], [2.62, 0], [3.4, 0]], scale: [[0, 1], [0.5, 1], [1.12, 0.8], [2.1, 0.8], [2.6, 1], [3.4, 1]] },
        Front: { pivot: [420, 868], scale: [[0, 1], [0.32, [1.04, 0.92]], [0.46, [0.95, 1.08]], [0.7, [1.02, 0.98]], [0.95, 1], [2.8, 1], [2.92, [1.05, 0.92]], [3.12, [0.98, 1.03]], [3.4, 1]] },
        Back: { pivot: [420, 868], scale: [[0, 1], [0.32, [1.04, 0.92]], [0.46, [0.95, 1.08]], [0.7, [1.02, 0.98]], [0.95, 1], [2.8, 1], [2.92, [1.05, 0.92]], [3.12, [0.98, 1.03]], [3.4, 1]] },
        Slot: { fill: [[0, '#7a430d'], [0.3, '#ff8a2a'], [0.5, '#ff8a2a'], [1.2, '#7a430d']] },
        ...pair('Pupil', { move: [[0, [0, 0]], [0.4, [0, 6]], [0.7, [12, -28]], [1.1, [22, 14]], [2.05, [22, 14]], [2.4, [12, -28]], [2.85, [0, -24]], [3.2, [0, 0]], [3.4, [0, 0]]] }),
        ...pair('Eyebrow', { move: [[0, [0, 0]], [0.3, [0, 12]], [0.5, [0, -16]], [1.2, [0, -6]], [2.4, [0, -14]], [3.1, [0, 0]], [3.4, [0, 0]]] }) } },
  ],
  machine: {
    initial: 'Idle', inputs: [toggle('toasting', false), { name: 'pop', kind: 'trigger' }],
    states: [{ name: 'Idle', clip: 'Idle', loop: true }, { name: 'Toasting', clip: 'Toasting', loop: true }, { name: 'Popping', clip: 'Pop', loop: false }],
    transitions: [{ from: null, to: 'Popping', when: trigger('pop'), duration: 0.1 }, { from: 'Idle', to: 'Toasting', when: on('toasting', true), duration: 0.35 },
      { from: 'Toasting', to: 'Idle', when: on('toasting', false), duration: 0.35 }, { from: 'Popping', to: 'Idle', when: END, duration: 0.2 }],
    pointers: [...hover('Front', 'toasting'), click('Front', 'pop')],
  },
  placed: [{ name: 'Toast', at: 'Toast',
    shows: { artboard: 'Toast', clip: null, loop: true, speed: 1, start: 0, states: { links: [{ from: 'pop', to: 'cheer' }] } } }],
};

const NIGHT: Readonly<Record<string, string>> = { Wall: '#6f6796', Sky: '#27315f', Hill_Back: '#3f6a72', Hill_Front: '#2f5660', Table_Top: '#a5788a', Table_Edge: '#7f5871',
  Frame: '#cfc6e6', Sill: '#a08fae', Left_Board: '#8a6379', Right_Board: '#8a6379', Cloud_1: '#5a6699', Cloud_2: '#5a6699' };
const drift: Readonly<Record<string, LayerMotion>> = { Cloud_1: { move: shift(sway(8, 26), [1, 0]) }, Cloud_2: { move: shift(sway(8, 20, 0.3), [1, 0]) } };
const place = (name: string, x: number, inputs: Readonly<Record<string, string>>): NonNullable<Character['placed']>[number] => ({ name, at: { point: [x, 354], scale: 0.45 },
  shows: { artboard: name, clip: null, loop: true, speed: 1, start: 0, states: { links: Object.entries(inputs).map(([from, to]) => ({ from, to })) } } });
/** Everyone together. Its inputs reach the state machines of the placed artboards. */
const kitchen: Character = {
  name: 'Kitchen', art: 'kitchen',
  clips: [
    { name: 'Day', duration: 8, loop: true, layers: { ...drift, Sun_Rays: { pivot: [900, 160], rotate: sway(8, 20) } } },
    { name: 'Night', duration: 8, loop: true, layers: {
      ...Object.fromEntries(Object.entries(NIGHT).map(([layer, color]) => [layer, { ...drift[layer], fill: always(color) }])),
      Sun: { move: always([0, 300]) }, Moon: { opacity: always(1), move: shift(sway(8, 4), [0, 1]) },
      ...Object.fromEntries([1, 2, 3, 4].map((star, i) => [`Star_${star}`, { opacity: sway(8, 0.4, i * 0.27, 2).map(([time, value]): Key<number> => [time, round(0.6 + value)]) }])) } },
  ],
  machine: {
    initial: 'Day', inputs: [toggle('day', true), { name: 'party', kind: 'trigger' }],
    states: [{ name: 'Day', clip: 'Day', loop: true }, { name: 'Night', clip: 'Night', loop: true }],
    transitions: [{ from: 'Day', to: 'Night', when: on('day', false), duration: 1.4 }, { from: 'Night', to: 'Day', when: on('day', true), duration: 1.4 }],
    pointers: [{ node: 'Window', on: 'click', send: { kind: 'toggle', input: 'day', value: 'flip' } }],
  },
  placed: [place('Teapot', 20, { party: 'whistle' }), place('Clock', 372, { party: 'ring' }), place('Flower', 690, { day: 'awake', party: 'dance' }), place('Toaster', 1092, { party: 'pop' })],
};
/** Kitchen first: that is what opens. */
const CAST: readonly Character[] = [kitchen, teapot, clock, flower, toaster, toast];

// ── Assembly ───────────────────────────────────────────────────────────────────────────────────────────────────────
function mapNodes(node: SceneNode, change: (node: SceneNode) => SceneNode): SceneNode {
  return change(node.kind === 'group' ? { ...node, children: node.children.map(child => mapNodes(child, change)) } : node);
}
function withShapes(scene: SvgScene, shapes: NonNullable<Character['shapes']>): SvgScene {
  const root = mapNodes(scene.root, node => {
    const keys = node.kind === 'path' && node.sourceId ? shapes[node.sourceId] : undefined;
    return keys ? { ...node, shapes: Object.entries(keys).map(([name, outline]) => ({ id: name.toLowerCase(), name, commands: parsePath(outline) })) } as SceneNode : node;
  });
  return { ...scene, root: root as GroupNode };
}
/** Color, shape and draw-order keys, which the recipe format does not have. */
function lookTracks(clip: Clip, map: SceneMap): readonly Track[] {
  return Object.entries(clip.layers ?? {}).flatMap(([ref, motion]) => {
    const { id } = map.layer(ref);
    const track = <T>(property: keyof ArtworkValues, keys: readonly Key<T>[] | undefined, read: (value: T) => number): readonly Track[] => keys
      ? [{ target: 'artwork', id, property, keys: keys.map(([time, value, easing]) => ({ time, value: read(value), easing: property === 'order' ? 'stepped' : EASINGS[easing ?? 'smooth']! })) }] : [];
    const color = (value: string): number => Number.parseInt(value.slice(1), 16);
    return [...track('fill', motion.fill, color), ...track('stroke', motion.stroke, color), ...track('order', motion.order, value => value),
      ...Object.entries(motion.shapes ?? {}).flatMap(([name, keys]) => track(`shape:${name.toLowerCase()}`, keys, value => value))];
  });
}
function artboard(character: Character, scene: SvgScene, originalSource: string, id: string): ProjectArtboard {
  const source = { filename: `${character.art}.svg`, originalSource }, shaped = withShapes(scene, character.shapes ?? {});
  let project: ProjectFile;
  if (character.rig) {
    const built = buildRig(shaped, source, { ...character.rig, name: character.name });
    if (built.warnings.length) throw new Error(`${character.name}: ${built.warnings.join('\n')}`);
    project = built.project;
  } else {
    const workspace = new ArtworkWorkspace();
    workspace.add(new ArtworkDocument(shaped), character.name, source);
    project = workspace.capture();
  }
  const recipe = character.clips.map(clip => ({ ...clip, ...(clip.layers ? { layers: Object.fromEntries(Object.entries(clip.layers).map(([layer, { fill: _f, stroke: _s, order: _o, shapes: _k, ...motion }]) => [layer, motion])) } : {}) }));
  const { project: animated, clipIds, warnings } = applyAnimation(project, { clips: recipe }), found = [...warnings, ...framingWarnings(animated, clipIds)];
  if (found.length) throw new Error(`${character.name}: ${found.join('\n')}`);
  const board = animated.artboards[0]!, { document } = board, map = new SceneMap(document.scene, document.rig, document.bindings);
  const clips = document.clips.map((clip, i) => ({ ...clip, tracks: [...clip.tracks, ...lookTracks(character.clips[i]!, map)] })), clipId = (name: string | null): string | null => {
    if (name === null) return null;
    const clip = clips.find(item => item.name === name);
    if (!clip) throw new Error(`${character.name} has no clip ${name}`);
    return clip.id;
  };
  const graph = <T extends Pick<StateMachine, 'states'>>(value: T): T => ({ ...value, states: value.states.map(state => ({ ...state, clip: clipId(state.clip) })) });
  const { layers, pointers, ...main } = character.machine;
  const stateMachine: StateMachine = { ...graph(main), ...(layers ? { layers: layers.map(graph) } : {}),
    ...(pointers ? { pointers: pointers.map(pointer => ({ ...pointer, node: pointer.node === null ? null : map.layer(pointer.node).id })) } : {}) };
  let { root } = document.scene, { nextNode, usedNodeIds } = document.ids;
  for (const { name, at, shows: { artboard: shown, ...instance } } of character.placed ?? []) {
    const target = CAST.findIndex(item => item.name === shown), component: ComponentInstance = { ...instance, artboardId: `artboard-${target + 1}` };
    const group = { kind: 'group', name, opacity: 1, visible: true, locked: false, paint: root.paint, clipPath: null, children: [], component } as const;
    if (typeof at === 'string') {
      const { id, sourceId, transform } = map.layer(at);
      root = mapNodes(root, node => node.id === id ? { ...group, id, sourceId, transform } : node) as GroupNode;
    } else {
      while (map.nodes.has(`node-${nextNode}`)) nextNode++;
      const id = `node-${nextNode++}`;
      usedNodeIds = [...usedNodeIds, id];
      root = { ...root, children: [...root.children, { ...group, id, sourceId: null, transform: [at.scale, 0, 0, at.scale, ...at.point] }] };
    }
  }
  const groups = root.children.filter(node => node.kind === 'group' && !node.component).map(node => node.id);
  return { ...board, id, name: character.name, document: { ...document, scene: { ...document.scene, root }, clips, stateMachine, ids: { ...document.ids, nextNode, usedNodeIds } },
    editor: { ...defaultEditor(), mode: 'animate', expanded: [root.id, ...groups], timeline: { clipId: clips[0]!.id, seconds: 0, fps: 30, speed: 1, loop: true } } };
}

/** File name → content of everything generated in KITCHEN_DIRECTORY. The importer needs a browser DOM, so the drawings pass through Chromium. */
export async function buildKitchen(): Promise<Readonly<Record<string, string>>> {
  const sources = await Promise.all(CAST.map(({ art }) => readFile(`${KITCHEN_DIRECTORY}/art/${art}.svg`, 'utf8')));
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../src/import/svg.ts', import.meta.url))], bundle: true, write: false, format: 'iife', globalName: 'RigleafKitchen', platform: 'browser', target: 'es2023', logLevel: 'warning' });
  const browser = await chromium.launch();
  let results: readonly SvgImportResult[];
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    results = await page.evaluate(sources => sources.map(source => window.RigleafKitchen.importSvg(source)), sources);
  } finally { await browser.close(); }
  const problems: string[] = [];
  const artboards = results.flatMap((result, i) => {
    try {
      if (result.status !== 'ready') throw new Error(`${CAST[i]!.art}.svg: ${result.report.map(issue => issue.message).join('; ')}`);
      return [artboard(CAST[i]!, result.scene, result.originalSource, `artboard-${i + 1}`)];
    } catch (error) { problems.push(message(error)); return []; }
  });
  if (problems.length) throw new Error(problems.join('\n'));
  const text = encodeProject({ format: PROJECT_FORMAT, version: PROJECT_VERSION, name: 'Kitchen friends', activeArtboardId: 'artboard-1', nextArtboard: artboards.length + 1, artboards });
  const asset = compileRuntimeAsset(decodeProject(text));
  return { 'kitchen.rigleaf-project.json': text, 'kitchen.rigleaf.json': encodeRuntimeAsset(asset),
    ...Object.fromEntries(CAST.flatMap((item, i) => item === toast ? [] : [[`${item.art}-poster.svg`, bakePosterSvg(asset, { artboard: `artboard-${i + 1}`, clip: null })]])) };
}
if (import.meta.main) {
  const files = await buildKitchen();
  for (const [name, text] of Object.entries(files)) await writeFile(`${KITCHEN_DIRECTORY}/${name}`, text);
  console.log(`Kitchen example written to ${KITCHEN_DIRECTORY}/: ${Object.entries(files).map(([name, text]) => `${name} (${Math.round(text.length / 1024)} KB)`).join(', ')}`);
}
