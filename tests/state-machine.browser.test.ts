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
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';

/** Clips hold the marker (20 wide at x 20) at a different height each, so one pixel tells which clip shows. */
const held = (id: string, name: string, duration: number, y: number): AnimationClip => ({ id, name, duration, events: [{ time: 0, name: `${name} began` }],
  tracks: [{ target: 'artwork', id: 'node-3', property: 'y', keys: [{ time: 0, value: y }] }] });
const machine: StateMachine = { initial: 'Idle', inputs: [{ name: 'walking', kind: 'toggle', value: false }, { name: 'jump', kind: 'trigger' }],
  states: [{ name: 'Idle', clip: null, loop: true }, { name: 'Walk', clip: 'clip-1', loop: true }, { name: 'Jump', clip: 'clip-2', loop: false }, { name: 'Land', clip: 'clip-2', loop: false }],
  transitions: [{ from: 'Idle', to: 'Walk', when: { kind: 'toggle', input: 'walking', value: true }, duration: 0.1 },
    { from: 'Walk', to: 'Idle', when: { kind: 'toggle', input: 'walking', value: false }, duration: 0 },
    { from: 'Walk', to: 'Jump', when: { kind: 'trigger', input: 'jump' }, duration: 0.05 }, { from: 'Jump', to: 'Land', when: { kind: 'end' }, duration: 0 }] };
function asset(): string {
  const file = armProject(), board = file.artboards[0]!;
  return encodeRuntimeAsset(compileRuntimeAsset({ ...file, artboards: [{ ...board, document: { ...board.document, stateMachine: machine,
    clips: [held('clip-1', 'Walk clip', 0.3, 40), held('clip-2', 'Jump clip', 0.2, 100)] } }] }));
}

test('the player runs state machines in every engine', { timeout: 90000 }, async () => {
  const server = await startPlayerServer(), source = asset();
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } });
        await page.goto(server.url);
        const result = await page.evaluate(async source => {
          const path = '/packages/player/dist/index.js';
          // The served bundle only exists in the browser, so it cannot be a static import here.
          const { AnimationPlayer } = await import(path) as typeof PlayerModule;
          const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:320px;height:240px'; document.body.prepend(canvas);
          const at = () => [30, 70, 130].filter(y => canvas.getContext('2d')!.getImageData(30, y, 1, 1).data[3]! > 60).join();
          const until = async (done: () => boolean) => { const end = performance.now() + 4000; while (!done()) { if (performance.now() > end) throw new Error('Timed out'); await new Promise(requestAnimationFrame); } };
          const load = (options: { clip?: string; autoplay?: boolean } = {}) => AnimationPlayer.load({ canvas, source, pixelRatio: 1, reducedMotion: 'ignore', ...options });
          const log: string[] = [], out: Record<string, unknown> = {};

          let player = await load();
          player.on('stateChange', event => log.push(`${event.from}>${event.state}:${event.clip}`));
          player.on('clipEvent', event => log.push(event.name));
          player.on('animationEnd', event => log.push(`end:${event.clip}`));
          out.idle = [player.state, player.clip, player.playing, at(), player.fire('jump')];
          player.setInput('walking', true);
          out.fading = player.crossFading;
          out.inputs = player.inputs;
          await until(() => !player.crossFading);
          await new Promise<void>(resolve => { const off = player.on('loop', () => { off(); resolve(); }); });
          out.walk = [player.state, player.loop, at()];
          out.fired = player.fire('jump');
          await until(() => player.state === 'Land');
          await until(() => log.includes('end:clip-2'));
          out.land = [player.playing, player.time, at()];
          // Holding the last frame needs no frames, and an input after that still works.
          player.resetStateMachine();
          out.reset = [player.state, at(), player.inputs[0]];
          player.setInput('walking', true); await until(() => at() === '70');
          player.setInput('walking', false);
          out.cut = [player.state, at(), player.crossFading];
          player.play('Jump clip');
          out.manual = [player.state, player.clip, at()];
          try { player.fire('jump'); } catch (error) { out.error = String(error); }
          player.destroy();
          out.log = log;

          player = await load({ clip: 'Walk clip' });
          out.clipOption = [player.state, player.clip];
          player.destroy();
          // Paused, as under reduced motion: inputs show where the motion would come to rest.
          player = await load({ autoplay: false });
          player.setInput('walking', true); out.pausedWalk = [player.state, at(), player.playing];
          player.fire('jump'); out.pausedJump = [player.state, player.time, at()];
          player.destroy();
          return out;
        }, source);
        const { log, ...rest } = result as Record<string, unknown> & { log: string[] };
        assert.deepEqual(rest, {
          idle: ['Idle', null, true, '30', false], fading: true, inputs: [{ name: 'walking', kind: 'toggle', value: true }, { name: 'jump', kind: 'trigger' }],
          walk: ['Walk', true, '70'], fired: true, land: [true, 0.2, '130'], reset: ['Idle', '30', { name: 'walking', kind: 'toggle', value: false }],
          cut: ['Idle', '30', false], manual: [null, 'clip-2', '130'], error: 'Error: The state machine is not running; call resetStateMachine()',
          clipOption: [null, 'clip-1'], pausedWalk: ['Walk', '70', false], pausedJump: ['Land', 0.2, '130'],
        }, engine.name());
        const once = log.filter((entry, index) => entry !== log[index - 1]).slice(0, 8);
        assert.deepEqual(once.filter(entry => entry.includes('>')).slice(0, 3), ['Idle>Walk:clip-1', 'Walk>Jump:clip-2', 'Jump>Land:clip-2'], engine.name());
        assert.ok(log.indexOf('Walk clip began') > log.indexOf('Idle>Walk:clip-1') && log.indexOf('Jump clip began') > log.indexOf('Walk>Jump:clip-2'), engine.name());
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

