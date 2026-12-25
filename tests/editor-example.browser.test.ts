import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { buildKitchen, KITCHEN_DIRECTORY, KITCHEN_PROJECT_PATH } from '../scripts/example-kitchen.ts';
import { startPlayerServer } from '../scripts/player.ts';
import { decodeProject } from '../src/project/codec.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';

test('example project is current, bends without folds, and opens and plays in the editor', { timeout: 120000 }, async () => {
  const built = await buildKitchen();
  // Posters depend on the SVG exporter, whose output may change without making the example wrong.
  for (const name of ['kitchen.rigleaf-project.json', 'kitchen.rigleaf.json']) {
    assert.ok(built[name] === await readFile(`${KITCHEN_DIRECTORY}/${name}`, 'utf8'), `${name} is stale: run npm run demo:kitchen`);
  }
  const project = decodeProject(await readFile(KITCHEN_PROJECT_PATH, 'utf8')), asset = compileRuntimeAsset(project);
  for (const artboard of asset.artboards) for (const clip of artboard.clips) for (let k = 0; k <= 64; k++) {
    const frame = evaluateRuntimeClip(asset, artboard.id, clip.id, clip.duration * k / 64, true);
    for (const [id, part] of frame.weighted) assert.deepEqual(part.warnings, [], `${artboard.name} ${clip.name} ${id}`);
  }

  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    // The empty canvas offers the example directly.
    await page.locator('#empty-stage').screenshot({ path: '.proof/empty-stage.png' });
    await page.locator('#empty-example').click();
    await page.locator('#status').filter({ hasText: 'Opened example' }).waitFor();
    assert.equal(await page.locator('#empty-stage').isHidden(), true);
    // And so does the Projects window.
    await page.locator('#projects-button').click();
    await page.locator('#projects-example').click();
    await page.locator('#status').filter({ hasText: 'Opened example' }).waitFor();
    assert.deepEqual(await page.locator('#artboard-list option').allTextContents(), project.artboards.map(board => board.name));
    await page.screenshot({ path: '.proof/example-kitchen.png' });
    // Pick a character and play: rigidly bound artwork moves on the stage.
    await page.locator('#artboard-list').selectOption({ label: 'Clock' });
    const transforms = () => page.locator('#stage [data-node-id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('transform')).join('|'));
    const before = await transforms();
    await page.locator('#timeline-play').click();
    await page.waitForTimeout(600);
    assert.notEqual(await transforms(), before, 'Idle playback moves bound artwork');
    await page.screenshot({ path: '.proof/example-clock.png' });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('the example page plays every character, and buttons follow clicks on the artwork', { timeout: 120000 }, async () => {
  const server = await startPlayerServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1300 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', item => { if (item.type() === 'error') errors.push(item.text()); });
    await page.goto(new URL('/examples/kitchen/', server.url).href);
    await page.locator('.stage[data-ready]').nth(4).waitFor();
    assert.equal(await page.locator('button:disabled').count(), 0);
    const settle = async (name: string) => { await page.waitForTimeout(900); await page.screenshot({ path: `.proof/kitchen-page-${name}.png` }); };
    await settle('day');
    // The window is part of the drawing: clicking it changes the input that the button shows.
    const scene = page.locator('.scene canvas'), box = (await scene.boundingBox())!, day = page.getByRole('button', { name: 'Daylight' });
    await scene.click({ position: { x: box.width * 0.44, y: box.height * 0.2 } });
    assert.equal(await day.getAttribute('aria-pressed'), 'false');
    await page.waitForTimeout(1500);
    await settle('night');
    await day.click();
    assert.equal(await day.getAttribute('aria-pressed'), 'true');
    await page.waitForTimeout(2500);
    for (const name of ['Everyone at once', 'Whistle', 'Ring', 'Dance', 'Pop']) await page.getByRole('button', { name, exact: true }).click();
    await settle('party');
    const heat = page.getByRole('button', { name: 'Heat' });
    await page.locator('[data-artboard=Teapot] canvas').hover();
    assert.equal(await heat.getAttribute('aria-pressed'), 'true', 'Hovering heats the teapot');
    await page.mouse.move(2, 2);
    assert.equal(await heat.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
