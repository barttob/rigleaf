import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import type { AnimationClip } from '../src/animation/clips.ts';
import type { StateMachine } from '../src/animation/state-machine.ts';
import type * as PlayerModule from '../src/player/index.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';

/** Held marker values: Side moves it right, Low moves it down, so a pixel shows which of them play together. */
const held = (id: string, name: string, duration: number, property: 'x' | 'y', value: number): AnimationClip => ({ id, name, duration,
  tracks: [{ target: 'artwork', id: 'node-3', property, keys: [{ time: 0, value }] }] });
const clips = [held('side', 'Side', 0.4, 'x', 200), held('low', 'Low', 0.3, 'y', 150)];
const machine: StateMachine = { initial: 'Side', states: [{ name: 'Side', clip: 'side', loop: true }], transitions: [],
  inputs: [{ name: 'duck', kind: 'trigger' }, { name: 'down', kind: 'toggle', value: false }],
  layers: [{ name: 'Height', initial: 'Off', states: [{ name: 'Off', clip: null, loop: true }, { name: 'Ducking', clip: 'low', loop: false }, { name: 'Down', clip: 'low', loop: true }],
    transitions: [{ from: 'Off', to: 'Ducking', when: { kind: 'trigger', input: 'duck' }, duration: 0 }, { from: 'Ducking', to: 'Off', when: { kind: 'end' }, duration: 0.1 },
      { from: 'Off', to: 'Down', when: { kind: 'toggle', input: 'down', value: true }, duration: 0 }, { from: 'Down', to: 'Off', when: { kind: 'toggle', input: 'down', value: false }, duration: 0 }] }] };
function project(stateMachine?: StateMachine): ProjectFile {
  const file = armProject(), board = file.artboards[0]!, { timeline } = board.editor;
  return { ...file, artboards: [{ ...board, document: { ...board.document, clips, ...(stateMachine ? { stateMachine } : {}) }, editor: { ...board.editor, timeline: { ...timeline, clipId: 'side' } } }] };
}
const asset = (stateMachine?: StateMachine): string => encodeRuntimeAsset(compileRuntimeAsset(project(stateMachine)));

test('layers play over the main clip in every engine', { timeout: 90000 }, async () => {
  const server = await startPlayerServer(), plain = asset(), layered = asset(machine);
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } });
        await page.goto(server.url);
        const result = await page.evaluate(async ({ plain, layered }) => {
          const path = '/packages/player/dist/index.js';
          // The served bundle only exists in the browser, so it cannot be a static import here.
          const { AnimationPlayer } = await import(path) as typeof PlayerModule;
          const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:320px;height:240px'; document.body.prepend(canvas);
          const spots = { rest: [30, 30], side: [230, 30], low: [30, 180], both: [230, 180] } as const;
          const at = () => Object.entries(spots).filter(([, [x, y]]) => canvas.getContext('2d')!.getImageData(x, y, 1, 1).data[3]! > 60).map(([name]) => name).join();
          const until = async (done: () => boolean) => { const end = performance.now() + 4000; while (!done()) { if (performance.now() > end) throw new Error('Timed out'); await new Promise(requestAnimationFrame); } };
          const load = (source: string, options: { loop?: boolean; autoplay?: boolean } = {}) => AnimationPlayer.load({ canvas, source, pixelRatio: 1, reducedMotion: 'ignore', ...options });
          const out: Record<string, unknown> = {};

          let player = await load(plain);
          out.main = [at(), player.layers];
          player.playLayer('Low', { fade: 0 });
          out.over = [at(), player.layers, player.clip];
          await until(() => !player.layers.length);
          out.once = [at(), player.playing];
          player.playLayer('Low', { loop: true, fade: 0 });
          let rounds = 0; player.on('loop', () => rounds++);
          await until(() => rounds > 2);
          out.looping = [at(), player.layers];
          player.setClip('Low');
          out.kept = player.layers;
          player.setClip('Side');
          player.stopLayer('Low', { fade: 0.2 });
          // Halfway out the marker is at neither place.
          await until(() => at() === '');
          out.leaving = [at(), player.layers];
          await until(() => !player.layers.length);
          out.stopped = at();
          player.playLayer('Low', { loop: true, fade: 0 }); player.pause(); player.stopLayer();
          out.pausedStop = [at(), player.layers, player.playing];
          try { player.playLayer('Low', { fade: -1 }); } catch (error) { out.error = String(error); }
          player.destroy();

          // The main clip ends first; the layer keeps the player going until it has gone too.
          player = await load(plain, { loop: false });
          let ends = 0; player.on('animationEnd', () => ends++);
          player.playLayer('Low', { loop: true, fade: 0 });
          await until(() => ends === 1);
          out.outlives = [player.playing, at()];
          player.stopLayer('Low', { fade: 0 });
          await until(() => !player.playing);
          out.finished = [ends, at(), player.layers];
          player.destroy();

          player = await load(layered);
          const steps: string[] = []; player.on('stateChange', event => steps.push(`${event.layer}:${event.from}>${event.state}`));
          out.machine = [at(), player.state, player.stateOf('Height')];
          out.fired = player.fire('duck');
          out.ducking = at();
          await until(() => player.stateOf('Height') === 'Off' && at() === 'side');
          player.setInput('down', true);
          out.down = [at(), player.stateOf('Height')];
          player.play('Low');
          out.left = [at(), player.stateOf('Height')];
          player.destroy();
          out.steps = steps;

          player = await load(layered, { autoplay: false });
          player.setInput('down', true);
          out.paused = [at(), player.playing];
          player.destroy();
          return out;
        }, { plain, layered });
        assert.deepEqual(result, {
          main: ['side', []], over: ['both', ['low'], 'side'], once: ['side', true], looping: ['both', ['low']], kept: ['low'],
          leaving: ['', ['low']], stopped: 'side', pausedStop: ['side', [], false], error: 'Error: Layer fade must be a finite number of seconds, 0 or more',
          outlives: [true, 'both'], finished: [1, 'side', []],
          machine: ['side', 'Side', 'Off'], fired: true, ducking: 'both', down: ['both', 'Down'], left: ['low', null],
          steps: ['Height:Off>Ducking', 'Height:Ducking>Off', 'Height:Off>Down'], paused: ['both', false],
        }, engine.name());
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

