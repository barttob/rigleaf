import { AnimationPlayer, type Fit } from './player.ts';

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const canvas = element<HTMLCanvasElement>('canvas'), status = element<HTMLElement>('status');
const play = element<HTMLButtonElement>('play'), seek = element<HTMLInputElement>('seek'), time = element<HTMLOutputElement>('time');
const speed = element<HTMLSelectElement>('speed'), loop = element<HTMLInputElement>('loop'), fit = element<HTMLSelectElement>('fit');
const file = element<HTMLInputElement>('file');
let player: AnimationPlayer | null = null;
let generation = 0;

function report(message: string, error = false): void {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}
function sync(): void {
  if (player) {
    play.textContent = player.playing ? 'Pause' : 'Play';
    seek.max = String(player.duration || 1);
    if (document.activeElement !== seek) seek.value = String(player.time);
    time.textContent = `${player.time.toFixed(2)} s`;
  }
  requestAnimationFrame(sync);
}
async function open(source: { src: string } | { source: string }, label: string): Promise<void> {
  const current = ++generation;
  report(`Loading ${label}…`);
  try {
    const next = await AnimationPlayer.load({ canvas, ...source, loop: loop.checked, speed: Number(speed.value), fit: fit.value as Fit });
    next.on('error', event => report(event.error.message, true));
    if (current !== generation) { next.destroy(); return; }
    player?.destroy();
    player = next;
    report(`${next.asset.name} — ${next.clips.map(c => c.name).join(', ') || 'rest pose'}`);
  } catch (error) {
    // The previous animation keeps playing; nothing partial is drawn.
    if (current === generation) report(error instanceof Error ? error.message : String(error), true);
  }
}

play.addEventListener('click', () => { if (player) player.playing ? player.pause() : player.play(); });
seek.addEventListener('input', () => player?.seek(Number(seek.value)));
speed.addEventListener('change', () => player?.setSpeed(Number(speed.value)));
loop.addEventListener('change', () => player?.setLoop(loop.checked));
fit.addEventListener('change', () => player?.setFit(fit.value as Fit));
file.addEventListener('change', async () => {
  const chosen = file.files?.[0];
  if (chosen) await open({ source: await chosen.text() }, chosen.name);
});
const src = new URLSearchParams(location.search).get('src') ?? '../.proof/arm.rigleaf.json';
Object.assign(globalThis, { rigleafPlayer: () => player });
void open({ src }, src);
requestAnimationFrame(sync);
