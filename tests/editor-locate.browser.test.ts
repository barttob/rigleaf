import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

// Bounding boxes include clipped paths, so sample the actual composited stage.
async function sample(page: Page, x: number, y: number) {
  const point = await page.locator('#stage-camera').evaluate((camera, { x, y }) => {
    const p = new DOMPoint(x, y).matrixTransform((camera as SVGGraphicsElement).getScreenCTM()!);
    const hit = document.elementFromPoint(p.x, p.y);
    return { x: Math.floor(p.x), y: Math.floor(p.y), hit: hit?.id };
  }, { x, y });
  const png = await page.screenshot({ clip: { x: point.x, y: point.y, width: 1, height: 1 } });
  const rgb = await page.evaluate(async data => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const ctx = new OffscreenCanvas(1, 1).getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    const pixel = ctx.getImageData(0, 0, 1, 1).data;
    return { red: pixel[0]!, green: pixel[1]!, blue: pixel[2]! };
  }, png.toString('base64'));
  return { ...rgb, hit: point.hit };
}

test('Locate reveals fully detached animated artwork without enabling hits or changing normal clipping', async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.setDefaultTimeout(4000);
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({ name: 'detached.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240">' +
      '<g id="piece"><rect x="30" y="60" width="80" height="80" fill="#ff0000"/></g>' +
      '<rect id="other" x="190" y="60" width="40" height="40" fill="#0000ff"/></svg>') });
    const select = (name: string) => page.locator('#hierarchy').getByRole('treeitem', { name, exact: true }).locator(':scope > .tree-row').click();
    const locate = page.locator('#timeline-locate');
    const ghost = page.locator('#stage .locate-ghost');
    await select('piece');
    await page.locator('#mode-animate').click();
    await page.locator('#timeline-create').click();
    await page.locator('#timeline-property').selectOption('x');
    const set = async (id: string, value: string) => {
      const field = page.locator('#timeline-' + id);
      await field.fill(value); await field.press('Tab');
    };
    await set('frame', '30'); await set('key-value', '-500');
    await page.locator('#timeline-insert-key').click();
    await locate.click();
    const visible = await sample(page, -430, 100);
    assert.ok(visible.red > visible.green + 70 && visible.red < 240, JSON.stringify(visible));
    assert.equal(visible.hit, 'stage', 'ghost does not intercept stage clicks');
    await select('other');
    const clipped = await sample(page, -430, 100);
    assert.ok(clipped.red < clipped.green + 40, JSON.stringify(clipped));
    await locate.click();
    assert.equal(await ghost.count(), 0, 'on-board Locate needs no ghost');
    await select('piece'); await locate.click();
    await ghost.waitFor();
    await page.locator('#zoom-fit').click();
    assert.equal(await ghost.count(), 0);
    await locate.click(); await ghost.waitFor();
    await page.locator('#add-artboard').click();
    await page.locator('#artboard-list').selectOption({ index: 0 });
    assert.equal(await ghost.count(), 0, 'restoring the board camera must not restore its ghost');
  } finally { await browser.close(); await server.close(); }
});
