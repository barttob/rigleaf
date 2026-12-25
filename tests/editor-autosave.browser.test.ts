import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import type { ProjectFile } from '../src/project/types.ts';

const simple = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="100"><rect aria-label="Original artwork" x="10" y="10" width="80" height="60" fill="#467fcf"/></svg>';
async function importSimple(page: Page): Promise<void> {
  await page.locator('#svg-file').setInputFiles({ name: 'local.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(simple) });
  await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
}
async function saved(page: Page): Promise<void> {
  await page.locator('#autosave-status[data-state="saved"]').waitFor();
}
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
async function geometry(page: Page): Promise<string[]> {
  return page.locator('#stage [data-weighted] path').evaluateAll(elements => elements.map(element => element.getAttribute('d')!));
}
async function downloadText(page: Page): Promise<string> {
  const pending = page.waitForEvent('download'); await page.locator('#save-project').click();
  const download = await pending, stream = await download.createReadStream();
  assert.ok(stream); const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

test('reload recovers completed rig, binding and clip edits, not an interrupted pose preview', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/weighted-arm.svg', import.meta.url)));
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    await page.locator('#new-root-bone').click(); await draw(page, 60, 140); await draw(page, 140, 220);
    const ids = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!));
    const child = ids[1]!;
    await page.locator('#tool-select').click();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#bind-weighted').click();
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-animate').click();
    await field(page, 'timeline-clip-name', 'Bend'); await page.locator('#timeline-create').click();
    await page.locator('#timeline-settings summary').click();
    await field(page, 'timeline-fps', '30'); await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-key-value', '0'); await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '60'); await field(page, 'timeline-key-value', '60');
    await page.locator('#timeline-insert-key').click(); await field(page, 'timeline-frame', '30');
    await field(page, 'timeline-clip-name', 'Recovery bend'); await page.locator('#timeline-rename').click();
    const animated = await geometry(page); assert.ok(animated.length);
    await saved(page);
    // Recover into Pose, where geometry depends on the retained Pose; Animate would ignore it.
    await page.locator('#mode-pose').click();
    await page.locator('#bone-rotation').fill('15'); await page.locator('#bone-rotation').press('Enter');
    await saved(page);
    const committedPose = await geometry(page);
    assert.notDeepEqual(committedPose, animated);
    await page.locator('#bone-rotation').fill('75');
    assert.notDeepEqual(await geometry(page), committedPose, 'The uncommitted preview visibly changes geometry');
    await page.reload();
    await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    assert.equal(await page.locator('#mode-pose').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await geometry(page), committedPose, 'The committed 15° Pose is recovered; the interrupted 75° preview is not');
    await page.locator('#mode-animate').click();
    assert.deepEqual(await geometry(page), animated, 'The clip and playhead are recovered too');
    assert.equal(await page.locator('#timeline-frame').inputValue(), '30');
    assert.equal(await page.locator('#timeline-clip-name').inputValue(), 'Recovery bend');
    assert.equal(await page.locator('#undo').isDisabled(), true);
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    assert.deepEqual(await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!)), ids);
    await page.locator('#timeline-settings summary').click();
    await field(page, 'timeline-clip-name', 'Temporary rename'); await page.locator('#timeline-rename').click();
    await page.locator('#undo').click(); await saved(page);
    await page.reload(); await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    assert.equal(await page.locator('#timeline-clip-name').inputValue(), 'Recovery bend', 'Undo is itself a completed checkpoint');
    await mkdir('.proof', { recursive: true }); await page.screenshot({ path: '.proof/autosave-recovered.png' });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('aborted IndexedDB write retains the last completed autosave and explicit download still works', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url); await importSimple(page); await saved(page);
    // Fault injection aborts the real browser transaction; it does not fake UI state or a saved result.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(this: IDBObjectStore, value: unknown, key?: IDBValidKey): IDBRequest<IDBValidKey> {
        const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
        this.transaction.abort(); return request;
      };
    });
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#rename-node').fill('Unsaved version'); await page.locator('#rename-node').press('Enter');
    await page.locator('#autosave-status[data-state="error"]').waitFor();
    assert.match(await page.locator('#autosave-error').textContent() ?? '', /failed.*Save project/i);

    await page.locator('#projects-button').click();
    // The in-app confirmation replaces the browser confirm; Cancel keeps the current project.
    page.on('dialog',dialog => assert.fail('unexpected browser dialog: '+dialog.message()));
    await page.locator('#projects-new').click();
    await page.locator('#confirm-dialog[open]').waitFor();
    assert.equal(await page.locator('#confirm-title').textContent(),'Autosave failed');
    assert.match(await page.locator('#confirm-message').textContent() ?? '',/discard the unsaved changes/);
    await page.locator('#confirm-cancel').click();
    await page.locator('#status').filter({ hasText: 'Current project kept open' }).waitFor();
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Unsaved version', exact: true }).count(), 1);
    assert.equal(await page.locator('#save-project').isEnabled(), true);
    const downloaded = JSON.parse(await downloadText(page)) as ProjectFile;
    const board = downloaded.artboards.find(board => board.id === downloaded.activeArtboardId);
    assert.ok(board);
    assert.equal(board.document.scene.root.children[0]!.name, 'Unsaved version');
    await mkdir('.proof', { recursive: true }); await page.screenshot({ path: '.proof/autosave-failed.png' });
    await page.reload(); await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).count(), 1);
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Unsaved version', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('Projects window deletes another local project, keeps the open one, and the deletion survives reload', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url); await importSimple(page); await saved(page);
    await page.locator('#projects-button').click(); await page.locator('#projects-new').click();
    // New project starts with an empty artboard, so the import places artwork into it.
    await page.locator('#svg-file').setInputFiles({ name: 'second.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(simple) });
    await page.locator('#status').filter({ hasText: 'Placed second.svg' }).waitFor(); await saved(page);
    const rows = page.locator('#projects-recent .recent-row');
    const openRows = async () => { await page.locator('#projects-button').click(); await rows.first().waitFor(); };
    await openRows();
    assert.equal(await rows.count(), 2);
    const current = rows.filter({ has: page.locator('[aria-current="true"]') }), other = rows.filter({ hasNot: page.locator('[aria-current="true"]') });
    assert.equal(await current.locator('.recent-delete').isDisabled(), true, 'the open project cannot be deleted');
    // Cancelling the in-app confirmation (Escape or Cancel) keeps the project; no browser dialog is used.
    page.on('dialog', dialog => assert.fail('unexpected browser dialog: ' + dialog.message()));
    await other.locator('.recent-delete').click();
    await page.locator('#confirm-dialog[open]').waitFor();
    assert.match(await page.locator('#confirm-message').textContent() ?? '', /cannot be undone/);
    await page.keyboard.press('Escape');
    await page.locator('#confirm-dialog:not([open])').waitFor({ state: 'attached' });
    assert.equal(await rows.count(), 2);
    assert.equal(await page.locator('#projects-dialog').getAttribute('open'), '', 'the Projects window stays open');
    await other.locator('.recent-delete').click();
    await page.locator('#confirm-cancel').click();
    assert.equal(await rows.count(), 2);
    await other.locator('.recent-delete').click();
    await page.locator('#confirm-accept').click();
    await page.locator('#status').filter({ hasText: 'Deleted local project' }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#projects-recent .recent-row').length === 1);
    assert.equal(await current.count(), 1);
    await page.keyboard.press('Escape');
    // The open project still recovers and the deleted one stays gone after reload.
    await page.reload(); await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    await openRows();
    assert.equal(await rows.count(), 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('stale tab cannot overwrite newer edits, even when only changing the view', async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    context.setDefaultTimeout(5000);
    const first = await context.newPage(),stale = await context.newPage();
    await first.goto(server.url); await importSimple(first); await saved(first);
    await stale.goto(server.url); await stale.locator('#status').filter({hasText:'Recovered local autosave'}).waitFor();
    await field(first,'artboard-name','Newer edit'); await saved(first);
    await stale.locator('#zoom-in').click();
    await stale.locator('#autosave-error').filter({hasText:'another tab'}).waitFor();
    assert.equal(await stale.locator('#autosave-status').textContent(),'Changed in another tab');
    assert.equal(JSON.parse(await downloadText(stale)).artboards[0].name,'local');
    await stale.reload(); await stale.locator('#status').filter({hasText:'Recovered local autosave'}).waitFor();
    assert.equal(await stale.locator('#artboard-name').inputValue(),'Newer edit');
  } finally { await browser.close(); await server.close(); }
});

test('a tab that only looks around never blocks another; a real conflict can be kept or warns before leaving', async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    context.setDefaultTimeout(5000);
    const first = await context.newPage(),second = await context.newPage();
    const dialogs: string[] = [];
    first.on('dialog',dialog => { dialogs.push(dialog.type()); void dialog.dismiss(); });
    await first.goto(server.url); await importSimple(first); await saved(first);
    await second.goto(server.url); await second.locator('#status').filter({hasText:'Recovered local autosave'}).waitFor();
    // Looking around in either tab, repeatedly, leaves both able to save.
    for (const page of [second,first,second]) {
      await page.locator('#zoom-in').click(); await page.locator('#autosave-status[data-state="pending"]').waitFor(); await saved(page);
    }
    await field(first,'artboard-name','Edited first'); await saved(first);
    assert.equal(await first.locator('#autosave-error').isVisible(),false);

    // The second tab now edits an outdated copy: nothing is overwritten, and leaving asks first.
    await field(second,'artboard-name','Edited second');
    await second.locator('#autosave-keep').waitFor();
    second.on('dialog',dialog => { dialogs.push(dialog.type()); void dialog.dismiss(); });
    await second.evaluate(() => { setTimeout(() => location.reload()); });
    await second.waitForTimeout(400);
    assert.deepEqual(dialogs,['beforeunload']);
    assert.equal(await second.locator('#artboard-name').inputValue(),'Edited second');
    // A downloaded copy is safe, so leaving no longer asks; a newer edit is not.
    await downloadText(second);
    assert.equal(await second.evaluate(() => window.dispatchEvent(new Event('beforeunload',{cancelable:true}))),true);
    await field(second,'artboard-name','Edited again');
    assert.equal(await second.evaluate(() => window.dispatchEvent(new Event('beforeunload',{cancelable:true}))),false);
    await second.locator('#autosave-keep').click(); await saved(second);
    assert.equal(await second.locator('#document-name').inputValue(),'local copy');
    assert.equal(await second.locator('#autosave-error').isVisible(),false);
    await field(first,'artboard-name','First continues'); await saved(first);
    await second.locator('#projects-button').click();
    await second.waitForFunction(() => document.querySelectorAll('#projects-recent .recent-row').length === 2);
  } finally { await browser.close(); await server.close(); }
});

