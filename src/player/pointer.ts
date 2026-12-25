import type { PointerAction } from '../animation/state-machine.ts';

/** What lies under the pointer, as `pointerTarget` keys. */
export type PointerTargets = ReadonlySet<string>;
/** Key of a layer, or with null of the artboard itself. `inside` holds the key prefix of a placed artboard, such as
 * `button/`; layer IDs never contain slashes. */
export function pointerTarget(inside: string, node: string | null): string { return inside + (node ?? ''); }
export interface PointerRule { readonly target: string; readonly on: PointerAction['on']; readonly run: () => void }
const NOWHERE: PointerTargets = new Set();

/** Turns pointer events on the canvas into pointer actions. What lies under the pointer is looked up when it moves,
 * presses or releases, not when artwork moves below it: a button that shrinks away from the pointer would otherwise
 * flicker. */
export class PointerActions {
  private readonly canvas: HTMLCanvasElement;
  private readonly rules: readonly PointerRule[];
  private readonly cursor: string;
  private readonly clickable: PointerTargets;
  private readonly listening = new AbortController();
  private over = NOWHERE;
  private pressed: PointerTargets | null = null;

  constructor(canvas: HTMLCanvasElement, rules: readonly PointerRule[], targetsAt: (event: PointerEvent) => PointerTargets) {
    this.canvas = canvas; this.rules = rules;
    this.cursor = canvas.style.cursor;
    this.clickable = new Set(rules.filter(({ on }) => on === 'press' || on === 'click').map(({ target }) => target));
    const holds = rules.some(({ on }) => on === 'release' || on === 'click');
    const listen = (type: 'pointermove' | 'pointerdown' | 'pointerup' | 'pointercancel' | 'pointerleave', run: (event: PointerEvent) => void): void => {
      canvas.addEventListener(type, event => { if (event.isPrimary) run(event); }, { signal: this.listening.signal });
    };
    listen('pointermove', event => this.hover(targetsAt(event)));
    listen('pointerdown', event => {
      if (event.button !== 0) return;
      // Still hear the release when it happens outside the canvas.
      if (holds) canvas.setPointerCapture(event.pointerId);
      this.hover(targetsAt(event));
      this.pressed = this.over;
      this.run('press', this.pressed);
    });
    listen('pointerup', event => {
      this.hover(targetsAt(event));
      const pressed = this.release();
      this.run('click', new Set([...pressed].filter(target => this.over.has(target))));
    });
    // The browser took the touch over, for example to scroll the page.
    listen('pointercancel', () => { this.release(); this.hover(NOWHERE); });
    listen('pointerleave', () => this.hover(NOWHERE));
  }

  /** Forget the pointer, as when the state machines start over; its next movement counts as entering. */
  reset(): void { this.over = NOWHERE; this.pressed = null; this.canvas.style.cursor = this.cursor; }
  destroy(): void { this.listening.abort(); this.reset(); }

  private release(): PointerTargets {
    const pressed = this.pressed ?? NOWHERE;
    this.pressed = null;
    this.run('release', pressed);
    return pressed;
  }
  private hover(targets: PointerTargets): void {
    const before = this.over;
    this.over = targets;
    this.canvas.style.cursor = [...targets].some(target => this.clickable.has(target)) ? 'pointer' : this.cursor;
    this.run('leave', new Set([...before].filter(target => !targets.has(target))));
    this.run('enter', new Set([...targets].filter(target => !before.has(target))));
  }
  private run(on: PointerRule['on'], targets: PointerTargets): void {
    for (const rule of this.rules) if (rule.on === on && targets.has(rule.target)) rule.run();
  }
}
