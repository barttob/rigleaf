import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import type * as PlayerModule from '../src/player/index.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import { board, projectOf } from './component-fixture.ts';
import { button, buttonHost, hostMachine, withMachine } from './component-states-fixture.ts';

test('placed buttons react to the pointer and to the outer inputs in every engine', { timeout: 90000 }, async () => {
  const server = await startPlayerServer(), source = encodeRuntimeAsset(compileRuntimeAsset(buttonHost()));
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } }), { mouse } = page, name = engine.name();
        await page.goto(server.url);
        await page.evaluate(async source => {
          const path = '/packages/player/dist/index.js';
          // The served bundle only exists in the browser, so it cannot be a static import here.
          const { AnimationPlayer } = await import(path) as typeof PlayerModule;
          const canvas = document.createElement('canvas'); canvas.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:240px'; document.body.append(canvas);
          const log: string[] = [], drawn = (x: number, y: number) => canvas.getContext('2d')!.getImageData(x, y, 1, 1).data[3]! > 128;
          const lamp = (y: number) => [0, 50, 75].filter(x => drawn(10 + x + 10, y)).join();
          const load = async (options: object) => {
            const player = await AnimationPlayer.load({ canvas, source, artboard: 'artboard-2', pixelRatio: 1, reducedMotion: 'ignore', ...options });
            player.on('input', event => log.push(event.input)); player.on('stateChange', event => log.push(event.state)); player.on('animationEnd', () => log.push('end'));
            return player;
          };
          Object.assign(window, { load, log, player: await load({}), lamps: () => [lamp(60), lamp(180)].join(' ') });
        }, source);
        const run = (code: string) => page.evaluate(code), lamps = () => run('lamps()'), shows = (text: string) => page.waitForFunction(`lamps() === '${text}'`);
        assert.equal(await lamps(), '0 0', name);
        await mouse.move(20, 20);
        assert.equal(await lamps(), '50 0', `${name}: hovering one copy`);
        await mouse.move(20, 140);
        assert.equal(await lamps(), '0 50', `${name}: hovering the other`);
        await mouse.move(200, 100);
        assert.equal(await lamps(), '0 0', name);
        await run(`player.setInput('lit', true)`);
        assert.equal(await lamps(), '0 50', `${name}: the page through a connected input`);
        assert.equal(await run(`player.fire('launch')`), true);
        await shows('0 75'); await shows('0 50');
        // A click on one button reaches the other through the outer artboard.
        await mouse.click(20, 20);
        await shows('50 75'); await shows('50 50');
        assert.deepEqual(await run('log.splice(0)'), ['lit', 'launch', 'launch'], `${name}: the page hears only the outer artboard`);

        // The copies stay alive when the page plays a clip instead, also after that clip has ended.
        await mouse.move(200, 100);
        await run(`player.play('Short', { loop: false })`);
        await page.waitForFunction(`log.includes('end')`);
        await mouse.move(20, 20);
        assert.deepEqual([await lamps(), await run('player.playing')], ['50 50', true], name);
        await mouse.move(200, 100);
        assert.equal(await lamps(), '0 50', name);

        await run('player.destroy()');
        await run(`load({ autoplay: false }).then(next => { player = next; })`);
        await mouse.move(20, 20);
        await run(`player.fire('launch')`);
        assert.equal(await lamps(), '50 0', `${name}: paused, the launch has already returned`);
        await run('player.resetStateMachine()');
        assert.equal(await lamps(), '0 0', name);
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

test('a component runs its state machine in the preview and connects to inputs in the inspector', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const project = projectOf(button(), withMachine(board('artboard-2', 'Host', [320, 240], []), hostMachine));
    await page.locator('#project-file').setInputFiles({ name: 'host.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(project)) });
    const el = (id: string) => page.locator('#' + id), field = (name: string) => page.locator(`#states-editor [data-field="${name}"]`);
    const chosen = (id: string) => el(id).evaluate((item: HTMLSelectElement) => item.selectedOptions[0]!.text);
    await page.waitForFunction(() => (document.getElementById('artboard-name') as HTMLInputElement).value === 'Host');
    await el('zoom-fit').click();
    await el('place-artboard').selectOption({ label: 'Button' });
    await page.waitForFunction(() => document.querySelector('.placed-area'));
    assert.equal(await chosen('component-clip'), 'State machine');
    assert.equal(await chosen('component-input-0'), 'Not connected');
    await el('component-input-0').selectOption({ label: 'Follows lit' });
    assert.equal(await chosen('component-input-0'), 'Follows lit');
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-component-states.png', import.meta.url)) });

    // The preview runs both state machines: the pointer moves the lamp, and so does the connected input.
    await el('mode-animate').click(); await el('timeline-states').click();
    const send = (name: string) => page.locator(`#states-inputs [data-input="${name}"]`);
    await send('lit').waitFor();
    const lampAt = (x: number) => page.waitForFunction(x => {
      const canvas = document.getElementById('states-canvas') as HTMLCanvasElement, scale = canvas.width / 320;
      return canvas.getContext('2d')!.getImageData(Math.round((110 + x + 10) * scale), Math.round(120 * scale), 1, 1).data[3]! > 128;
    }, x);
    await lampAt(0);
    const box = (await el('states-canvas').boundingBox())!;
    await page.mouse.move(box.x + 120 / 320 * box.width, box.y + 80 / 240 * box.height);
    await lampAt(50);
    await page.mouse.move(box.x + 5, box.y + 5);
    await lampAt(0);
    await send('lit').click();
    await lampAt(50);
    await field('input-0-name').fill('glow'); await field('input-0-name').press('Tab');
    await send('glow').waitFor();
    await el('states-close').click();
    await el('mode-setup').click();
    assert.equal(await chosen('component-input-0'), 'Follows glow', 'renaming an input keeps the connection');

    // The original cannot lose a state machine that a copy runs.
    await el('component-open').click();
    await page.waitForFunction(() => (document.getElementById('artboard-name') as HTMLInputElement).value === 'Button');
    await el('mode-animate').click(); await el('timeline-states').click();
    await field('delete-machine').click();
    assert.match((await el('states-error').textContent())!, /“Button” in “Host” runs the state machine/);
    await el('states-close').click();

    const download = page.waitForEvent('download');
    await el('save-project').click();
    const chunks: Buffer[] = []; for await (const chunk of await (await download).createReadStream()) chunks.push(chunk as Buffer);
    const [node] = decodeProject(Buffer.concat(chunks).toString()).artboards[1]!.document.scene.root.children;
    assert.deepEqual(node!.kind === 'group' && node!.component, { artboardId: 'artboard-1', clip: null, loop: true, speed: 1, start: 0, states: { links: [{ from: 'glow', to: 'hover' }] } });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
