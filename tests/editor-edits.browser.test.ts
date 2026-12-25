import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

type Matrix = {a: number; b: number; c: number; d: number; e: number; f: number};

const artwork = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220" viewBox="0 0 320 220">
  <title>Editable nested artwork</title>
  <defs><clipPath id="source-clip"><rect width="40" height="30"/></clipPath></defs>
  <g id="assembly" transform="translate(65 55) rotate(15) scale(1.2 .8)">
    <rect id="left" width="40" height="30" fill="#287fc4" clip-path="url(#source-clip)"/>
    <rect id="middle" x="55" width="35" height="30" fill="#e17635"/>
    <rect id="right" x="105" width="30" height="30" fill="#49a56a"/>
  </g>
  <rect id="independent" x="240" y="160" width="30" height="25" fill="#a653a2"/>
</svg>`;

async function withEditor(run: (page: Page) => Promise<void>): Promise<void> {
  const server = await startEditorServer(0);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
    const page = await browser.newPage({viewport: {width: 1600, height: 1000}, deviceScaleFactor: 1});
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/editor/', server.url).href);
    await run(page);
    assert.deepEqual(errors, [], 'Artwork editing produces no uncaught browser errors');
  } finally {
    try {
      await browser?.close();
    } finally {
      await server.close();
    }
  }
}

async function expand(page: Page): Promise<void> {
  const buttons = page.locator('#hierarchy').getByRole('button', {name: /^Expand /});
  for (let depth = 0; await buttons.count(); depth++) {
    assert.ok(depth < 40, 'The imported hierarchy is finite');
    await buttons.first().click();
  }
}

async function importArtwork(page: Page): Promise<void> {
  await page.locator('#svg-file').setInputFiles({
    name: 'editable.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(artwork),
  });
  await page.getByRole('treeitem', {name: 'Editable nested artwork', exact: true}).waitFor();
  await expand(page);
  assert.equal(await page.locator('#import-report').isVisible(), false);
}

function row(page: Page, name: string) {
  return page.locator('#hierarchy').getByRole('treeitem', {name, exact: true});
}

async function idOf(page: Page, name: string): Promise<string> {
  const id = await row(page, name).getAttribute('data-node-id');
  assert.ok(id);
  return id;
}

function node(page: Page, id: string) {
  return page.locator(`#stage [data-node-id="${id}"]`);
}

async function selection(page: Page): Promise<string[]> {
  return page.locator('#hierarchy [role="treeitem"][aria-selected="true"]').evaluateAll(elements =>
    elements.map(element => element.getAttribute('data-node-id')!));
}

async function singleSelection(page: Page): Promise<string> {
  const ids = await selection(page);
  assert.equal(ids.length, 1);
  return ids[0]!;
}

async function matrix(page: Page, id: string): Promise<Matrix> {
  return node(page, id).evaluate(element => {
    const camera = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    const cameraMatrix = camera.getScreenCTM();
    const nodeMatrix = (element as SVGGraphicsElement).getScreenCTM();
    if (!cameraMatrix || !nodeMatrix) throw new Error('Artwork has no rendered coordinate mapping');
    const result = cameraMatrix.inverse().multiply(nodeMatrix);
    return {a: result.a, b: result.b, c: result.c, d: result.d, e: result.e, f: result.f};
  });
}

function near(actual: number, expected: number, message: string): void {
  assert.ok(Math.abs(actual - expected) < 0.02, `${message}: ${actual} != ${expected}`);
}

function sameMatrix(actual: Matrix, expected: Matrix): void {
  for (const key of ['a', 'b', 'c', 'd', 'e', 'f'] as const) near(actual[key], expected[key], `World matrix ${key}`);
}

async function screenPoint(page: Page, x: number, y: number): Promise<{x: number; y: number}> {
  return page.locator('#stage-camera').evaluate((element, point) => {
    const transform = (element as SVGGraphicsElement).getScreenCTM();
    if (!transform) throw new Error('Camera is not rendered');
    const result = new DOMPoint(point.x, point.y).matrixTransform(transform);
    return {x: result.x, y: result.y};
  }, {x, y});
}

async function bounds(page: Page, id: string) {
  const result = await node(page, id).boundingBox();
  assert.ok(result && result.width > 0 && result.height > 0);
  return result;
}

