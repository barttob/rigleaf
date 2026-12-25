import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type Locator, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

const menu = (page: Page) => page.locator('.context-menu:popover-open').first();
const item = (page: Page, name: string | RegExp) => menu(page).getByRole('menuitem', { name });
async function openOn(page: Page, target: Locator): Promise<void> {
  await target.click({ button: 'right' });
  await menu(page).waitFor();
}
async function labels(page: Page): Promise<string[]> {
  return menu(page).locator('.context-menu-label').allTextContents();
}

test('right-click menus act on canvas, artwork, layers, bones, keys and artboards through the normal commands', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);

    // Empty canvas offers the start actions; choosing one runs it.
    await openOn(page, page.locator('#stage'));
    assert.ok((await labels(page)).includes('Open example'));
    await item(page, 'Open example').click();
    await page.locator('#status').filter({ hasText: 'Opened example' }).waitFor();
    assert.equal(await page.locator('.context-menu:popover-open').count(), 0, 'menu closes after an action');

    // Text fields keep the browser's own menu.
    await page.locator('#artboard-name').click({ button: 'right' });
    assert.equal(await page.locator('.context-menu:popover-open').count(), 0);

    // The scene that opens has no skeleton of its own; its characters do.
    await page.locator('#artboard-list').selectOption({ label: 'Clock' });
    await page.locator('#mode-setup').click();
    const layers = async () => page.locator('#hierarchy [role="treeitem"]').count();

    // Stage artwork: right-click selects it like a click and offers artwork commands.
    await page.locator('#toggle-skeleton').click(); // bones would cover the artwork under the pointer
    const body = page.locator('#stage path[data-node-id]').nth(4);
    await openOn(page, body);
    assert.ok(await page.locator('#rename-node').count(), 'artwork became selected');
    for (const name of ['Rename', 'Duplicate', 'Delete', 'Group', 'Bring forward', 'Hide', 'Lock', 'Bind rigidly to']) assert.ok((await labels(page)).includes(name), name);
    // Keys typed while the menu is open never reach editor shortcuts.
    const before = await layers();
    await page.keyboard.press('Delete');
    assert.equal(await layers(), before);
    await item(page, 'Duplicate').click();
    await page.locator('#status').filter({ hasText: 'Artwork duplicated' }).waitFor();
    assert.equal(await layers(), before + 1);
    // Undo from the canvas menu.
    await page.locator('#stage').click({ button: 'right', position: { x: 12, y: 12 } }); await menu(page).waitFor();
    await item(page, /^Undo/).click();
    await page.waitForFunction(count => document.querySelectorAll('#hierarchy [role="treeitem"]').length === count, before);

    // Layers panel: per-layer visibility through the menu, keyboard navigation and Escape.
    const row = page.locator('#hierarchy [role="treeitem"][aria-level="3"]').first();
    await openOn(page, row.locator(':scope > .tree-row'));
    await page.keyboard.press('End');
    assert.equal(await page.evaluate(() => document.activeElement?.querySelector('.context-menu-label')?.textContent), 'Fit view');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.context-menu:popover-open').count(), 0);
    await openOn(page, row.locator(':scope > .tree-row'));
    await item(page, 'Hide').click();
    await page.locator('#status').filter({ hasText: 'Layer hidden' }).waitFor();
    await openOn(page, row.locator(':scope > .tree-row'));
    await item(page, 'Show').click();
    await page.locator('#status').filter({ hasText: 'Layer shown' }).waitFor();

    // Rigid binding through the submenu.
    await openOn(page, row.locator(':scope > .tree-row'));
    await item(page, 'Bind rigidly to').hover();
    const sub = page.locator('.context-menu:popover-open').nth(1);
    await sub.waitFor();
    await sub.getByRole('menuitemcheckbox').first().click();
    await page.locator('#status').filter({ hasText: 'Rigid attachment updated' }).waitFor();

    await page.locator('#toggle-skeleton').click();
    // Skeleton list: bone commands.
    await openOn(page, page.locator('#skeleton-tree [role="treeitem"]').nth(1));
    for (const name of ['Rename bone', 'Delete bone and descendants', 'Reset pose', 'Hide skeleton']) assert.ok((await labels(page)).includes(name), name);
    assert.equal(await item(page, 'Delete bone and descendants').isEnabled(), true);
    await page.keyboard.press('Escape');

    // Timeline keys: selection plus easing submenu.
    await page.locator('#mode-animate').click();
    const key = page.locator('#timeline-tracks [data-key]').nth(1);
    await key.scrollIntoViewIfNeeded();
    await openOn(page, key);
    assert.equal(await key.getAttribute('aria-pressed'), 'true');
    for (const name of ['Duplicate keys at playhead', 'Delete keys', 'Easing']) assert.ok((await labels(page)).includes(name), name);
    await item(page, 'Easing').click();
    await page.locator('.context-menu:popover-open').nth(1).getByRole('menuitem', { name: 'Stepped' }).click();
    await page.locator('#status').filter({ hasText: /key/i }).waitFor();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'stepped');

    // Inactive artboard preview: open it from the menu.
    const preview = page.locator('#stage [data-artboard-preview]').first();
    const id = await preview.getAttribute('data-artboard-preview');
    await openOn(page, preview);
    await item(page, 'Open artboard').click();
    await page.waitForFunction(value => (document.getElementById('artboard-list') as HTMLSelectElement).value === value, id);

    // Projects window rows get Open/Delete, inside the modal dialog.
    await page.locator('#autosave-status[data-state="saved"]').waitFor({ timeout: 15000 });
    await page.locator('#projects-button').click();
    const recent = page.locator('#projects-recent .recent-row').first();
    await recent.waitFor();
    await openOn(page, recent);
    assert.deepEqual(await labels(page), ['Return to project', 'Delete…']);
    assert.equal(await item(page, 'Delete…').isDisabled(), true, 'the open project cannot be deleted');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#projects-dialog').getAttribute('open'), '', 'Escape closes only the menu');
    await page.screenshot({ path: '.proof/context-menu.png' });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
