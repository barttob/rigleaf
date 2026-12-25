import type { AnimationClip, ClipEvent } from '../animation/clips.ts';

export interface Running { readonly clip: AnimationClip | null; seconds: number; readonly loop: boolean }
export interface Fade<Pose> {
  /** The outgoing clip, which keeps running, or the pose shown when an earlier fade was interrupted. */
  readonly from: Running | { readonly pose: Pose };
  elapsed: number;
  readonly duration: number;
}
export interface Advance {
  /** Clip events passed on the way, in time order. */
  readonly markers: readonly ClipEvent[];
  readonly fadeEnded: boolean;
  /** A looping clip started another round. */
  readonly wrapped: boolean;
  /** A play-once clip reached its last frame in this step. */
  readonly finished: boolean;
  /** A play-once clip came to rest on its last frame in this step, after any fade. */
  readonly held: boolean;
}

function wrap(seconds: number, clip: AnimationClip | null, loop: boolean): number {
  const duration = clip?.duration ?? 0;
  if (duration === 0) return 0;
  if (!loop) return Math.max(0, Math.min(duration, seconds));
  const wrapped = seconds % duration;
  return wrapped < 0 ? wrapped + duration : wrapped;
}

/** Time within one clip and the crossfade into it; knows nothing about drawing or other layers. */
export class Playhead<Pose> implements Running {
  clip: AnimationClip | null = null;
  seconds = 0;
  loop = true;
  fade: Fade<Pose> | null = null;
  /** Nothing moves until something else is played: a rest pose, or the last frame of a play-once clip. */
  resting = false;
  private fresh = true;
  private ended = false;

  get duration(): number { return this.clip?.duration ?? 0; }
  /** A play-once clip is on its last frame. */
  get atEnd(): boolean { return this.duration > 0 && !this.loop && this.seconds >= this.duration; }

  start(clip: AnimationClip | null, loop: boolean): void {
    this.clip = clip;
    this.loop = loop;
    this.seconds = 0;
    this.fade = null;
    this.fresh = true;
    this.resting = this.ended = false;
  }
  /** `pose` captures what is shown now; only an interrupted fade needs it. */
  crossFade(clip: AnimationClip | null, loop: boolean, duration: number, pose: () => Pose): void {
    const from = this.fade ? { pose: pose() } : { clip: this.clip, seconds: this.seconds, loop: this.loop };
    this.start(clip, loop);
    if (duration > 0) this.fade = { from, elapsed: 0, duration };
  }
  /** Skip the motion: a play-once clip counts as finished. */
  settle(): void {
    if (this.loop) return;
    this.seconds = this.duration;
    this.ended = true;
  }
  seek(seconds: number): void {
    this.fade = null;
    this.seconds = wrap(seconds, this.clip, this.loop);
    this.fresh = this.resting = this.ended = false;
  }
  setLoop(loop: boolean): void {
    this.loop = loop;
    this.seconds = wrap(this.seconds, this.clip, loop);
    this.resting = this.ended = false;
  }

  advance(step: number): Advance {
    if (this.resting) return { markers: [], fadeEnded: false, wrapped: false, finished: false, held: false };
    const { clip, fade, duration, seconds: previous } = this, next = previous + step;
    let fadeEnded = false;
    if (fade) {
      if ('clip' in fade.from) fade.from.seconds = wrap(fade.from.seconds + step, fade.from.clip, fade.from.loop);
      fade.elapsed += step;
      if (fade.elapsed >= fade.duration) { this.fade = null; fadeEnded = true; }
    }
    this.seconds = wrap(next, clip, this.loop);
    const wrapped = duration > 0 && this.loop && next >= duration, ended = this.atEnd, finished = ended && !this.ended;
    const markers = clip?.events ? this.crossed(clip, clip.events, previous, next, wrapped) : [];
    this.fresh = false;
    this.ended = ended;
    this.resting = !this.fade && (ended || duration === 0);
    return { markers, fadeEnded, wrapped, finished, held: this.resting && ended };
  }

  private crossed(clip: AnimationClip, events: readonly ClipEvent[], previous: number, next: number, wrapped: boolean): readonly ClipEvent[] {
    const crossed = events.filter(event => (event.time > previous || (this.fresh && event.time === 0)) && event.time <= Math.min(next, clip.duration));
    if (wrapped) {
      // Emit each authored marker at most once if one frame crosses several cycles.
      const end = next / clip.duration >= 2 ? clip.duration : this.seconds;
      const seen = new Set(crossed);
      for (const event of events) if (event.time <= end && !seen.has(event)) crossed.push(event);
    }
    return crossed;
  }
}
