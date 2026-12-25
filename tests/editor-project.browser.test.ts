import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';

async function field(page: Page, id: string, value: string): Promise<void> {
  await page.locator('#' + id).fill(value); await page.locator('#' + id).press('Tab');
}
async function draw(page: Page, from: number, to: number): Promise<void> {
  const points = await page.locator('#stage-camera').evaluate((element, values) => {
    const matrix = (element as SVGGraphicsElement).getScreenCTM()!;
    return values.map(x => { const p = new DOMPoint(x, 110).matrixTransform(matrix); return { x: p.x, y: p.y }; });
  }, [from, to]);
  await page.mouse.move(points[0]!.x, points[0]!.y); await page.mouse.down();
  await page.mouse.move(points[1]!.x, points[1]!.y, { steps: 4 }); await page.mouse.up();
}
async function artwork(page: Page) {
  return page.locator('#stage [data-node-id]').evaluateAll(elements => elements.map(element => ({
    id: element.getAttribute('data-node-id'), transform: element.getAttribute('transform'),
    d: element.getAttribute('d'), opacity: element.getAttribute('opacity'),
    parts: Array.from(element.querySelectorAll(':scope > path')).map(path => path.getAttribute('d')),
  })));
}
async function download(page: Page, path: string): Promise<ProjectFile> {
  const pending = page.waitForEvent('download');
  await page.locator('#save-project').click();
  const result = await pending;
  assert.match(result.suggestedFilename(), /\.rigleaf\.json$/);
  await result.saveAs(path);
  return JSON.parse(await readFile(path, 'utf8')) as ProjectFile;
}

function active(project: ProjectFile): ProjectArtboard {
  const board = project.artboards.find(board => board.id === project.activeArtboardId);
  assert.ok(board);
  return board;
}
function changeActive(project: ProjectFile, change: (board: ProjectArtboard) => ProjectArtboard): ProjectFile {
  return { ...project, artboards: project.artboards.map(board => board.id === project.activeArtboardId ? change(board) : board) };
}

