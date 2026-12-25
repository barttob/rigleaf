import { AnimationPlayer } from './player.ts';

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
function make<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag); item.textContent = text; item.className = className; return item;
}
const errors: string[] = [];
const fail = (error: unknown): void => { errors.push(error instanceof Error ? error.message : String(error)); element('errors').textContent = errors.join('\n'); };
window.addEventListener('error', event => fail(event.message));
window.addEventListener('unhandledrejection', event => fail(event.reason));

type Answer = 'works' | 'problem' | 'skipped';
interface Check { readonly id: string; readonly title: string; readonly steps: string }
const checks = JSON.parse(element('checks').textContent!) as readonly Check[];
const STORED = 'rigleaf-device-test';
/** Rotating or switching apps can reload the page on a phone, which must not lose the answers. */
const answers = new Map<string, { answer: Answer | null; note: string }>(checks.map(({ id }) => [id, { answer: null, note: '' }]));
try {
  for (const [id, value] of Object.entries(JSON.parse(localStorage.getItem(STORED) ?? '{}'))) if (answers.has(id)) answers.set(id, value as { answer: Answer | null; note: string });
} catch { /* Private browsing can refuse storage; the answers then last as long as the page. */ }
const save = (): void => { try { localStorage.setItem(STORED, JSON.stringify(Object.fromEntries(answers))); } catch { /* As above. */ } };

function renderChecks(): void {
  element('list').replaceChildren(...checks.map(({ id, title, steps }, index) => {
    const value = answers.get(id)!, item = make('li', '', 'check'), options = make('div', '', 'options'), note = make('input');
    options.setAttribute('role', 'radiogroup'); options.setAttribute('aria-label', title);
    for (const [answer, text] of [['works', 'Works'], ['problem', 'Problem'], ['skipped', 'Skip']] as const) {
      const label = make('label'), radio = make('input');
      radio.type = 'radio'; radio.name = id; radio.value = answer; radio.checked = value.answer === answer;
      radio.addEventListener('change', () => { value.answer = answer; note.hidden = answer !== 'problem'; save(); count(); });
      label.append(radio, text); options.append(label);
    }
    note.type = 'text'; note.placeholder = 'What happened?'; note.maxLength = 500; note.value = value.note; note.hidden = value.answer !== 'problem';
    note.setAttribute('aria-label', `What happened: ${title}`);
    note.addEventListener('input', () => { value.note = note.value; save(); });
    item.append(make('h3', `${index + 1}. ${title}`), make('p', steps), options, note);
    return item;
  }));
  count();
}
function count(): void {
  element('progress').textContent = `${[...answers.values()].filter(({ answer }) => answer).length} of ${checks.length} answered`;
}

const measured: Record<string, number | string | boolean> = {};
const show = (id: string, text: string): void => { element(id).textContent = text; };
const round = (value: number): number => Math.round(value * 100) / 100;

async function buttons(): Promise<void> {
  const counts = { press: 0, release: 0 }, clicks = [0, 0, 0];
  const player = await AnimationPlayer.load({ canvas: element<HTMLCanvasElement>('buttons'), source: element('buttons-asset').textContent! });
  player.on('error', event => fail(event.error));
  player.on('input', ({ input }) => {
    if (input === 'press' || input === 'release') counts[input]++;
    else clicks[Number(input.slice(-1)) - 1]!++;
    show('clicks', clicks.map((n, i) => `Button ${i + 1}: ${n}`).join(' · '));
    show('presses', `Presses ${counts.press}, releases ${counts.release}`);
    Object.assign(measured, { presses: counts.press, releases: counts.release, clicks: clicks.join('/') });
  });
}
async function arm(): Promise<void> {
  const started = performance.now();
  const player = await AnimationPlayer.load({ canvas: element<HTMLCanvasElement>('arm'), source: element('arm-asset').textContent!, clip: 'Bend' });
  player.on('error', event => fail(event.error));
  measured.loadMs = round(performance.now() - started);
  measured.reducedMotion = player.prefersReducedMotion;
  show('motion', player.prefersReducedMotion ? 'Reduced motion is on: the arm waits for Play.' : 'Reduced motion is off: the arm plays by itself.');
  element('play').addEventListener('click', () => { if (player.playing) player.pause(); else player.play(); });
  element('measure').addEventListener('click', () => { void measure(player); });
}
/** Three seconds of real playback, then the time one frame takes to evaluate and draw. */
async function measure(player: AnimationPlayer): Promise<void> {
  const button = element<HTMLButtonElement>('measure'), gaps: number[] = [];
  button.disabled = true; show('speed', 'Measuring… keep the arm in view.');
  element('arm').scrollIntoView({ block: 'center' });
  player.play();
  let last = await new Promise(requestAnimationFrame);
  for (const end = last + 3000; last < end;) { const now = await new Promise(requestAnimationFrame); gaps.push(now - last); last = now; }
  player.pause();
  const started = performance.now(), draws = 60;
  for (let i = 0; i < draws; i++) player.seek(i / draws * player.duration);
  const drawMs = (performance.now() - started) / draws;
  player.play();
  gaps.sort((a, b) => a - b);
  Object.assign(measured, { framesPerSecond: round(1000 * gaps.length / gaps.reduce((sum, gap) => sum + gap, 0)), slowFrameMs: round(gaps[Math.floor(gaps.length * 0.95)]!), drawMs: round(drawMs) });
  show('speed', `${measured.framesPerSecond} frames per second · 95% of frames within ${measured.slowFrameMs} ms · drawing takes ${measured.drawMs} ms`);
  button.disabled = false;
}

/** Read when sending, since the size and orientation change along the way. */
function results(): string {
  const canvas = element<HTMLCanvasElement>('arm'), rect = canvas.getBoundingClientRect();
  return JSON.stringify({ sent: new Date().toISOString(), device: element<HTMLInputElement>('device').value.trim(), userAgent: navigator.userAgent,
    screen: { width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio, touchPoints: navigator.maxTouchPoints, zoom: round(visualViewport?.scale ?? 1) },
    canvas: { pixels: `${canvas.width}×${canvas.height}`, css: `${round(rect.width)}×${round(rect.height)}` }, measured, errors, answers: Object.fromEntries(answers) }, null, 2);
}
element('send').addEventListener('click', async () => {
  const text = results(), status = element('status'), output = element<HTMLTextAreaElement>('output');
  try {
    const response = await fetch('results', { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    status.textContent = 'Sent. The results are saved on the computer.'; output.hidden = true;
  } catch {
    // Opened as a file or from another host: nothing receives the results there.
    status.textContent = 'Could not send. Copy this text instead:';
    output.value = text; output.hidden = false; output.focus(); output.select();
  }
});
element('reset').addEventListener('click', () => { for (const value of answers.values()) { value.answer = null; value.note = ''; } save(); renderChecks(); });

renderChecks();
for (const start of [buttons, arm]) start().catch(fail);
document.documentElement.dataset.ready = '';