async function drag(page: Page, id: string, dx: number, dy: number, cancel = false): Promise<void> {
  const shape = await bounds(page, id);
  const origin = await screenPoint(page, 0, 0);
  const delta = await screenPoint(page, dx, dy);
  const x = shape.x + shape.width / 2, y = shape.y + shape.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + delta.x - origin.x, y + delta.y - origin.y, {steps: 6});
  if (cancel) await page.keyboard.press('Escape');
  await page.mouse.up();
}

async function undo(page: Page): Promise<void> {
  assert.equal(await page.locator('#undo').isEnabled(), true);
  await page.locator('#undo').click();
}

async function redo(page: Page): Promise<void> {
  assert.equal(await page.locator('#redo').isEnabled(), true);
  await page.locator('#redo').click();
}

async function siblings(page: Page, id: string): Promise<string[]> {
  return node(page, id).evaluate(element => [...element.parentElement!.children]
    .map(child => child.getAttribute('data-node-id')).filter((id): id is string => !!id));
}

test('nested imported artwork fields preview real transforms and commit one reversible edit', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/nested-hole.svg', import.meta.url)));
    await row(page, 'Filled contour with a hole under nested transforms').waitFor();
    await expand(page);
    const rows = page.locator('#hierarchy [role="treeitem"]');
    const group = rows.nth(2);
    const groupId = await group.getAttribute('data-node-id');
    assert.ok(groupId);
    const pathId = await idOf(page, 'path');
    await group.locator(':scope > .tree-row').click();
    const initial = await matrix(page, pathId);
    const sourcePath = await node(page, pathId).getAttribute('d');
    const camera = await page.locator('#stage-camera').getAttribute('transform');
    const x = page.locator('#edit-x');
    const initialX = Number(await x.inputValue());
    await x.focus();
    for (const offset of [4, 9, 18]) {
      await x.fill(String(initialX + offset));
      assert.equal(await x.evaluate(element => document.activeElement === element), true, 'Live previews retain input focus');
      sameMatrix(await matrix(page, pathId), {...initial, e: initial.e + offset});
    }
    await x.press('Enter');
    const translated = await matrix(page, pathId);
    assert.equal(await page.locator('#stage-camera').getAttribute('transform'), camera, 'Edits do not reset the viewport');
    await undo(page);
    sameMatrix(await matrix(page, pathId), initial);
    assert.equal(await singleSelection(page), groupId, 'Undo restores the edited group selection');
    assert.equal(await page.locator('#undo').isEnabled(), false, 'A continuous field edit creates exactly one history entry');
    await redo(page);
    sameMatrix(await matrix(page, pathId), translated);
    await undo(page);

    const y = page.locator('#edit-y');
    const initialY = Number(await y.inputValue());
    await y.fill(String(initialY + 13));
    sameMatrix(await matrix(page, pathId), {...initial, f: initial.f + 13});
    await y.press('Escape');
    sameMatrix(await matrix(page, pathId), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'Escape rolls back the preview');
    assert.equal(await page.locator('#redo').isEnabled(), true, 'Cancelled previews preserve redo');
    await redo(page);
    sameMatrix(await matrix(page, pathId), translated);

    await page.locator('#edit-rotation').fill('90');
    await page.locator('#edit-rotation').press('Enter');
    const rotated = await matrix(page, pathId);
    near(rotated.a, -translated.b, 'Rotation acts in artboard X');
    near(rotated.b, translated.a, 'Rotation acts in artboard Y');
    near(rotated.c, -translated.d, 'Rotation preserves the transformed nested basis');
    near(rotated.d, translated.c, 'Rotation preserves the transformed nested basis');
    await undo(page);
    sameMatrix(await matrix(page, pathId), translated);
    await page.locator('#edit-scale-x').fill('150');
    await page.locator('#edit-scale-x').press('Enter');
    const scaledX = await matrix(page, pathId);
    near(scaledX.a, translated.a * 1.5, 'Inspector X scale is independent');
    near(scaledX.c, translated.c * 1.5, 'Inspector X scale affects both local basis vectors');
    near(scaledX.b, translated.b, 'Inspector X scale leaves artboard Y unchanged');
    near(scaledX.d, translated.d, 'Inspector X scale leaves artboard Y unchanged');
    await page.locator('#edit-scale-y').fill('70');
    await page.locator('#edit-scale-y').press('Enter');
    const scaledY = await matrix(page, pathId);
    near(scaledY.a, scaledX.a, 'Inspector Y scale leaves artboard X unchanged');
    near(scaledY.c, scaledX.c, 'Inspector Y scale leaves artboard X unchanged');
    near(scaledY.b, scaledX.b * 0.7, 'Inspector Y scale is independent');
    near(scaledY.d, scaledX.d * 0.7, 'Inspector Y scale is independent');
    await undo(page);
    await undo(page);
    sameMatrix(await matrix(page, pathId), translated);
    assert.equal(await node(page, pathId).getAttribute('d'), sourcePath, 'Transforms retain the imported path geometry');
  });
});