test('each tab reopens its own project on reload; a new tab, or one whose project is gone, opens the latest', async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    context.setDefaultTimeout(5000);
    const recovered = (page: Page) => page.locator('#status').filter({hasText:'Recovered local autosave'}).waitFor();
    const board = (page: Page) => page.locator('#artboard-name').inputValue();
    const first = await context.newPage(),second = await context.newPage();
    await first.goto(server.url); await importSimple(first); await saved(first);
    await second.goto(server.url); await recovered(second);
    await second.locator('#projects-button').click(); await second.locator('#projects-new').click();
    await second.locator('#status').filter({hasText:'New project'}).waitFor();
    await field(second,'artboard-name','Second project'); await saved(second);
    await field(first,'artboard-name','First project'); await saved(first);
    await second.reload(); await recovered(second);
    assert.equal(await board(second),'Second project');
    // Reloading again without an edit in between still finds it.
    await second.reload(); await recovered(second);
    assert.equal(await board(second),'Second project');
    await first.reload(); await recovered(first);
    assert.equal(await board(first),'First project');
    const third = await context.newPage(); await third.goto(server.url); await recovered(third);
    assert.equal(await board(third),'First project','A new tab opens the most recently saved project');
    await first.locator('#projects-button').click();
    await first.locator('#projects-recent .recent-row').filter({hasNotText:'Open now'}).getByRole('button',{name:/^Delete/}).click();
    await first.getByRole('button',{name:'Delete project',exact:true}).click();
    await first.locator('#status').filter({hasText:'Deleted local project'}).waitFor();
    await second.reload(); await recovered(second);
    assert.equal(await board(second),'First project');
  } finally { await browser.close(); await server.close(); }
});

