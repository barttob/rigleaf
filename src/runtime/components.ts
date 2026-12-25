import type { AnimationClip } from '../animation/clips.ts';
import type { AnimationPreview } from '../animation/preview.ts';
import { StateMachineRun, type MachineState, type StateMachine } from '../animation/state-machine.ts';
import { componentsIn, type ComponentTree } from '../scene/components.ts';
import type { ComponentInstance } from '../scene/types.ts';
import type { RuntimeArtboard } from './asset.ts';

export type BoardLibrary = ReadonlyMap<string, RuntimeArtboard>;
/** A placed artboard at one moment. The same object comes back while nothing in it moves. */
export interface ComponentFrame { readonly board: RuntimeArtboard; readonly frame: AnimationPreview }
/** Evaluates one clip, or the rest pose for null, of an artboard without what is placed in it. */
export type EvaluateBoard = (board: RuntimeArtboard, clip: AnimationClip | null, seconds: number, beforeKey: boolean) => AnimationPreview;

/** A placed artboard whose state machine, or one further inside, runs in the player. */
export interface PlacedRun {
  /** What its state machine shows, without artboards placed in it. Null when it plays a clip itself. */
  readonly frame: AnimationPreview | null;
  readonly moving: boolean;
  readonly placed: PlacedRuns;
}
export type PlacedRuns = ReadonlyMap<string, PlacedRun>;

/** Rounding of a derived clock must not decide on which side of a key or a loop's end a sample falls. */
const TIME_ROUNDING = 1e-9;
const keyTimes = new WeakMap<AnimationClip, ReadonlyMap<number, number>>();
function nearKey(clip: AnimationClip, seconds: number): number {
  let times = keyTimes.get(clip);
  if (!times) keyTimes.set(clip, times = new Map(clip.tracks.flatMap(track => track.keys.map(key => [Math.round(key.time / TIME_ROUNDING), key.time] as const))));
  const slot = Math.round(seconds / TIME_ROUNDING);
  return times.get(slot) ?? times.get(slot - 1) ?? times.get(slot + 1) ?? seconds;
}
const firstStates = new WeakMap<StateMachine, MachineState>();
/** What a placed artboard plays on the clock: its clip, or without the player the clip of its state machine's first state. */
export function placedClip(board: RuntimeArtboard, component: ComponentInstance): { readonly clip: AnimationClip | null; readonly loop: boolean } {
  let shows: { readonly clip: string | null; readonly loop: boolean } = component;
  if (component.states && board.stateMachine) {
    let first = firstStates.get(board.stateMachine);
    if (!first) firstStates.set(board.stateMachine, first = new StateMachineRun(board.stateMachine).state());
    shows = first;
  }
  return { clip: board.clips.find(candidate => candidate.id === shows.clip) ?? null, loop: shows.loop };
}

/** Clip seconds at `clock`. `before` gives the moment just before a loop starts over. */
function clipSeconds({ start, speed }: ComponentInstance, clip: AnimationClip, loop: boolean, clock: number, before: boolean): number {
  const at = start + clock * speed;
  if (!loop) return nearKey(clip, Math.max(0, Math.min(clip.duration, at)));
  const wrapped = ((at % clip.duration) + clip.duration) % clip.duration;
  if (before && wrapped < TIME_ROUNDING && at > TIME_ROUNDING) return clip.duration;
  return !before && clip.duration - wrapped < TIME_ROUNDING ? 0 : nearKey(clip, wrapped);
}

const shown = new WeakMap<ComponentInstance, { readonly base: AnimationPreview; readonly seconds: number; readonly before: boolean; readonly result: ComponentFrame }>();
const composed = new WeakMap<AnimationPreview, ReadonlyMap<string, ComponentFrame>>();
/** The artboards placed in `root` at `clock`, by node ID. Every placed artboard runs on this clock, changed by its own
 * start and speed, and passes the result on to artboards inside it. `runs` replace that for state machines. */