test('vertical numeric drags preview once, support precision, and cancel without losing redo', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await importArtwork(page);
    const id = await idOf(page, 'left');
    await row(page, 'left').locator(':scope > .tree-row').click();
    const initial = await matrix(page, id);
    const scrub = async (precise = false, cancel = false): Promise<void> => {
      await page.locator('#edit-x').scrollIntoViewIfNeeded();
      const box = await page.locator('#edit-x').boundingBox();
      assert.ok(box);
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (precise) await page.keyboard.down('Shift');
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x, y - 30, {steps: 6});
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
      if (precise) await page.keyboard.up('Shift');
    };
    await scrub();
    const normal = await matrix(page, id);
    assert.ok(normal.e > initial.e, 'Dragging up moves the artwork right');
    await undo(page);
    sameMatrix(await matrix(page, id), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'A numeric drag is exactly one history entry');
    await scrub(false, true);
    sameMatrix(await matrix(page, id), initial);
    assert.equal(await page.locator('#redo').isEnabled(), true, 'Cancellation preserves redo');
    await scrub(true);
    const precise = await matrix(page, id);
    assert.ok(precise.e > initial.e && precise.e - initial.e < normal.e - initial.e, 'Shift reduces the drag increment');
    await undo(page);
    sameMatrix(await matrix(page, id), initial);
  });
});

