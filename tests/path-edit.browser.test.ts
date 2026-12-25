import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startEditorServer } from '../scripts/editor.ts';
import { encodeProject } from '../src/project/codec.ts';

async function screen(page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  return page.evaluate(([x, y]) => {
    const point = new DOMPoint(x, y).matrixTransform(document.querySelector<SVGGElement>('#stage-camera')!.getScreenCTM()!);
    return { x: point.x, y: point.y };
  }, [x, y] as const);
}
async function press(page: Page, x: number, y: number, action: 'click' | 'dblclick' = 'click'): Promise<void> {
  const point = await screen(page, x, y); await page.mouse[action](point.x, point.y);
}
async function drag(page: Page, from: readonly [number, number], to: readonly [number, number], release = true): Promise<void> {
  const a = await screen(page, ...from), b = await screen(page, ...to);
  await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 }); await page.mouse.move(b.x, b.y);
  if (release) await page.mouse.up();
}
/** Shown anchors in artboard units, in outline order. */
const anchors = (page: Page) => page.locator('#points-overlay .path-anchor').evaluateAll(items => items.map(item => {
  const box = (item as SVGGraphicsElement).getBBox();
  return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
}));
const status = (page: Page) => page.locator('#status').textContent();

test('points can be dragged, nudged, added, bent, deleted and undone on the canvas', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const file = armProject(), board = file.artboards[0]!;
    const project = { ...file, artboards: [{ ...board, editor: { ...board.editor, mode: 'setup' as const } }] };
    await page.locator('#project-file').setInputFiles({ name: 'arm.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(project)) });
    await page.locator('[role="treeitem"][data-node-id="node-1"]').waitFor();
    await page.locator('#zoom-fit').click();

    // Picking a shape with the tool shows its points; bones on top do not get in the way.
    await page.locator('#tool-points').click();
    await press(page, 100, 110);
    assert.deepEqual(await anchors(page), [[60, 96], [220, 96], [220, 124], [60, 124]]);
    await drag(page, [60, 96], [50, 80]);
    assert.deepEqual((await anchors(page))[0], [50, 80]);
    assert.equal(await page.locator('#undo').isEnabled(), true);
    await page.keyboard.press('Control+z');
    assert.deepEqual((await anchors(page))[0], [60, 96]);
    await page.keyboard.press('Control+Shift+z');

    // Escape gives up a drag. Two selected points move together, once per held nudge.
    await drag(page, [50, 80], [20, 40], false);
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.deepEqual((await anchors(page))[0], [50, 80]);
    await page.keyboard.down('Shift'); await press(page, 60, 124); await page.keyboard.up('Shift');
    assert.equal(await page.locator('.path-anchor[data-selected="true"]').count(), 2);
    await page.locator('#stage').focus();
    await page.keyboard.down('ArrowLeft'); await page.keyboard.down('ArrowLeft'); await page.keyboard.up('ArrowLeft');
    assert.deepEqual([(await anchors(page))[0], (await anchors(page))[3]], [[48, 80], [58, 124]]);
    await page.keyboard.press('Control+z');
    assert.deepEqual([(await anchors(page))[0], (await anchors(page))[3]], [[50, 80], [60, 124]]);

    // Weighted artwork holds its last working shape instead of crossing itself.
    await page.keyboard.press('Escape');
    await drag(page, [220, 96], [140, 200]);
    assert.match((await status(page))!, /last shape that works|Shape unchanged/);
    await page.keyboard.press('Control+z');

    // Double-click adds a point on the outline, then turns it smooth; its handle bends the outline.
    await page.keyboard.press('Escape');
    await press(page, 140, 124, 'dblclick');
    assert.deepEqual((await anchors(page))[3], [140, 124]);
    await press(page, 140, 124, 'dblclick');
    assert.equal(await page.locator('circle.path-anchor').count(), 1);
    assert.equal(await page.locator('.path-handle').count(), 2);
    await drag(page, [140, 124], [140, 150]);
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-points.png', import.meta.url)) });
    const curve = await page.locator('.path-outline').getAttribute('d');
    assert.match(curve!, /C/);
    const handle = await page.locator('.path-handle').first().evaluate(item => [Number(item.getAttribute('cx')), Number(item.getAttribute('cy'))] as const);
    await drag(page, handle, [handle[0], handle[1] + 8]);
    assert.notEqual(await page.locator('.path-outline').getAttribute('d'), curve);
    assert.equal(await page.locator('circle.path-anchor').count(), 1, 'the partner handle turned too');
    await page.locator('#points-corner').click();
    assert.equal(await page.locator('.path-handle').count(), 0);
    await page.locator('#stage').focus(); await page.keyboard.press('Delete');
    assert.equal((await anchors(page)).length, 4);
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('[role="treeitem"][data-node-id="node-1"]').count(), 1, 'Delete without points keeps the layer');

    // Placement comes from the layer transform: a hand point lands under the pointer.
    await press(page, 235, 110);
    assert.deepEqual((await anchors(page))[0], [220, 92]);
    await drag(page, [220, 92], [214, 84]);
    assert.deepEqual((await anchors(page))[0], [214, 84]);

    await page.locator('#stage').focus(); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#points-overlay > *').count(), 0);
    await page.locator('#edit-points').click();
    assert.equal(await page.locator('#tool-points').getAttribute('aria-pressed'), 'true');
    await page.locator('#mode-pose').click();
    assert.equal(await page.locator('#tool-points').isDisabled(), true);
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