test('download and reopen the authored weighted arm without pose, key, weight, view or ID drift', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  const directory = await mkdtemp(join(tmpdir(), 'rigleaf-project-'));
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const external: string[] = []; page.on('request', request => { if (request.url().includes('evil.example')) external.push(request.url()); });
    await page.goto(server.url);
    assert.equal(await page.locator('#save-project').isDisabled(), true);
    const fixture = fileURLToPath(new URL('../fixtures/weighted-arm.svg', import.meta.url));
    await page.locator('#svg-file').setInputFiles(fixture);
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    await page.locator('#new-root-bone').click(); await draw(page, 60, 140); await draw(page, 140, 220);
    const boneIds = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!));
    const child = boneIds[1]!;
    await page.locator('#tool-select').click();
    const continuous = page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true });
    await continuous.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click();
    await page.locator('#weight-bone').selectOption(child);
    await page.locator('#weight-select-all').click();
    await page.locator('#weight-value').fill('60'); await page.locator('#weight-apply').click();
    await page.locator('#tool-select').click();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Hand', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#binding-bone').selectOption(child); await page.locator('#bind-rigid').click();
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-pose').click();
    await page.locator('#bone-rotation').fill('15'); await page.locator('#bone-rotation').press('Enter');
    const manualPose = await artwork(page);
    await page.locator('#mode-animate').click();
    const animateRest = await artwork(page);
    assert.notDeepEqual(animateRest, manualPose, 'Animate without a clip shows rest-based defaults, not the manual Pose');
    await field(page, 'timeline-clip-name', 'Elbow'); await page.locator('#timeline-create').click();
    assert.deepEqual(await artwork(page), animateRest, 'Creating the first clip causes no jump');
    await page.locator(`#skeleton-tree [data-bone-id="${boneIds[0]}"] > .tree-row`).click();
    await page.locator('#timeline-property').selectOption('scaleX');
    await field(page, 'timeline-key-value', '0');
    await page.locator('#timeline-insert-key').click();
    await page.locator('#status').filter({ hasText: 'Scale X at 0s must have a nonzero scale' }).waitFor();
    assert.deepEqual(await artwork(page), animateRest);
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#timeline-settings summary').click();
    await field(page, 'timeline-fps', '30'); await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-key-value', '0'); await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '60'); await field(page, 'timeline-key-value', '60');
    await page.locator('#timeline-insert-key').click(); await field(page, 'timeline-frame', '30');
    await field(page, 'timeline-speed', '1.5'); await page.locator('#timeline-loop').uncheck();
    await page.locator('#zoom-in').click();
    const visible = await artwork(page),camera = await page.locator('#stage-camera').getAttribute('transform');
    const path = join(directory, 'arm.rigleaf.json');
    const saved = await download(page, path);
    assert.equal(saved.format, 'rigleaf-project'); assert.equal(saved.version, 2);
    assert.deepEqual(active(saved).document.clips[0]!.tracks.map(track => track.property), ['rotation']);
    assert.equal(active(saved).source.originalSource, await readFile(fixture, 'utf8'));
    assert.equal(active(saved).document.weightedBindings.length, 1); assert.equal(active(saved).document.bindings.length, 1);
    const binding = active(saved).document.weightedBindings[0]!, palette = binding.boneIds.indexOf(child);
    for (const part of binding.parts) for (const ring of part.contours) for (const vertex of ring) {
      assert.ok(Math.abs(vertex.influences.find(influence => influence.bone === palette)!.weight - 0.6) < 1e-10);
    }
    assert.equal(active(saved).editor.timeline.seconds, 1); assert.equal(active(saved).editor.mode, 'animate');
    assert.notDeepEqual(visible, manualPose);
    await page.reload();
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#open-project').click();
    await (await chooser).setFiles(path);
    await page.locator('#status').filter({ hasText: 'Project restored' }).waitFor();
    assert.deepEqual(await artwork(page), visible);
    assert.equal(await page.locator('#stage-camera').getAttribute('transform'), camera);
    assert.equal(await page.locator('#timeline-frame').inputValue(), '30');
    assert.equal(await page.locator('#timeline-speed').inputValue(), '1.5');
    assert.equal(await page.locator('#timeline-loop').isChecked(), false);
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    assert.equal(await page.locator('#undo').isDisabled(), true);
    const savedAgain = await download(page, join(directory, 'again.rigleaf.json'));
    assert.deepEqual(active(savedAgain).document, active(saved).document);
    assert.deepEqual(active(savedAgain).editor, active(saved).editor);
    await mkdir('.proof', { recursive: true }); await page.screenshot({ path: '.proof/project-reopened.png' });
    await page.locator('#mode-pose').click();
    assert.deepEqual(await artwork(page), manualPose, 'Manual Pose was not overwritten by clip evaluation or loading');
    // Let the timeline's removal deliver its legitimate stage resize before measuring preservation.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    const retained = await artwork(page),retainedCamera = await page.locator('#stage-camera').getAttribute('transform');
    const corruptions = [
      { pattern: /version|newer|unsupported/i, change: (value: ProjectFile) => ({ ...value, version: 999 }) },
      { pattern: /parent|cycle/i, change: (value: ProjectFile) => changeActive(value, board => ({ ...board, document: { ...board.document,
        rig: { ...board.document.rig, bones: board.document.rig.bones.map((bone, index) => index === 0 ? { ...bone, parentId: child } : bone) } } })) },
      { pattern: /bone|target|reference/i, change: (value: ProjectFile) => changeActive(value, board => ({ ...board, document: { ...board.document,
        bindings: board.document.bindings.map(binding => ({ ...binding, boneId: 'missing-bone' })) } })) },
      { pattern: /paint|fill|color/i, change: (value: ProjectFile) => changeActive(value, board => ({ ...board, document: { ...board.document,
        scene: { ...board.document.scene, root: { ...board.document.scene.root,
          paint: { ...board.document.scene.root.paint, fill: 'url(https://evil.example/paint)' } } } } })) },
    ];
    for (const corruption of corruptions) {
      await page.locator('#project-file').setInputFiles({ name: 'broken.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(corruption.change(saved))) });
      await page.locator('#project-error').waitFor({ state: 'visible' });
      assert.match(await page.locator('#project-error-message').textContent() ?? '', corruption.pattern);
      assert.deepEqual(await artwork(page), retained);
      assert.equal(await page.locator('#stage-camera').getAttribute('transform'), retainedCamera);
      await page.locator('#close-project-error').click();
    }
    for (const [text, pattern] of [
      ['<html></html>', /not a Rigleaf project.*downloaded with Save/],
      ['{"format":"rigleaf-runtime","version":1}', /exported for the player.*\.rigleaf\.json/],
      ['{"format":"rigleaf-rig-guide","version":1}', /rig guide.*Import guide/],
      ['[]', /not a Rigleaf project/],
    ] as const) {
      await page.locator('#project-file').setInputFiles({ name: 'other.json', mimeType: 'application/json', buffer: Buffer.from(text) });
      await page.locator('#project-error').waitFor({ state: 'visible' });
      assert.match(await page.locator('#project-error-message').textContent() ?? '', pattern);
      assert.deepEqual(await artwork(page), retained);
      await page.locator('#close-project-error').click();
    }
    // An SVG chosen with Open is imported as artwork on its own artboard.
    assert.match(await page.locator('#project-file').getAttribute('accept') ?? '', /\.svg/, 'the file picker offers SVG files');
    const boards = await page.locator('#artboard-list option').count();
    await page.locator('#project-file').setInputFiles({ name: 'drawing.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/></svg>') });
    await page.waitForFunction(count => document.querySelectorAll('#artboard-list option').length === count, boards + 1);
    assert.equal(await page.locator('#artboard-width').inputValue(), '10');
    assert.equal(await page.locator('#project-error').isVisible(), false);
    const untrustedSource = changeActive(saved, board => ({ ...board, source: { ...board.source,
      originalSource: '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__projectSourceExecuted=true</script><image href="https://evil.example/source"/></svg>' } }));
    await page.locator('#project-file').setInputFiles({ name: 'opaque-source.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(untrustedSource)) });
    await page.locator('#status').filter({ hasText: 'Project restored' }).waitFor();
    assert.deepEqual(await artwork(page), visible, 'Source XML is preserved as text, not reimported or mounted');
    assert.equal(await page.evaluate(() => '__projectSourceExecuted' in window), false);
    // Artwork the project format cannot store is blocked at import instead of failing later on save.
    const oversized = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>${'x'.repeat(70_000)}</title><rect width="5" height="5"/></svg>`;
    await page.locator('#svg-file').setInputFiles({ name: 'oversized.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(oversized) });
    await page.locator('#import-report').waitFor({ state: 'visible' });
    assert.match(await page.locator('#report-list').textContent() ?? '', /cannot be stored as an editable Rigleaf project.*Exceeds 65536 characters/);
    await page.locator('#close-report').click();
    assert.deepEqual(await artwork(page), visible, 'Blocked import keeps the current document');
    assert.deepEqual(external, []); assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});