test('multi-selection drives ordering, grouping, safe rename, subtree duplication, deletion and ungrouping', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await importArtwork(page);
    assert.equal(await page.locator('#hierarchy').getAttribute('aria-multiselectable'), 'true');
    const left = await idOf(page, 'left'), middle = await idOf(page, 'middle'), right = await idOf(page, 'right');
    await row(page, 'middle').click();
    assert.deepEqual(await siblings(page, middle), [left, middle, right]);
    await page.locator('#bring-forward').click();
    assert.deepEqual(await siblings(page, middle), [left, right, middle]);
    await page.locator('#send-backward').click();
    assert.deepEqual(await siblings(page, middle), [left, middle, right]);
    await undo(page);
    assert.deepEqual(await siblings(page, middle), [left, right, middle]);
    await redo(page);
    assert.deepEqual(await siblings(page, middle), [left, middle, right]);

    await row(page, 'left').click();
    await row(page, 'middle').click({modifiers: ['Control']});
    assert.deepEqual(new Set(await selection(page)), new Set([left, middle]));
    assert.equal((await page.locator('#selection-name').innerText()).trim(), '2 layers selected');
    await row(page, 'middle').click({modifiers: ['Shift']});
    assert.deepEqual(await selection(page), [left], 'Additive clicks toggle membership');
    await row(page, 'middle').click({modifiers: ['Shift']});
    const multiLeft = await matrix(page, left), multiMiddle = await matrix(page, middle), multiRight = await matrix(page, right);
    const outline = await page.locator('#selection-outline').boundingBox();
    assert.ok(outline);
    for (const id of [left, middle]) {
      const shape = await bounds(page, id);
      assert.ok(outline.x <= shape.x && outline.y <= shape.y &&
        outline.x + outline.width >= shape.x + shape.width &&
        outline.y + outline.height >= shape.y + shape.height, 'The multi-selection outline encloses every selected layer');
    }
    const unionX = Number(await page.locator('#edit-x').inputValue());
    await page.locator('#edit-x').fill(String(unionX + 6));
    await page.locator('#edit-x').press('Enter');
    sameMatrix(await matrix(page, left), {...multiLeft, e: multiLeft.e + 6});
    sameMatrix(await matrix(page, middle), {...multiMiddle, e: multiMiddle.e + 6});
    sameMatrix(await matrix(page, right), multiRight);
    await undo(page);
    sameMatrix(await matrix(page, left), multiLeft);
    sameMatrix(await matrix(page, middle), multiMiddle);
    assert.deepEqual(new Set(await selection(page)), new Set([left, middle]));
    const leftWorld = await matrix(page, left), middleWorld = await matrix(page, middle);
    await page.locator('#group').click();
    const group = await singleSelection(page);
    assert.ok(![left, middle, right].includes(group));
    assert.deepEqual(await siblings(page, left), [left, middle]);
    assert.deepEqual(await siblings(page, group), [group, right]);
    sameMatrix(await matrix(page, left), leftWorld);
    sameMatrix(await matrix(page, middle), middleWorld);
    await undo(page);
    assert.deepEqual(new Set(await selection(page)), new Set([left, middle]), 'Undo restores multi-selection');
    assert.deepEqual(await siblings(page, left), [left, middle, right]);
    await redo(page);
    assert.equal(await singleSelection(page), group);

    const safeName = '<img src=x onerror=alert(1)> & artwork';
    await page.locator('#rename-node').fill(safeName);
    await page.locator('#rename-node').press('Enter');
    assert.equal((await page.locator('#selection-name').innerText()).trim(), safeName);
    assert.equal(await row(page, safeName).getAttribute('data-node-id'), group);
    assert.equal(await page.locator('#hierarchy img, #inspector-panel img, #hierarchy [onerror]').count(), 0, 'Names are text, never mounted markup');
    await undo(page);
    assert.notEqual((await page.locator('#selection-name').innerText()).trim(), safeName);
    await redo(page);
    assert.equal((await page.locator('#selection-name').innerText()).trim(), safeName);

    const clipIds = await page.locator('#stage > defs clipPath').evaluateAll(elements => elements.map(element => element.id));
    const originalClip = await node(page, left).getAttribute('clip-path');
    await page.locator('#duplicate').click();
    const duplicate = await singleSelection(page);
    assert.notEqual(duplicate, group);
    const clonedIds = await node(page, duplicate).locator('[data-node-id]').evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-node-id')!));
    assert.equal(clonedIds.length, 2);
    assert.ok(clonedIds.every(id => ![left, middle, right, group].includes(id)), 'Every cloned descendant gets a fresh ID');
    for (const [index, original] of [left, middle].entries()) {
      sameMatrix(await matrix(page, clonedIds[index]!), await matrix(page, original));
      assert.equal(await node(page, clonedIds[index]!).getAttribute('d'), await node(page, original).getAttribute('d'));
    }
    assert.equal(await node(page, clonedIds[0]!).getAttribute('clip-path'), originalClip, 'Clones retain their shared local clip');
    assert.deepEqual(await page.locator('#stage > defs clipPath').evaluateAll(elements => elements.map(element => element.id)), clipIds);
    await undo(page);
    assert.equal(await node(page, duplicate).count(), 0);
    assert.equal(await singleSelection(page), group);
    await redo(page);
    assert.equal(await singleSelection(page), duplicate);
    await page.locator('#delete').click();
    assert.equal(await node(page, duplicate).count(), 0);
    assert.equal(await node(page, group).count(), 1, 'Deleting a duplicate leaves the original subtree intact');
    await undo(page);
    assert.equal(await singleSelection(page), duplicate);
    const beforeUngroup = await Promise.all(clonedIds.map(id => matrix(page, id)));
    await page.locator('#ungroup').click();
    assert.equal(await node(page, duplicate).count(), 0);
    assert.deepEqual(new Set(await selection(page)), new Set(clonedIds));
    for (const [index, id] of clonedIds.entries()) sameMatrix(await matrix(page, id), beforeUngroup[index]!);
    await undo(page);
    assert.equal(await singleSelection(page), duplicate);
    await redo(page);
    assert.deepEqual(new Set(await selection(page)), new Set(clonedIds));
    assert.equal(await page.locator('#stage [id="source-clip"], #stage [id="assembly"], #stage [id="left"]').count(), 0);

    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/stroked-arm.svg', import.meta.url)));
    await row(page, 'Rest arm with two connected bones').waitFor();
    assert.equal(await page.locator('#undo').isEnabled(), true, 'An appended import is undoable without deleting the prior board');
    await undo(page);
    assert.deepEqual(new Set(await selection(page)), new Set(clonedIds));
    for (const id of clonedIds) assert.equal(await node(page, id).count(), 1);
    await redo(page);
    await row(page, 'Rest arm with two connected bones').waitFor();
  });
});