test('cached page resume keeps editing, project rename, backup and independent duplication working', async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(5000);
    await page.goto(server.url); await importSimple(page); await saved(page);
    // Exercise the browser lifecycle even when automation disables the back-forward cache.
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
      window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
    });
    const name = page.locator('#document-name');
    await name.fill('Character A');
    const download = page.waitForEvent('download');
    await name.press('ControlOrMeta+s');
    assert.equal((await download).suggestedFilename(),'Character A.rigleaf.json');
    await page.locator('#undo').click(); assert.equal(await name.inputValue(),'local');
    await page.locator('#redo').click();
    await page.locator('#projects-button').click();
    await page.locator('.recent-project strong').filter({hasText:'Character A'}).waitFor();
    await page.locator('#projects-duplicate').click();
    await page.locator('#status').filter({hasText:'independent copy'}).waitFor();
    assert.equal(await name.inputValue(),'Character A copy');
    await field(page,'artboard-name','Copy only'); await saved(page);
    await page.locator('#projects-button').click();
    await page.locator('.recent-project:not([aria-current])').filter({hasText:'Character A'}).click();
    await page.locator('#status').filter({hasText:'Opened recent project'}).waitFor();
    assert.equal(await page.locator('#artboard-name').inputValue(),'local');
    await page.locator('#mode-animate').click();
    await page.locator('#timeline-collapse').click();
    assert.equal(await page.locator('#timeline-clip').isVisible(),false);
    assert.equal(await page.locator('#timeline-play').isVisible(),true);
    await page.locator('#timeline-collapse').click();
    assert.equal(await page.locator('#timeline-clip').isVisible(),true);
  } finally { await browser.close(); await server.close(); }
});