test('a state machine is built, previewed, undone and saved in the editor', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#project-file').setInputFiles({ name: 'arm.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(armProject())) });
    await page.waitForFunction(() => document.querySelector('#stage [data-node-id="node-3"]'));
    const field = (name: string) => page.locator(`#states-editor [data-field="${name}"]`), send = (name: string) => page.locator(`#states-inputs [data-input="${name}"]`);
    const state = (name: string) => page.waitForFunction(name => (document.getElementById('states-current') as HTMLOutputElement).value === name, name);
    await page.locator('#timeline-states').click();
    await field('create').click();
    await state('Bend');
    await field('add-trigger').click();
    await field('input-0-name').fill('raise'); await field('input-0-name').press('Tab');
    await field('add-toggle').click();
    await field('input-1-name').fill('resting'); await field('input-1-name').press('Tab');
    await field('add-transition').click();
    await field('add-transition').click();
    await field('transition-1-from').selectOption({ label: 'Raise' });
    await field('transition-1-to').selectOption({ label: 'Bend' });
    await field('transition-1-when').selectOption({ label: 'resting is on' });
    // Renaming a state or an input keeps its transitions.
    await field('state-1-name').fill('Up'); await field('state-1-name').press('Tab');
    assert.equal(await field('transition-1-from').evaluate((item: HTMLSelectElement) => item.selectedOptions[0]!.text), 'Up');
    await state('Bend');
    await send('raise').click(); await state('Up');
    assert.equal(await page.locator('#states-editor [data-current]').getAttribute('data-state'), 'Up');
    await send('raise').click();
    assert.match((await page.locator('#states-note').textContent())!, /“Up” has no transition for “raise”/);
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-state-machine.png', import.meta.url)) });
    await send('resting').click(); await state('Bend');
    assert.equal(await send('resting').getAttribute('aria-pressed'), 'true');

    // A refused value is explained here and does not stick.
    await field('state-1-name').fill('Bend'); await field('state-1-name').press('Tab');
    assert.match((await page.locator('#states-error').textContent())!, /already named “Bend”/);
    assert.equal(await field('state-1-name').inputValue(), 'Up');
    await field('transition-0-fade').fill('-1'); await field('transition-0-fade').press('Tab');
    assert.match((await page.locator('#states-error').textContent())!, /Transition times/);

    await field('input-0-delete').click();
    assert.equal(await field('transition-1-from').count(), 0, 'its transition goes too');
    await field('add-state').focus(); await page.keyboard.press('Control+z');
    await field('transition-1-from').waitFor();
    await page.locator('#states-close').click();

    const download = page.waitForEvent('download');
    await page.locator('#save-project').click();
    const chunks: Buffer[] = []; for await (const chunk of await (await download).createReadStream()) chunks.push(chunk as Buffer);
    const saved = decodeProject(Buffer.concat(chunks).toString('utf8')).artboards[0]!.document.stateMachine!;
    assert.deepEqual([saved.initial, saved.states.map(item => item.name), saved.inputs.map(item => item.name), saved.transitions.length], ['Bend', ['Bend', 'Up'], ['raise', 'resting'], 2]);

    await page.locator('#export-open').click();
    await page.locator('#export-summary').filter({ hasText: 'Starts in “Bend” · inputs: raise, resting' }).waitFor();
    assert.doesNotMatch((await page.locator('#export-snippet').textContent())!, /clip:/);
    await page.locator('#close-export').click();
    // The clip is deleted from the timeline while the machine uses it.
    await page.locator('#timeline-settings > summary').click(); await page.locator('#timeline-delete-clip').click();
    await page.locator('#timeline-states').click();
    assert.equal(await field('state-0-clip').evaluate((item: HTMLSelectElement) => item.selectedOptions[0]!.text), 'Rest pose');
    await field('delete-machine').click();
    await field('create').waitFor();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