test('real drag and handles are single history gestures; pan, cancellation, visibility and locks protect artwork', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await importArtwork(page);
    const assembly = await idOf(page, 'assembly'), left = await idOf(page, 'left'), middle = await idOf(page, 'middle');
    const independent = await idOf(page, 'independent');
    const initial = await matrix(page, left), other = await matrix(page, middle), untouched = await matrix(page, independent);
    await row(page, 'assembly').locator(':scope > .tree-row').click();
    const camera = await page.locator('#stage-camera').getAttribute('transform');
    await page.locator('#tool-pan').click();
    await drag(page, left, 20, 10);
    assert.notEqual(await page.locator('#stage-camera').getAttribute('transform'), camera);
    sameMatrix(await matrix(page, left), initial);
    assert.equal(await singleSelection(page), assembly);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'Panning creates no artwork history');
    await page.locator('#zoom-fit').click();
    await page.locator('#tool-select').click();

    await drag(page, left, 17, 11);
    assert.equal(await singleSelection(page), assembly, 'Dragging a selected group descendant retains group selection');
    sameMatrix(await matrix(page, left), {...initial, e: initial.e + 17, f: initial.f + 11});
    sameMatrix(await matrix(page, middle), {...other, e: other.e + 17, f: other.f + 11});
    sameMatrix(await matrix(page, independent), untouched);
    await undo(page);
    sameMatrix(await matrix(page, left), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'All pointer previews form one undo entry');
    await redo(page);
    sameMatrix(await matrix(page, left), {...initial, e: initial.e + 17, f: initial.f + 11});
    await undo(page);
    await drag(page, left, 10, 4, true);
    sameMatrix(await matrix(page, left), initial);
    assert.equal(await singleSelection(page), assembly, 'Escape cancels the gesture without clearing selection');
    assert.equal(await page.locator('#undo').isEnabled(), false);
    assert.equal(await page.locator('#redo').isEnabled(), true, 'Cancelled drag preserves redo');

    await page.locator('#tool-rotate').click();
    const rotateHandle = page.locator('#stage circle[data-transform-handle="rotate"]');
    const rotateBox = await rotateHandle.boundingBox();
    assert.ok(rotateBox);
    const groupBounds = await bounds(page, assembly);
    const pivot = {x: groupBounds.x + groupBounds.width / 2, y: groupBounds.y + groupBounds.height / 2};
    const start = {x: rotateBox.x + rotateBox.width / 2, y: rotateBox.y + rotateBox.height / 2};
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(pivot.x - (start.y - pivot.y), pivot.y + (start.x - pivot.x), {steps: 6});
    await page.mouse.up();
    const rotated = await matrix(page, left);
    near(rotated.a, -initial.b, 'The real rotate handle rotates the artboard-space basis');
    near(rotated.b, initial.a, 'The real rotate handle rotates the artboard-space basis');
    near(rotated.c, -initial.d, 'The real rotate handle rotates both basis vectors');
    near(rotated.d, initial.c, 'The real rotate handle rotates both basis vectors');
    await undo(page);
    sameMatrix(await matrix(page, left), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false);

    await page.locator('#tool-scale').click();
    const scaleBox = await page.locator('#stage rect[data-transform-handle="scale"]').first().boundingBox();
    assert.ok(scaleBox);
    const scaleStart = {x: scaleBox.x + scaleBox.width / 2, y: scaleBox.y + scaleBox.height / 2};
    await page.mouse.move(scaleStart.x, scaleStart.y);
    await page.mouse.down();
    await page.mouse.move(pivot.x + (scaleStart.x - pivot.x) * 1.4, pivot.y + (scaleStart.y - pivot.y) * 1.4, {steps: 6});
    await page.mouse.up();
    const scaled = await matrix(page, left);
    for (const key of ['a', 'b', 'c', 'd'] as const) near(scaled[key], initial[key] * 1.4, 'The real scale handle scales uniformly');
    await undo(page);
    sameMatrix(await matrix(page, left), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false);
    await page.locator('#tool-select').click();

    await row(page, 'left').click();
    const beforeHide = await bounds(page, left);
    await row(page, 'left').getByRole('button', {name: 'Hide left', exact: true}).click();
    assert.equal(await node(page, left).isVisible(), false);
    assert.equal(await page.locator('#edit-x').isDisabled(), true);
    await page.mouse.click(beforeHide.x + beforeHide.width / 2, beforeHide.y + beforeHide.height / 2);
    assert.ok(!(await selection(page)).includes(left), 'Hidden artwork cannot be selected by stage hits');
    await undo(page);
    assert.equal(await node(page, left).isVisible(), true, 'Visibility changes are undoable');
    await redo(page);
    assert.equal(await node(page, left).isVisible(), false);
    await row(page, 'left').getByRole('button', {name: 'Show left', exact: true}).click();
    assert.equal(await node(page, left).isVisible(), true);
    await row(page, 'left').click();
    await row(page, 'left').getByRole('button', {name: 'Lock left', exact: true}).click();
    assert.equal(await page.locator('#edit-x').isDisabled(), true);
    assert.equal(await page.locator('#rename-node').isDisabled(), true);
    await undo(page);
    assert.equal(await page.locator('#edit-x').isEnabled(), true, 'Lock changes are undoable');
    await redo(page);
    assert.equal(await page.locator('#edit-x').isDisabled(), true);
    const locked = await matrix(page, left);
    const hit = await bounds(page, left);
    await page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2);
    assert.ok(!(await selection(page)).includes(left), 'Locked artwork cannot be selected by stage hits');
    await row(page, 'assembly').locator(':scope > .tree-row').click();
    const historyTitle = await page.locator('#undo').getAttribute('title');
    await drag(page, middle, 10, 5);
    sameMatrix(await matrix(page, left), locked);
    sameMatrix(await matrix(page, middle), other);
    assert.equal(await page.locator('#undo').getAttribute('title'), historyTitle, 'A locked descendant rejects the entire group drag');
    await row(page, 'left').getByRole('button', {name: 'Hide left', exact: true}).click();
    await row(page, 'left').getByRole('button', {name: 'Show left', exact: true}).click();
    await row(page, 'left').getByRole('button', {name: 'Unlock left', exact: true}).click();
    await row(page, 'left').click();
    assert.equal(await page.locator('#edit-x').isEnabled(), true, 'Visibility and locking management remain recoverable');
    await row(page, 'assembly').getByRole('button', {name: 'Lock assembly', exact: true}).click();
    await row(page, 'left').click();
    assert.equal(await page.locator('#edit-x').isDisabled(), true, 'Ancestor locks are effective in the inspector');
    await row(page, 'assembly').getByRole('button', {name: 'Unlock assembly', exact: true}).click();
    await row(page, 'assembly').getByRole('button', {name: 'Hide assembly', exact: true}).click();
    assert.equal(await node(page, left).isVisible(), false, 'Ancestor visibility affects rendered descendants');
    await row(page, 'assembly').getByRole('button', {name: 'Show assembly', exact: true}).click();
    await row(page, 'left').click();
    sameMatrix(await matrix(page, left), initial);
    await page.locator('#stage').focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');
    sameMatrix(await matrix(page, left), {...initial, e: initial.e + 1, f: initial.f + 10});
    await undo(page);
    await undo(page);
    sameMatrix(await matrix(page, left), initial);
  });
});