test('a layer is added, driven and saved in the state machine window', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const single: StateMachine = { initial: 'Side', inputs: [], states: machine.states, transitions: [] };
    await page.locator('#project-file').setInputFiles({ name: 'arm.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(project(single))) });
    await page.waitForFunction(() => document.querySelector('#stage [data-node-id="node-3"]'));
    const field = (name: string) => page.locator(`#states-editor [data-field="${name}"]`);
    const current = (text: string) => page.waitForFunction(text => (document.getElementById('states-current') as HTMLOutputElement).value === text, text);
    await page.locator('#timeline-states').click();
    await current('Side');
    // The new layer picks the clip no state uses yet and plays it at once.
    await field('add-layer').click();
    await current('Side · Layer 1: Low');
    await field('layer-name').fill('Height'); await field('layer-name').press('Tab');
    await current('Side · Height: Low');
    assert.equal(await field('layer-0').getAttribute('aria-pressed'), 'true');
    await field('state-0-start').check();
    await field('add-trigger').click();
    await field('add-transition').click();
    await field('transition-0-when').selectOption({ label: 'Trigger 1 fires' });
    await current('Side · Height: Off');
    await page.locator('#states-inputs [data-input="Trigger 1"]').click();
    await current('Side · Height: Low');
    assert.equal(await page.locator('#states-editor [data-current]').getAttribute('data-state'), 'Low');
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-clip-layers.png', import.meta.url)) });
    // An input is shared: renaming it on the main tab reaches the layer's transition.
    await field('layer-main').click();
    assert.equal(await field('transition-0-when').count(), 0);
    await field('input-0-name').fill('duck'); await field('input-0-name').press('Tab');
    await field('layer-0').click();
    assert.equal(await field('transition-0-when').evaluate((item: HTMLSelectElement) => item.selectedOptions[0]!.text), 'duck fires');
    await page.locator('#states-close').click();
    const download = page.waitForEvent('download');
    await page.locator('#save-project').click();
    const chunks: Buffer[] = []; for await (const chunk of await (await download).createReadStream()) chunks.push(chunk as Buffer);
    const [layer] = decodeProject(Buffer.concat(chunks).toString('utf8')).artboards[0]!.document.stateMachine!.layers!;
    assert.deepEqual([layer!.name, layer!.initial, layer!.states.map(state => state.clip), layer!.transitions[0]!.when], ['Height', 'Off', [null, 'low'], { kind: 'trigger', input: 'duck' }]);
    await page.locator('#timeline-states').click();
    await field('layer-0').click(); await field('layer-delete').click();
    await current('Side');
    assert.equal(await field('layer-0').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
