import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import { bakeAnimatedSvg } from '../src/export/bake.ts';
import type * as PlayerModule from '../src/player/index.ts';
import { transform } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import { board, car, dots, placed, projectOf, shape, wheel } from './component-fixture.ts';

test('the player and both SVG sampling modes show placed artboards alike in every engine', { timeout: 90000 }, async () => {
  const asset = compileRuntimeAsset(car()), source = encodeRuntimeAsset(asset), times = [0, 0.15, 0.6, 0.97, 1.03, 1.8, 2.3];
  const options = { artboard: 'artboard-2', clip: 'Drive', fps: 30 };
  const documents = [bakeAnimatedSvg(asset, options), bakeAnimatedSvg(asset, { ...options, tolerance: 0.25 })];
  // A host without any clip of its own, whose component plays once.
  const once = encodeRuntimeAsset(compileRuntimeAsset(projectOf(wheel(), board('artboard-2', 'Host', [320, 240], [placed('only', transform(10, 10), { artboardId: 'artboard-1', clip: 'slide', loop: false, speed: 4 })]))));
  const server = await startPlayerServer();
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } });
        await page.goto(server.url);
        await page.evaluate(() => {
          // Left edge of the dot in both wheels, and whether anything shows right of a wheel's own edge.
          Object.assign(window, { read: (context: CanvasRenderingContext2D, left: number) => {
            const drawn = (x: number, y: number) => { const [r, g, b, a] = context.getImageData(x, y, 1, 1).data as unknown as [number, number, number, number]; return a > 128 && r > 150 && g < 100 && b < 100; };
            const edge = (y: number) => { let x = 0; while (x < 320 && !drawn(x, y)) x++; return x; };
            return { edges: [edge(20), edge(140)], spill: [drawn(Math.round(left) + 95, 80), drawn(Math.round(left) + 105, 80), drawn(105, 200), drawn(115, 200)] };
          } });
        });
        const check = (shown: { edges: number[]; spill: boolean[] }, time: number, what: string) => {
          dots(time).forEach((x, i) => assert.ok(Math.abs(shown.edges[i]! - x) <= 1.5, `${engine.name()} ${what} ${time}: ${shown.edges[i]} instead of ${x}`));
          assert.deepEqual(shown.spill, [true, false, true, false], `${engine.name()} ${what} ${time} is cut off at the artboard's edge`);
        };
        type Read = { read(context: CanvasRenderingContext2D, left: number): { edges: number[]; spill: boolean[] } };
        const played = await page.evaluate(async ({ source, once, times }) => {
          const path = '/packages/player/dist/index.js';
          // The served bundle only exists in the browser, so it cannot be a static import here.
          const { AnimationPlayer } = await import(path) as typeof PlayerModule;
          const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:320px;height:240px'; document.body.prepend(canvas);
          const context = canvas.getContext('2d')!, { read } = window as unknown as Read;
          const load = (source: string, options: object) => AnimationPlayer.load({ canvas, source, artboard: 'artboard-2', pixelRatio: 1, reducedMotion: 'ignore', ...options });
          const until = async (done: () => boolean) => { const end = performance.now() + 4000; while (!done()) { if (performance.now() > end) throw new Error('Timed out'); await new Promise(requestAnimationFrame); } };
          let player = await load(source, { clip: 'Drive', autoplay: false });
          const frames = times.map(time => { player.seek(time); return read(context, 10 + 40 * time); });
          player.destroy();
          // The main clip ends after 2.5 s; the looping wheel runs on.
          player = await load(source, { clip: 'Drive', autoplay: false, loop: false });
          player.seek(2.4); player.play();
          let ended = false; player.on('animationEnd', () => { ended = true; });
          await until(() => ended);
          const at = read(context, 110).edges[0]!;
          await until(() => read(context, 110).edges[0] !== at);
          const running = player.playing;
          player.destroy();
          player = await load(once, { autoplay: true });
          await until(() => read(context, 10).edges[0]! >= 89);
          player.seek(0);
          const rewound = read(context, 10).edges[0]!;
          player.pause(); player.seek(0.125);
          const halfway = read(context, 10).edges[0]!;
          player.destroy(); canvas.remove();
          return { frames, running, clipless: [rewound, halfway] };
        }, { source, once, times });
        times.forEach((time, i) => check(played.frames[i]!, time, 'player'));
        assert.equal(played.running, true);
        assert.deepEqual(played.clipless, [10, 50], 'seeking works without a clip on the artboard itself');
        for (const [mode, svg] of documents.entries()) {
          await page.evaluate(svg => { document.body.innerHTML = `<div id="host" style="position:fixed;inset:0;background:#fff;width:320px;height:240px">${svg}</div>`; }, svg);
          for (const time of times) {
            await page.evaluate(time => {
              const root = document.querySelector<SVGSVGElement>('#host > svg')!;
              root.pauseAnimations(); root.setCurrentTime(time);
              return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            }, time);
            const image = (await page.locator('#host').screenshot()).toString('base64');
            check(await page.evaluate(async ({ image, left }) => {
              const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${image}`)).blob());
              const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
              const context = canvas.getContext('2d')!; context.drawImage(bitmap, 0, 0);
              return (window as unknown as Read).read(context, left);
            }, { image, left: 10 + 40 * time }), time, mode ? 'adaptive SVG' : 'fixed SVG');
          }
        }
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

test('an artboard is placed, configured, edited at its source and saved', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const host = board('artboard-2', 'Car', [320, 240], [shape('body', 'M20 60 H300 V120 H20 Z')], car().artboards[1]!.document.clips.map(clip => ({ ...clip, tracks: [] })));
    await page.locator('#project-file').setInputFiles({ name: 'car.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(projectOf(wheel(), host))) });
    const el = (id: string) => page.locator('#' + id);
    const status = (text: string) => page.waitForFunction(text => document.body.innerText.includes(text), text);
    const boardShown = (name: string) => page.waitForFunction(name => (document.getElementById('artboard-name') as HTMLInputElement).value === name, name);
    const place = async () => { await el('place-artboard').selectOption({ label: 'Wheel' }); };
    const copies = page.locator('#stage [data-node-id]:has(> g > .placed-area)');
    /** Left edge of the dot of the first copy, in artboard units. */
    const dot = () => page.evaluate(() => {
      const path = document.querySelector<SVGGraphicsElement>('#stage [data-node-id] > g > svg path')!, camera = document.querySelector<SVGGElement>('#stage-camera')!;
      return Math.round(camera.getScreenCTM()!.inverse().multiply(path.getScreenCTM()!).e);
    });
    await page.waitForFunction(() => document.querySelector('#stage [data-node-id="body"]'));
    await el('zoom-fit').click();

    await place();
    await page.waitForFunction(() => document.querySelector('.placed-area'));
    assert.equal(await copies.count(), 1);
    assert.equal(await page.locator('.node-kind').textContent(), 'Component');
    assert.equal(await dot(), 110);
    assert.equal(await el('ungroup').isDisabled(), true);
    await el('component-start').fill('0.5'); await el('component-start').press('Tab');
    assert.equal(await dot(), 150);
    await el('undo').click();
    assert.equal(await dot(), 110);
    await el('redo').click();

    // An empty part of the component selects and drags it.
    await page.keyboard.press('Escape');
    const point = await page.evaluate(() => { const p = new DOMPoint(150, 150).matrixTransform(document.querySelector<SVGGElement>('#stage-camera')!.getScreenCTM()!); return [p.x, p.y, document.querySelector<SVGGElement>('#stage-camera')!.getScreenCTM()!.a] as const; });
    await page.mouse.move(point[0], point[1]); await page.mouse.down(); await page.mouse.move(point[0] - 60 * point[2], point[1], { steps: 4 }); await page.mouse.up();
    assert.equal(await dot(), 90);
    await el('duplicate').click();
    assert.equal(await copies.count(), 2);

    // The clip plays with the playhead, on its own loop.
    await el('mode-animate').click();
    await el('timeline-frame').fill('24'); await el('timeline-frame').press('Tab');
    await page.waitForFunction(() => (document.getElementById('timeline-frame') as HTMLInputElement).value === '24');
    assert.equal(await dot(), 90, 'one second on, the loop is where it began');
    await el('timeline-frame').fill('6'); await el('timeline-frame').press('Tab');
    assert.equal(await dot(), 110);
    await el('mode-setup').click();
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-components.png', import.meta.url)) });

    // Editing the original changes every copy.
    await page.locator('#hierarchy [role="treeitem"][aria-label="Wheel"] > .tree-row').click();
    await el('component-open').click();
    await boardShown('Wheel');
    assert.equal(await page.locator('label:has(#place-artboard)').isVisible(), false, 'the car already contains the wheel');
    await page.locator('#hierarchy [role="treeitem"][aria-label="dot"] > .tree-row').click();
    await el('delete').click();
    await el('delete-artboard').click();
    await status('“Wheel” is placed in “Car”');
    await el('artboard-list').selectOption({ label: 'Car' });
    await boardShown('Car');
    assert.equal(await copies.count(), 2);
    assert.deepEqual(await copies.evaluateAll(items => items.map(item => item.querySelectorAll('svg path').length)), [1, 1]);

    const download = page.waitForEvent('download');
    await el('save-project').click();
    const chunks: Buffer[] = []; for await (const chunk of await (await download).createReadStream()) chunks.push(chunk as Buffer);
    const saved = decodeProject(Buffer.concat(chunks).toString()).artboards[1]!.document.scene.root.children;
    assert.deepEqual(saved.filter(node => node.kind === 'group').map(node => node.component), Array(2).fill({ artboardId: 'artboard-1', clip: 'slide', loop: true, speed: 1, start: 0.5 }));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
