import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import type { AnimationClip } from '../src/animation/clips.ts';
import { bakeAnimatedSvg } from '../src/export/bake.ts';
import { parsePath } from '../src/import/path.ts';
import type * as PlayerModule from '../src/player/index.ts';
import { encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { PathNode } from '../src/scene/types.ts';

/** The arm project with its marker (node-3, #3a9d5d) sitting behind the middle of the arm (node-1, #d9825b). */
function project(clips?: readonly AnimationClip[]): ProjectFile {
  const source = armProject(), board = source.artboards[0]!, doc = board.document, [marker, ...rest] = doc.scene.root.children as readonly PathNode[];
  const scene = { ...doc.scene, root: { ...doc.scene.root, children: [{ ...marker!, opacity: 1, commands: parsePath('M130 100 H190 V120 H130 Z') }, ...rest] } };
  return { ...source, artboards: [{ ...board, document: { ...doc, scene, clips: clips ?? [{ ...doc.clips[0]!, tracks: [] }] } }] };
}
const clip: AnimationClip = { id: 'clip-1', name: 'Look', duration: 2, tracks: [
  { target: 'artwork', id: 'node-3', property: 'order', keys: [{ time: 0, value: 0, easing: 'stepped' }, { time: 0.5, value: 1, easing: 'stepped' }, { time: 1.5, value: 0, easing: 'stepped' }] },
  { target: 'artwork', id: 'node-3', property: 'fill', keys: [{ time: 0, value: 0x000000 }, { time: 2, value: 0x0000ff }] },
  { target: 'artwork', id: 'node-1', property: 'fill', keys: [{ time: 0, value: 0xff0000 }, { time: 1, value: 0x00ff00 }] },
] };
/** Where the marker and arm overlap: whichever is in front, in its color at that time. */
const expected = [[0.25, [191, 64, 0]], [0.499, [128, 127, 0]], [0.75, [0, 0, 96]], [1.25, [0, 0, 159]], [1.75, [0, 255, 0]], [2.25, [191, 64, 0]], [2.75, [0, 0, 96]]] as const;

async function pixel(page: Page, selector: string): Promise<readonly number[]> {
  const image = (await page.locator(selector).screenshot()).toString('base64');
  return page.evaluate(async data => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const context = canvas.getContext('2d')!; context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(160, 110, 1, 1).data].slice(0, 3);
  }, image);
}

test('the player and both SVG sampling modes show the same colors and layer order in every engine', { timeout: 90000 }, async () => {
  const file = project([clip]), asset = compileRuntimeAsset(file), source = encodeRuntimeAsset(asset);
  const documents = [bakeAnimatedSvg(asset, { clip: 'Look', fps: 30 }), bakeAnimatedSvg(asset, { clip: 'Look', fps: 30, tolerance: 0.25 })];
  const server = await startPlayerServer();
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } });
        await page.goto(server.url);
        const shown = await page.evaluate(async ({ source, times }) => {
          const path = '/packages/player/dist/index.js';
          // The served bundle only exists in the browser, so it cannot be a static import here.
          const { AnimationPlayer } = await import(path) as typeof PlayerModule;
          const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:320px;height:240px'; document.body.prepend(canvas);
          const player = await AnimationPlayer.load({ canvas, source, clip: 'Look', autoplay: false, loop: true, pixelRatio: 1 });
          const colors = times.map(time => { player.seek(time); return [...canvas.getContext('2d')!.getImageData(160, 110, 1, 1).data].slice(0, 3); });
          player.destroy();
          return colors;
        }, { source, times: expected.map(([time]) => time) });
        const close = (actual: readonly number[], wanted: readonly number[], label: string) =>
          assert.ok(actual.every((value, i) => Math.abs(value - wanted[i]!) <= 3), `${engine.name()} ${label}: ${actual} instead of ${wanted}`);
        expected.forEach(([time, color], i) => close(shown[i]!, color, `player ${time}`));
        for (const [mode, svg] of documents.entries()) {
          await page.setContent(`<!doctype html><body style="margin:0"><div id="host" style="width:320px;height:240px">${svg}</div></body>`);
          for (const [time, color] of expected) {
            await page.evaluate(time => {
              const root = document.querySelector<SVGSVGElement>('#host svg')!;
              root.pauseAnimations(); root.setCurrentTime(time);
              return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            }, time);
            close(await pixel(page, '#host'), color, `${mode ? 'adaptive' : 'fixed'} SVG ${time}`);
          }
        }
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

test('color and draw-order keys are authored in the timeline, preview on the stage and leave Setup untouched', { timeout: 30000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#project-file').setInputFiles({ name: 'arm.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(project())) });
    const el = (id: string) => page.locator('#' + id);
    const select = async (name: string) => { await page.locator(`#hierarchy [role="treeitem"][aria-label="${name}"] > .tree-row`).click(); };
    const seek = async (frame: number) => { await el('timeline-frame').fill(String(frame)); await el('timeline-frame').press('Tab'); };
    const option = (value: string) => page.locator(`#timeline-property option[value="${value}"]`);
    const layers = () => page.locator('#stage [data-node-id="node-0"] > [data-node-id]').evaluateAll(items => items.map(item => item.getAttribute('data-node-id')).join(' '));
    const fill = (id: string) => page.locator(`#stage [data-node-id="${id}"]`).evaluate(item => (item.querySelector(':scope > path') ?? item).getAttribute('fill'));
    await page.waitForFunction(() => document.querySelector('#stage [data-node-id="node-3"]'));
    await el('mode-setup').click();
    const authored = [await fill('node-1'), await fill('node-3'), await layers()];
    await el('mode-animate').click();

    // The weighted arm: hidden number field, visible swatch starting at the authored color.
    await select('Continuous arm');
    await el('timeline-property').selectOption('fill');
    assert.equal(await el('timeline-key-value').isVisible(), false);
    assert.equal(await el('timeline-key-color').inputValue(), '#d9825b');
    await el('timeline-insert-key').click();
    await seek(24);
    await el('timeline-key-color').fill('#0000ff');
    assert.equal(await fill('node-1'), '#0000ff', 'previewed before it is keyed');
    await el('timeline-insert-key').click();
    await seek(12);
    assert.equal(await fill('node-1'), '#6d41ad');
    assert.equal(await el('timeline-key-color').inputValue(), '#6d41ad');

    // The marker comes in front of the arm at frame 12, and only there.
    await select('Marker');
    assert.equal(await option('stroke').isDisabled(), true, 'The marker has no stroke');
    await el('timeline-property').selectOption('order');
    assert.equal(await el('timeline-key-color').isVisible(), false);
    await el('timeline-key-value').fill('1'); await el('timeline-insert-key').click();
    assert.equal(await layers(), 'node-1 node-3 node-2');
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-look-tracks.png', import.meta.url)) });
    await seek(11); assert.equal(await layers(), authored[2]);
    await seek(20); assert.equal(await layers(), 'node-1 node-3 node-2');
    await select('Hand'); assert.equal(await option('fill').isDisabled(), true, 'The hand has a gradient fill');
    assert.equal(await option('stroke').isDisabled(), false);

    await el('mode-setup').click();
    assert.deepEqual([await fill('node-1'), await fill('node-3'), await layers()], authored);
    await el('undo').click();
    await el('mode-animate').click(); await seek(20);
    assert.equal(await layers(), authored[2], 'undo removed the draw-order key');
    assert.deepEqual(errors, []);
  } finally { try { await browser.close(); } finally { await server.close(); } }
});