test('denied IndexedDB access shows a clear error without disabling editing or project download', { timeout: 15000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Storage access denied', 'SecurityError'); } }));
    await page.goto(server.url);
    await page.locator('#autosave-status[data-state="error"]').waitFor();
    assert.match(await page.locator('#autosave-error').textContent() ?? '', /denied|unavailable/i);
    await importSimple(page); await page.locator('#autosave-status[data-state="error"]').waitFor();
    const project = JSON.parse(await downloadText(page)) as ProjectFile;
    const board = project.artboards.find(board => board.id === project.activeArtboardId);
    assert.ok(board);
    assert.equal(board.source.originalSource, simple);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('projects window starts a new project and reopens a recent one, also after reload', { timeout: 20000 }, async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#projects-button').click();
    await page.locator('#projects-recent').getByText('No recent projects yet').waitFor();
    await page.locator('#close-projects').click();
    await importSimple(page); await saved(page);
    const recent = page.locator('#projects-recent .recent-project');
    await page.locator('#projects-button').click();
    await recent.filter({ hasText: 'local' }).filter({ hasText: 'Open now' }).waitFor();
    await page.locator('#projects-new').click();
    await page.locator('#status').filter({ hasText: 'New project' }).waitFor();
    assert.equal(await page.locator('#projects-dialog').evaluate(dialog => (dialog as HTMLDialogElement).open), false);
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).count(), 0, 'New project starts empty');
    assert.equal(await page.locator('#undo').isDisabled(), true, 'New project starts with fresh history');
    await field(page, 'artboard-name', 'Second board'); await saved(page);
    await page.reload();
    await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    await page.locator('#projects-button').click();
    await recent.nth(1).waitFor();
    assert.equal(await recent.count(), 2, 'Both projects stay listed after reload');
    await recent.filter({ hasText: 'Open now' }).waitFor();
    await recent.filter({ hasText: 'local' }).click();
    await page.locator('#status').filter({ hasText: 'Opened recent project · local' }).waitFor();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Original artwork', exact: true }).waitFor();
    await saved(page);
    await page.locator('#projects-button').click();
    await recent.nth(1).waitFor();
    assert.match(await recent.first().innerText(), /local[\s\S]*Open now/, 'The reopened project moves to the top and is marked open');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
