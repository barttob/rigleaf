import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import type { Track } from '../src/animation/clips.ts';
import { bakeAnimatedSvg } from '../src/export/bake.ts';
import { parsePath } from '../src/import/path.ts';
import type * as PlayerModule from '../src/player/index.ts';
import { encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';

const MARKER = 'M20 20 L40 20 L40 40 L20 40 L20 20 Z', ARM = 'M60 96 L140 96 L220 96 L220 124 L60 124 L60 96 Z';
/** The marker grows to the right and the weighted arm grows downward, both evenly over the first second. */
function project(): ProjectFile {
  const file = armProject(), board = file.artboards[0]!, { scene } = board.document;
  const outline = (id: string, base: string, shaped: string) => ({ id, commands: parsePath(base), shapes: [{ id: 's1', name: 'Grown', commands: parsePath(shaped) }] });
  const shaped = [outline('node-3', MARKER, MARKER.replaceAll('40 ', '120 ')), outline('node-1', ARM, ARM.replaceAll('124', '204'))];
  const children = scene.root.children.map(node => ({ ...node, opacity: 1, ...shaped.find(item => item.id === node.id) }) as typeof node);
  const tracks = shaped.map(({ id }): Track => ({ target: 'artwork', id, property: 'shape:s1', keys: [{ time: 0, value: 0 }, { time: 1, value: 1 }] }));
  return { ...file, artboards: [{ ...board, document: { ...board.document, scene: { ...scene, root: { ...scene.root, children } }, clips: [{ id: 'clip-1', name: 'Grow', duration: 2, tracks }] } }] };
}
/** Pixels that the marker (30 high) and the arm (x 100) reach only once they are far enough along. */
const probes = [[70, 30], [110, 30], [100, 140], [100, 190]] as const;
const reached = (time: number): readonly boolean[] => { const w = Math.min(1, time); return [40 + 80 * w > 70, 40 + 80 * w > 110, 124 + 80 * w > 140, 124 + 80 * w > 190]; };

test('the player and both SVG sampling modes show the same shapes in every engine', { timeout: 90000 }, async () => {
  const asset = compileRuntimeAsset(project()), source = encodeRuntimeAsset(asset), times = [0, 0.3, 0.6, 0.95, 1.5];
  const documents = [bakeAnimatedSvg(asset, { clip: 'Grow', fps: 30 }), bakeAnimatedSvg(asset, { clip: 'Grow', fps: 30, tolerance: 0.25 })];
  const server = await startPlayerServer();
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } });
        await page.goto(server.url);
        const shown = await page.evaluate(async ({ source, times, probes }) => {
          const path = '/packages/player/dist/index.js';
          // The served bundle only exists in the browser, so it cannot be a static import here.
          const { AnimationPlayer } = await import(path) as typeof PlayerModule;
          const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:320px;height:240px'; document.body.prepend(canvas);
          const player = await AnimationPlayer.load({ canvas, source, clip: 'Grow', autoplay: false, pixelRatio: 1 });
          const result = times.map(time => { player.seek(time); return probes.map(([x, y]) => canvas.getContext('2d')!.getImageData(x, y, 1, 1).data[3]! > 128); });
          player.destroy();
          return result;
        }, { source, times, probes });
        times.forEach((time, i) => assert.deepEqual(shown[i], reached(time), `${engine.name()} player ${time}`));
        for (const [mode, svg] of documents.entries()) {
          await page.setContent(`<!doctype html><body style="margin:0;background:#fff"><div id="host" style="width:320px;height:240px">${svg}</div></body>`);
          for (const time of times) {
            await page.evaluate(time => {
              const root = document.querySelector<SVGSVGElement>('#host svg')!;
              root.pauseAnimations(); root.setCurrentTime(time);
              return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            }, time);
            const image = (await page.locator('#host').screenshot()).toString('base64');
            const colored = await page.evaluate(async ({ image, probes }) => {
              const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${image}`)).blob());
              const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
              const context = canvas.getContext('2d')!; context.drawImage(bitmap, 0, 0);
              return probes.map(([x, y]) => context.getImageData(x, y, 1, 1).data[2]! < 200);
            }, { image, probes });
            assert.deepEqual(colored, reached(time), `${engine.name()} ${mode ? 'adaptive' : 'fixed'} SVG ${time}`);
          }
        }
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

async function drag(page: Page, from: readonly [number, number], to: readonly [number, number]): Promise<void> {
  const [a, b] = await page.evaluate(points => points.map(([x, y]) => {
    const point = new DOMPoint(x, y).matrixTransform(document.querySelector<SVGGElement>('#stage-camera')!.getScreenCTM()!);
    return [point.x, point.y] as const;
  }), [from, to] as const);
  await page.mouse.move(...a!); await page.mouse.down(); await page.mouse.move(...b!, { steps: 5 }); await page.mouse.up();
}

test('shape keys are drawn in Setup and blended with sliders in Animate', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const file = armProject(), board = file.artboards[0]!;
    const source = encodeProject({ ...file, artboards: [{ ...board, document: { ...board.document, clips: [] }, editor: { ...board.editor, mode: 'setup', timeline: { ...board.editor.timeline, clipId: null } } }] });
    await page.locator('#project-file').setInputFiles({ name: 'arm.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(source) });
    const el = (id: string) => page.locator('#' + id);
    const select = async (name: string) => { await page.locator(`#hierarchy [role="treeitem"][aria-label="${name}"] > .tree-row`).click(); };
    const box = (id: string) => page.locator(`#stage [data-node-id="${id}"]`).evaluate(item => { const { x, y, width, height } = (item as SVGGraphicsElement).getBBox(); return [x, y, width, height].map(Math.round); });
    const slide = async (id: string, value: string) => { await el(id).fill(value); };
    const seek = async (frame: number) => { await el('timeline-frame').fill(String(frame)); await el('timeline-frame').press('Tab'); };
    await page.waitForFunction(() => document.querySelector('#stage [data-node-id="node-3"]'));
    await el('zoom-fit').click();

    // A new shape key opens for editing; the base stays untouched underneath.
    await select('Marker');
    await el('add-shape').click();
    assert.equal(await el('tool-points').getAttribute('aria-pressed'), 'true');
    await drag(page, [40, 40], [40, 80]);
    assert.deepEqual(await box('node-3'), [20, 20, 20, 60]);
    await el('shape-name').fill('Tall'); await el('shape-name').press('Enter');
    const pick = (name: string) => page.locator('.shape-key').filter({ hasText: name });
    assert.equal(await pick('Tall').getAttribute('aria-pressed'), 'true');
    await pick('Base').click();
    assert.deepEqual(await box('node-3'), [20, 20, 20, 20]);
    // Moving the base moves the shape key with it.
    await drag(page, [40, 40], [50, 40]);
    await pick('Tall').click();
    assert.deepEqual(await box('node-3'), [20, 20, 30, 60]);
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-shape-keys.png', import.meta.url)) });

    // Weighted artwork can be shaped too.
    await select('Continuous arm');
    await el('add-shape').click();
    await drag(page, [60, 124], [60, 200]);
    assert.deepEqual(await box('node-1'), [60, 96, 160, 104]);
    await page.locator('#tool-select').click();
    assert.deepEqual(await box('node-1'), [60, 96, 160, 28], 'leaving the tool shows the base');

    // Without a clip the first slider change creates one. Sliders key at the playhead and follow it.
    await el('mode-animate').click();
    await select('Marker');
    await slide('shape-weight-s1', '0');
    await seek(24);
    await slide('shape-weight-s1', '1');
    assert.deepEqual(await box('node-3'), [20, 20, 30, 60]);
    await seek(12);
    assert.equal(await el('shape-weight-s1').inputValue(), '0.5');
    assert.deepEqual(await box('node-3'), [20, 20, 30, 40]);
    assert.equal(await page.locator('.timeline-channel-name').filter({ hasText: 'Tall' }).count(), 1);
    await el('shape-weight-s1').focus(); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
    assert.equal(await el('shape-weight-s1').inputValue(), '0.52');
    await select('Continuous arm');
    await slide('shape-weight-s1', '1');
    assert.deepEqual(await box('node-1'), [60, 96, 160, 104]);
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-shape-sliders.png', import.meta.url)) });

    // Setup shows the base again; deleting the shape key takes its keys along and undo restores both.
    await el('mode-setup').click();
    assert.deepEqual([await box('node-3'), await box('node-1')], [[20, 20, 30, 20], [60, 96, 160, 28]]);
    await select('Marker');
    await pick('Tall').click(); await el('delete-shape').click();
    assert.equal(await page.locator('.shape-key').count(), 0);
    await el('mode-animate').click();
    assert.equal(await page.locator('.timeline-channel-name').filter({ hasText: 'Tall' }).count(), 0);
    await el('undo').click();
    assert.equal(await page.locator('.timeline-channel-name').filter({ hasText: 'Tall' }).count(), 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