test('retyped fields, focused buttons, locked children and the error dialog cause no unintended edits', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await importArtwork(page);
    const middle = await idOf(page, 'middle');
    await row(page, 'middle').locator(':scope > .tree-row').click();
    const initial = await matrix(page, middle);
    const x = page.locator('#edit-x');
    await x.fill(await x.inputValue()); await x.press('Enter');
    sameMatrix(await matrix(page, middle), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'Retyping the displayed coordinate records no edit');
    await page.locator('#duplicate').focus(); await page.keyboard.press('ArrowDown');
    sameMatrix(await matrix(page, middle), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'Arrows on a focused toolbar button do not nudge artwork');
    await page.locator('#stage').focus();
    for (let index = 0; index < 3; index++) await page.keyboard.down('ArrowRight');
    await page.keyboard.up('ArrowRight');
    sameMatrix(await matrix(page, middle), {...initial, e: initial.e + 3});
    await undo(page);
    sameMatrix(await matrix(page, middle), initial);
    assert.equal(await page.locator('#undo').isEnabled(), false, 'A held arrow key (auto-repeat) is one history entry');
    await row(page, 'middle').getByRole('button', {name: 'Lock middle', exact: true}).click();
    await row(page, 'assembly').locator(':scope > .tree-row').click();
    assert.equal(await page.locator('#edit-x').isDisabled(), true, 'A locked child still protects group transforms');
    await page.locator('#rename-node').fill('Renamed assembly'); await page.locator('#rename-node').press('Enter');
    await row(page, 'Renamed assembly').waitFor();
    await row(page, 'independent').locator(':scope > .tree-row').click();
    await page.locator('#project-file').setInputFiles({name: 'bad.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from('{}')});
    await page.locator('#project-error').waitFor({state: 'visible'});
    await page.keyboard.press('Delete');
    await page.locator('#close-project-error').click();
    assert.equal(await row(page, 'independent').count(), 1, 'Delete behind the project-error dialog does not delete artwork');
  });
});

