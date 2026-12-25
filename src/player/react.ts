import { createElement, useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { AnimationPlayer, type Fit, type PlayerOptions } from './player.ts';

export interface RigleafPlayerProps extends Omit<PlayerOptions, 'canvas' | 'signal'> {
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Accessible name of the canvas. */
  readonly label?: string;
  /** Static image (e.g. the step-17 baked poster) shown until the first frame and when loading fails. */
  readonly poster?: string;
  /** Receives the live player for the full imperative API (crossFade, overrides, `on`). Not called after unmount. */
  readonly onLoad?: (player: AnimationPlayer) => void;
  readonly onError?: (error: Error) => void;
}

/** Thin wrapper: loads on mount or source change, destroys on unmount; `clip`, `loop`, `speed` and `fit` update live.
 * A running state machine decides about looping itself. */
export function RigleafPlayer(props: RigleafPlayerProps): ReactElement {
  const canvas = useRef<HTMLCanvasElement>(null);
  const player = useRef<AnimationPlayer | null>(null);
  const [ready, setReady] = useState(false);
  const callbacks = useRef(props);
  callbacks.current = props;
  const { src, source, asset, artboard } = props;

  useEffect(() => {
    const controller = new AbortController();
    setReady(false);
    const { className: _c, style: _s, label: _l, poster: _p, onLoad: _o, onError: _e, ...options } = callbacks.current;
    AnimationPlayer.load({ ...options, canvas: canvas.current!, signal: controller.signal }).then(next => {
      if (controller.signal.aborted) { next.destroy(); return; }
      player.current = next;
      setReady(true);
      next.on('error', event => callbacks.current.onError?.(event.error));
      callbacks.current.onLoad?.(next);
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      callbacks.current.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    return () => {
      controller.abort();
      player.current?.destroy();
      player.current = null;
    };
  }, [src, source, asset, artboard]);

  // Read the ref after source cleanup; ready replays changes made while loading.
  const { clip, loop, speed, fit } = props;
  useEffect(() => {
    if (clip === undefined) return;
    try { player.current?.setClip(clip); }
    catch (error) { callbacks.current.onError?.(error instanceof Error ? error : new Error(String(error))); }
  }, [ready, clip]);
  useEffect(() => {
    const current = player.current;
    if (current && current.state === null && loop !== undefined && current.loop !== loop) current.setLoop(loop);
  }, [ready, loop]);
  useEffect(() => { if (speed !== undefined) player.current?.setSpeed(speed); }, [ready, speed]);
  useEffect(() => {
    const current = player.current;
    if (current && fit !== undefined && current.fit !== fit) current.setFit(fit as Fit);
  }, [ready, fit]);

  const showPoster = props.poster !== undefined && !ready;
  return createElement('span', { className: props.className, style: { display: 'inline-block', position: 'relative', ...props.style } },
    createElement('canvas', { ref: canvas, role: 'img', 'aria-label': props.label ?? 'Animation',
      style: { display: 'block', width: '100%', height: '100%', visibility: showPoster ? 'hidden' : 'visible' } }),
    showPoster ? createElement('img', { src: props.poster, alt: props.label ?? '',
      style: { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: props.fit === 'cover' ? 'cover' : props.fit === 'fill' ? 'fill' : 'contain' } }) : null);
}