export function componentFrames(root: ComponentTree, boards: BoardLibrary, clock: number, evaluate: EvaluateBoard, before = false, runs?: PlacedRuns): ReadonlyMap<string, ComponentFrame> {
  return new Map(componentsIn(root).map(({ node, component }) => {
    const board = boards.get(component.artboardId);
    if (!board) throw new Error(`Unknown artboard ${component.artboardId} in “${node.name}”`);
    const run = runs?.get(node.id), inner = component.start + clock * component.speed;
    if (run?.frame) return [node.id, { board, frame: withComponents(board.scene.root, run.frame, boards, inner, evaluate, before, run.placed) }] as const;
    const { clip, loop } = placedClip(board, component), seconds = clip ? clipSeconds(component, clip, loop, clock, before) : 0, last = shown.get(component);
    const still = last?.result.board === board && last.seconds === seconds && last.before === before;
    const base = still ? last.base : evaluate(board, clip, seconds, before);
    const frame = withComponents(board.scene.root, base, boards, inner, evaluate, before, run?.placed);
    if (still && last.result.frame === frame) return [node.id, last.result] as const;
    const result = { board, frame };
    shown.set(component, { base, seconds, before, result });
    return [node.id, result] as const;
  }));
}
const complete = new WeakMap<ReadonlyMap<string, ComponentFrame>, AnimationPreview>();
export function withComponents(root: ComponentTree, frame: AnimationPreview, boards: BoardLibrary, clock: number, evaluate: EvaluateBoard, before = false, runs?: PlacedRuns): AnimationPreview {
  if (!componentsIn(root).length) return frame;
  const components = componentFrames(root, boards, clock, evaluate, before, runs), last = composed.get(frame);
  if (last && [...components].every(([id, component]) => last.get(id) === component)) return complete.get(last)!;
  const result: AnimationPreview = { ...frame, components };
  composed.set(frame, components);
  complete.set(components, result);
  return result;
}

/** Whether anything placed in `root` still moves after `clock`. */
export function componentsMove(root: ComponentTree, boards: BoardLibrary, clock: number, runs?: PlacedRuns): boolean {
  return componentsIn(root).some(({ node, component }) => {
    const board = boards.get(component.artboardId)!, { clip, loop } = placedClip(board, component), at = component.start + clock * component.speed;
    const run = runs?.get(node.id), moves = run?.frame ? run.moving : !!clip?.tracks.length && (loop || at < clip.duration);
    return moves || componentsMove(board.scene.root, boards, at, run?.placed);
  });
}

export interface ComponentTimes { readonly times: readonly number[]; readonly jumps: readonly number[] }
/** Moments within (start, end] where placed artboards pass a key, and those where they jump: at stepped keys and
 * where a loop starts over. */
export function componentTimes(root: ComponentTree, boards: BoardLibrary, start: number, end: number, limit: number): ComponentTimes {
  const times: number[] = [], jumps: number[] = [];
  const visit = (root: ComponentTree, rate: number, offset: number): void => {
    for (const { node, component } of componentsIn(root)) {
      const board = boards.get(component.artboardId)!, { clip, loop } = placedClip(board, component);
      const innerRate = rate * component.speed, innerOffset = component.start + component.speed * offset;
      if (clip?.tracks.length) {
        const cuts = new Map<number, boolean>();
        for (const { keys } of clip.tracks) keys.forEach((key, index) => {
          const previous = keys[index - 1], jump = previous?.easing === 'stepped' && previous.value !== key.value;
          cuts.set(key.time, jump || (cuts.get(key.time) ?? false));
        });
        if (loop) { cuts.set(0, true); cuts.delete(clip.duration); }
        const from = innerOffset + start * innerRate, to = innerOffset + end * innerRate;
        const rounds = loop ? Math.floor(to / clip.duration + TIME_ROUNDING) : 0;
        for (let round = loop ? Math.floor(from / clip.duration) : 0; round <= rounds; round++) for (const [time, jump] of cuts) {
          const at = (round * clip.duration + time - innerOffset) / innerRate;
          if (at <= start + TIME_ROUNDING || at > end + TIME_ROUNDING) continue;
          if (times.length >= limit) throw new Error(`“${node.name}” repeats too often in this range. Shorten the range or lower its speed`);
          times.push(Math.min(at, end));
          if (jump) jumps.push(Math.min(at, end));
        }
      }
      visit(board.scene.root, innerRate, innerOffset);
    }
  };
  visit(root, 1, 0);
  return { times, jumps };
}