test('Ctrl/Cmd shortcuts duplicate, group, ungroup, reorder, undo and redo through real key presses', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await importArtwork(page);
    const stageNodes = () => page.locator('#stage [data-node-id]').count();
    const parentOf = (id: string) => node(page, id).evaluate(element => element.parentElement!.getAttribute('data-node-id'));
    const independent = await idOf(page, 'independent');
    await row(page, 'independent').locator(':scope > .tree-row').click();
    const count = await stageNodes();
    await page.keyboard.press('Control+d');
    assert.equal(await stageNodes(), count + 1, 'Ctrl+D duplicates');
    assert.notEqual(await singleSelection(page), independent, 'The duplicate is selected');
    for (const [keys, expected] of [['Control+z', count], ['Control+Shift+z', count + 1], ['Meta+z', count], ['Control+y', count + 1], ['Control+z', count]] as const) {
      await page.keyboard.press(keys);
      assert.equal(await stageNodes(), expected, keys);
    }
    const middle = await idOf(page, 'middle'), right = await idOf(page, 'right');
    const assembly = await parentOf(middle);
    await row(page, 'middle').locator(':scope > .tree-row').click();
    await row(page, 'right').locator(':scope > .tree-row').click({modifiers: ['Control']});
    assert.deepEqual((await selection(page)).sort(), [middle, right].sort());
    await page.keyboard.press('Control+g');
    assert.equal(await stageNodes(), count + 1, 'Ctrl+G adds one group');
    const group = await parentOf(middle);
    assert.notEqual(group, assembly);
    assert.equal(await parentOf(right), group, 'Both siblings move into the new group');
    await page.keyboard.press('Control+Shift+g');
    assert.equal(await stageNodes(), count, 'Ctrl+Shift+G ungroups');
    assert.equal(await parentOf(middle), assembly);
    const left = await idOf(page, 'left');
    await row(page, 'left').locator(':scope > .tree-row').click();
    const before = await siblings(page, left);
    await page.keyboard.press('Control+BracketRight');
    assert.equal((await siblings(page, left)).indexOf(left), before.indexOf(left) + 1, 'Ctrl+] brings the layer forward');
  });
});

test('drag-scrubbing a percent scale field moves one percent per step; Ctrl is ten times coarser', {timeout: 30000}, async () => {
  await withEditor(async page => {
    await page.locator('#svg-file').setInputFiles({name: 'box.svg', mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><path id="box" aria-label="Box" d="M20 20H80V80H20Z"/></svg>')});
    await page.locator('#hierarchy').getByRole('treeitem', {name: 'Box', exact: true}).locator(':scope > .tree-row').click();
    const scrub = async (modifier: 'Control' | null, pixels: number): Promise<number> => {
      const input = page.locator('#edit-scale-x');
      await input.scrollIntoViewIfNeeded();
      const box = (await input.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      if (modifier) await page.keyboard.down(modifier);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - pixels, {steps: 8});
      const value = Number(await input.inputValue());
      await page.mouse.up(); if (modifier) await page.keyboard.up(modifier);
      return value;
    };
    assert.equal(await scrub(null, 24), 112, '24 px up previews +12 % (2 px per percent)');
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Scale artwork');
    assert.ok(await scrub('Control', 24) >= 190, 'Ctrl scrubs ten times faster');
  });
});
