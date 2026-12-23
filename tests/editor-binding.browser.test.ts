import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

type Matrix = {a: number; b: number; c: number; d: number; e: number; f: number};
type Box = {x: number; y: number; width: number; height: number};

const artwork = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240">
  <title>Rigid binding artwork</title>
  <defs><clipPath id="source-clip" clipPathUnits="userSpaceOnUse"><rect x="-4" y="-4" width="64" height="48"/></clipPath></defs>
  <g id="assembly" transform="translate(74 58) rotate(17) scale(1.3 .7)">
    <path id="shell" d="M0 0H68V48H0Z" fill="#287fc4" stroke="#18364f" stroke-width="3" stroke-linejoin="round" clip-path="url(#source-clip)"/>
    <g id="nested" transform="translate(30 12) rotate(-23) scale(.8 1.4)">
      <path id="leaf" d="M0 0L28 0L14 24Z" fill="#e17635" stroke="#70381b" stroke-width="2" stroke-linecap="round"/>
    </g>
  </g>
  <path id="independent" d="M240 180H272V206H240Z" fill="#49a56a" stroke="#215133" stroke-width="2"/>
</svg>`;

async function withEditor(run: (page: Page) => Promise<void>): Promise<void> {
  const server = await startEditorServer(0);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({viewport: {width: 1600, height: 1040}, deviceScaleFactor: 1});
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/editor/', server.url).href);
    await page.locator('#svg-file').setInputFiles({
      name: 'rigid-binding.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(artwork),
    });
    await page.locator('#hierarchy').getByRole('treeitem', {name: 'Rigid binding artwork', exact: true}).waitFor();
    const expand = page.locator('#hierarchy').getByRole('button', {name: /^Expand /});
    for (let depth = 0; await expand.count(); depth++) {
      assert.ok(depth < 20, 'The fixture hierarchy is finite');
      await expand.first().click();
    }
    assert.equal(await page.locator('#import-report').isVisible(), false);
    await run(page);
    assert.deepEqual(errors, [], 'Binding operations produce no uncaught browser errors');
  } finally {
    try { await browser?.close(); } finally { await server.close(); }
  }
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

async function selectArt(page: Page, id: string): Promise<void> {
  await page.locator(`#hierarchy [data-node-id="${id}"] > .tree-row`).click();
  assert.equal(await page.locator(`#hierarchy [data-node-id="${id}"]`).getAttribute('aria-selected'), 'true');
  await page.locator('#binding-bone').waitFor();
}

async function selectBone(page: Page, id: string): Promise<void> {
  await page.locator(`#skeleton-tree [data-bone-id="${id}"] > .tree-row`).click();
  await page.locator('#bone-name').waitFor();
}

async function field(page: Page, selector: string, value: number): Promise<void> {
  await page.locator(selector).fill(String(value));
  await page.locator(selector).press('Enter');
}

async function screenPoint(page: Page, x: number, y: number): Promise<{x: number; y: number}> {
  return page.locator('#stage-camera').evaluate((element, point) => {
    const transform = (element as SVGGraphicsElement).getScreenCTM();
    if (!transform) throw new Error('Camera is not rendered');
    const result = new DOMPoint(point.x, point.y).matrixTransform(transform);
    return {x: result.x, y: result.y};
  }, {x, y});
}

async function draw(page: Page, x1: number, y1: number, x2: number, y2: number): Promise<void> {
  const start = await screenPoint(page, x1, y1), end = await screenPoint(page, x2, y2);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, {steps: 4});
  await page.mouse.up();
}

async function boneIds(page: Page): Promise<string[]> {
  return page.locator('#skeleton-tree [role="treeitem"]').evaluateAll(elements =>
    elements.map(element => element.getAttribute('data-bone-id')!));
}

async function skeleton(page: Page): Promise<{root: string; child: string}> {
  await page.locator('#new-root-bone').click();
  await draw(page, 40, 80, 100, 80);
  await page.waitForFunction(() => document.querySelectorAll('#skeleton-tree [role="treeitem"]').length === 1);
  const root = (await boneIds(page))[0]!;
  await page.locator('#bone-name').fill('Binding root');
  await page.locator('#bone-name').press('Enter');
  await page.locator('#tool-bone').click();
  await draw(page, 100, 80, 150, 80);
  await page.waitForFunction(() => document.querySelectorAll('#skeleton-tree [role="treeitem"]').length === 2);
  const child = (await boneIds(page)).find(id => id !== root)!;
  await page.locator('#bone-name').fill('Binding child');
  await page.locator('#bone-name').press('Enter');
  assert.equal(await page.locator('#bone-parent').inputValue(), root);
  return {root, child};
}

async function bind(page: Page, nodeId: string, boneId: string): Promise<void> {
  await selectArt(page, nodeId);
  await page.locator('#binding-bone').selectOption(boneId);
  assert.equal(await page.locator('#bind-rigid').isEnabled(), true);
  await page.locator('#bind-rigid').click();
  assert.equal(await page.locator('#binding-bone').inputValue(), boneId);
  assert.equal(await page.locator('#unbind-rigid').isEnabled(), true);
}

async function matrix(page: Page, id: string): Promise<Matrix> {
  return node(page, id).evaluate(element => {
    const camera = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    const cameraMatrix = camera.getScreenCTM(), world = (element as SVGGraphicsElement).getScreenCTM();
    if (!cameraMatrix || !world) throw new Error('Artwork is not rendered');
    const result = cameraMatrix.inverse().multiply(world);
    return {a: result.a, b: result.b, c: result.c, d: result.d, e: result.e, f: result.f};
  });
}

function multiply(left: Matrix, right: Matrix): Matrix {
  return {
    a: left.a * right.a + left.c * right.b, b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d, d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e, f: left.b * right.e + left.d * right.f + left.f,
  };
}

function rotation(degrees: number, x: number, y: number): Matrix {
  const angle = degrees * Math.PI / 180, a = Math.cos(angle), b = Math.sin(angle);
  return {a, b, c: -b, d: a, e: x - a * x + b * y, f: y - b * x - a * y};
}

function near(actual: number, expected: number, label: string): void {
  assert.ok(Math.abs(actual - expected) < 0.025, `${label}: ${actual} != ${expected}`);
}

function sameMatrix(actual: Matrix, expected: Matrix): void {
  for (const key of ['a', 'b', 'c', 'd', 'e', 'f'] as const) near(actual[key], expected[key], `World matrix ${key}`);
}

async function bounds(page: Page, id: string): Promise<Box> {
  const box = await node(page, id).boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0);
  return box;
}

function sameBounds(actual: Box, expected: Box): void {
  for (const key of ['x', 'y', 'width', 'height'] as const) near(actual[key], expected[key], `Rendered bounds ${key}`);
}

async function fidelity(page: Page) {
  return page.locator('#stage').evaluate(stage => ({
    nodes: [...stage.querySelectorAll('[data-node-id]')].map(element => ({
      id: element.getAttribute('data-node-id'), tag: element.tagName,
      parent: element.parentElement?.getAttribute('data-node-id'),
      attributes: ['d', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'clip-path', 'opacity']
        .map(name => [name, element.getAttribute(name)]),
      geometry: element.tagName.toLowerCase() === 'path' ? (() => {
        const box = (element as SVGGraphicsElement).getBBox();
        return {x: box.x, y: box.y, width: box.width, height: box.height};
      })() : null,
    })),
    clips: [...stage.querySelectorAll('defs clipPath')].map(element => element.outerHTML),
  }));
}

async function history(page: Page, direction: 'undo' | 'redo'): Promise<void> {
  assert.equal(await page.locator(`#${direction}`).isEnabled(), true);
  await page.locator(`#${direction}`).click();
}

test('real file binding preserves clipped stroked artwork, follows pose with the overlay hidden, and resets through history', {timeout: 30000}, async () => {
  await withEditor(async page => {
    const assembly = await idOf(page, 'assembly'), shell = await idOf(page, 'shell');
    const leaf = await idOf(page, 'leaf'), independent = await idOf(page, 'independent');
    const original = await fidelity(page);
    assert.ok(original.nodes.find(value => value.id === shell)?.attributes.some(([name, value]) => name === 'clip-path' && value));
    await selectArt(page, assembly);
    assert.equal(await page.locator('#bind-rigid').isDisabled(), true, 'An artwork-only document has no binding target');
    const {root} = await skeleton(page);
    // Choose a bone first, so a disabled Bind below proves protection rather than a missing target.
    await selectArt(page, assembly);
    await page.locator('#binding-bone').selectOption(root);
    assert.equal(await page.locator('#bind-rigid').isEnabled(), true, 'Editable artwork with a chosen bone can bind');
    await selectArt(page, await idOf(page, 'Rigid binding artwork'));
    assert.equal(await page.locator('#binding-bone').inputValue(), root);
    assert.equal(await page.locator('#bind-rigid').isDisabled(), true, 'The artboard cannot bind');
    await selectArt(page, assembly);
    await row(page, 'assembly').getByRole('button', {name: 'Lock assembly', exact: true}).click();
    assert.equal(await page.locator('#binding-bone').inputValue(), root);
    assert.equal(await page.locator('#bind-rigid').isDisabled(), true, 'Locked artwork cannot bind');
    await row(page, 'assembly').getByRole('button', {name: 'Unlock assembly', exact: true}).click();
    await row(page, 'assembly').getByRole('button', {name: 'Hide assembly', exact: true}).click();
    assert.equal(await page.locator('#binding-bone').inputValue(), root);
    assert.equal(await page.locator('#bind-rigid').isDisabled(), true, 'Hidden artwork cannot bind');
    await row(page, 'assembly').getByRole('button', {name: 'Show assembly', exact: true}).click();
    const ids = [assembly, shell, leaf, independent];
    const initial = await Promise.all(ids.map(id => matrix(page, id)));
    const initialBounds = await Promise.all(ids.map(id => bounds(page, id)));
    await bind(page, assembly, root);
    assert.match(await page.locator('#binding-status').innerText(), /Binding root/);
    for (const [index, id] of ids.entries()) {
      sameMatrix(await matrix(page, id), initial[index]!);
      sameBounds(await bounds(page, id), initialBounds[index]!);
    }
    assert.deepEqual(await fidelity(page), original, 'Binding does not rewrite paths, paint, clips, or hierarchy');
    // The model-level no-op is covered in rigid-binding.test.ts; the UI must not offer it at all.
    assert.equal(await page.locator('#bind-rigid').isDisabled(), true, 'Rebinding to the current bone is not offered');
    assert.match(await page.locator('#bind-rigid').getAttribute('title') ?? '', /Already bound/);
    await selectArt(page, leaf);
    assert.equal(await page.locator('#unbind-rigid').isDisabled(), true);
    assert.match(await page.locator('#binding-status').innerText(), /inherit|ancestor|parent/i);
    await page.locator('#mode-pose').click();
    assert.equal(await page.locator('#bind-rigid').isDisabled(), true);
    assert.equal(await page.locator('#unbind-rigid').isDisabled(), true);
    await selectBone(page, root);
    await field(page, '#bone-rotation', 90);
    const delta = rotation(90, 40, 80);
    for (const index of [0, 1, 2]) sameMatrix(await matrix(page, ids[index]!), multiply(delta, initial[index]!));
    sameMatrix(await matrix(page, independent), initial[3]!);
    assert.deepEqual(await fidelity(page), original, 'Pose remains rigid, retaining ordinary stroke and native clipping');
    await page.locator('#toggle-skeleton').click();
    assert.equal(await page.locator('#skeleton-overlay').isVisible(), false);
    sameMatrix(await matrix(page, shell), multiply(delta, initial[1]!));
    await page.locator('#reset-pose').click();
    for (const [index, id] of ids.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    await history(page, 'undo');
    sameMatrix(await matrix(page, shell), multiply(delta, initial[1]!));
    assert.equal(await page.locator('#skeleton-overlay').isVisible(), false, 'History does not need the overlay to evaluate bindings');
    await history(page, 'redo');
    for (const [index, id] of ids.entries()) {
      sameMatrix(await matrix(page, id), initial[index]!);
      sameBounds(await bounds(page, id), initialBounds[index]!);
    }
    assert.deepEqual(await fidelity(page), original);
  });
});

test('independently bound nested artwork avoids double motion and automatically rebinds translated and lengthened rest bones', {timeout: 30000}, async () => {
  await withEditor(async page => {
    const {root, child} = await skeleton(page);
    const assembly = await idOf(page, 'assembly'), shell = await idOf(page, 'shell');
    const nested = await idOf(page, 'nested'), leaf = await idOf(page, 'leaf'), independent = await idOf(page, 'independent');
    const ids = [assembly, shell, nested, leaf, independent];
    const initial = await Promise.all(ids.map(id => matrix(page, id)));
    const original = await fidelity(page);
    await bind(page, assembly, root);
    await bind(page, nested, child);
    await page.locator('#mode-pose').click();
    await selectBone(page, root);
    await field(page, '#bone-rotation', 90);
    await selectBone(page, child);
    await field(page, '#bone-rotation', -30);
    const rootDelta = rotation(90, 40, 80), childDelta = multiply(rootDelta, rotation(-30, 100, 80));
    for (const index of [0, 1]) sameMatrix(await matrix(page, ids[index]!), multiply(rootDelta, initial[index]!));
    for (const index of [2, 3]) sameMatrix(await matrix(page, ids[index]!), multiply(childDelta, initial[index]!));
    sameMatrix(await matrix(page, independent), initial[4]!);
    assert.deepEqual(await fidelity(page), original);
    await page.locator('#reset-pose').click();
    await page.locator('#mode-setup').click();
    await selectBone(page, root);
    await field(page, '#bone-x', 65);
    for (const [index, id] of ids.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    await field(page, '#bone-length', 90);
    for (const [index, id] of ids.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    await history(page, 'undo');
    near(Number(await page.locator('#bone-length').inputValue()), 60, 'One undo restores rest length');
    for (const [index, id] of ids.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    await history(page, 'undo');
    near(Number(await page.locator('#bone-x').inputValue()), 40, 'The next undo restores rest position');
    await page.locator('#mode-pose').click();
    await selectBone(page, child);
    await field(page, '#bone-rotation', 90);
    sameMatrix(await matrix(page, leaf), multiply(rotation(90, 100, 80), initial[3]!));
    await history(page, 'undo');
    await page.locator('#mode-setup').click();
    await selectBone(page, root);
    await field(page, '#bone-x', 65);
    await field(page, '#bone-length', 90);
    for (const [index, id] of ids.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    await page.locator('#mode-pose').click();
    await selectBone(page, child);
    await field(page, '#bone-rotation', 90);
    sameMatrix(await matrix(page, leaf), multiply(rotation(90, 155, 80), initial[3]!));
    sameMatrix(await matrix(page, shell), initial[1]!);
    await selectBone(page, root);
    await field(page, '#bone-rotation', 90);
    const movedRoot = rotation(90, 65, 80), movedChild = multiply(movedRoot, rotation(90, 155, 80));
    sameMatrix(await matrix(page, shell), multiply(movedRoot, initial[1]!));
    sameMatrix(await matrix(page, leaf), multiply(movedChild, initial[3]!));
    sameMatrix(await matrix(page, independent), initial[4]!);
    await page.locator('#mode-setup').click();
    for (const [index, id] of ids.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    assert.deepEqual(await fidelity(page), original, 'Automatic rest compensation changes only binding transforms');
  });
});

test('retarget, detach and bound artwork edits share reversible history and preserve visible offsets', {timeout: 30000}, async () => {
  await withEditor(async page => {
    const {root, child} = await skeleton(page);
    const assembly = await idOf(page, 'assembly'), shell = await idOf(page, 'shell');
    const initial = await matrix(page, shell), original = await fidelity(page);
    await bind(page, assembly, root);
    await bind(page, assembly, child);
    sameMatrix(await matrix(page, shell), initial);
    await history(page, 'undo');
    assert.equal(await page.locator('#binding-bone').inputValue(), root);
    sameMatrix(await matrix(page, shell), initial);
    await history(page, 'redo');
    assert.equal(await page.locator('#binding-bone').inputValue(), child);
    sameMatrix(await matrix(page, shell), initial);
    await page.locator('#mode-pose').click();
    await selectBone(page, child);
    await field(page, '#bone-rotation', 90);
    sameMatrix(await matrix(page, shell), multiply(rotation(90, 100, 80), initial));
    await page.locator('#mode-setup').click();
    await selectArt(page, assembly);
    await page.locator('#unbind-rigid').click();
    sameMatrix(await matrix(page, shell), initial);
    assert.equal(await page.locator('#unbind-rigid').isDisabled(), true);
    await history(page, 'undo');
    assert.equal(await page.locator('#binding-bone').inputValue(), child);
    assert.equal(await page.locator('#unbind-rigid').isEnabled(), true);
    await history(page, 'redo');
    assert.equal(await page.locator('#unbind-rigid').isDisabled(), true);
    await page.locator('#mode-pose').click();
    sameMatrix(await matrix(page, shell), initial,);
    await page.locator('#mode-setup').click();
    await bind(page, assembly, child);
    // Adjusting artwork against its bone is the explicit alternative to moving both.
    await page.locator('#move-skeleton').uncheck();
    const x = Number(await page.locator('#edit-x').inputValue());
    await field(page, '#edit-x', x + 12);
    const moved = {...initial, e: initial.e + 12};
    sameMatrix(await matrix(page, shell), moved);
    await history(page, 'undo');
    sameMatrix(await matrix(page, shell), initial);
    await history(page, 'redo');
    sameMatrix(await matrix(page, shell), moved);
    await page.locator('#mode-pose').click();
    sameMatrix(await matrix(page, shell), multiply(rotation(90, 100, 80), moved));
    await page.locator('#reset-pose').click();
    sameMatrix(await matrix(page, shell), moved);
    assert.deepEqual(await fidelity(page), original, 'Authored edits and retargeting leave geometry, clips, and paint intact');
  });
});

test('a duplicated character has its own bones; posing or deleting the originals leaves it alone', {timeout: 30000}, async () => {
  await withEditor(async page => {
    const {root, child} = await skeleton(page);
    const assembly = await idOf(page, 'assembly'), nested = await idOf(page, 'nested');
    await bind(page, assembly, root);
    await bind(page, nested, child);
    await selectArt(page, assembly);
    const sourceIds = await node(page, assembly).evaluate(element => [element, ...element.querySelectorAll('[data-node-id]')]
      .map(value => value.getAttribute('data-node-id')!));
    const initial = await Promise.all(sourceIds.map(id => matrix(page, id)));
    const clips = await page.locator('#stage > defs clipPath').evaluateAll(elements => elements.map(element => element.outerHTML));
    await page.locator('#duplicate').click();
    const selected = page.locator('#hierarchy [role="treeitem"][aria-selected="true"]');
    assert.equal(await selected.count(), 1);
    const duplicate = await selected.getAttribute('data-node-id');
    assert.ok(duplicate && duplicate !== assembly);
    const clonedIds = await node(page, duplicate).evaluate(element => [element, ...element.querySelectorAll('[data-node-id]')]
      .map(value => value.getAttribute('data-node-id')!));
    assert.equal(clonedIds.length, sourceIds.length);
    assert.ok(clonedIds.every(id => !sourceIds.includes(id)), 'Every cloned node receives a fresh identity');
    for (const [index, id] of clonedIds.entries()) {
      sameMatrix(await matrix(page, id), initial[index]!);
      for (const attribute of ['d', 'fill', 'stroke', 'stroke-width', 'clip-path']) {
        assert.equal(await node(page, id).getAttribute(attribute), await node(page, sourceIds[index]!).getAttribute(attribute));
      }
    }
    assert.deepEqual(await page.locator('#stage > defs clipPath').evaluateAll(elements => elements.map(element => element.outerHTML)), clips);
    await history(page, 'undo');
    assert.equal(await node(page, duplicate).count(), 0);
    await history(page, 'redo');
    assert.equal(await node(page, duplicate).count(), 1);
    await page.locator('#mode-pose').click();
    await selectBone(page, root);
    await field(page, '#bone-rotation', 90);
    await selectBone(page, child);
    await field(page, '#bone-rotation', -30);
    const posed = await Promise.all(sourceIds.map(id => matrix(page, id)));
    for (const [index, id] of clonedIds.entries()) sameMatrix(await matrix(page, id), initial[index]!);
    await page.locator('#mode-setup').click();
    await selectBone(page, child);
    await page.locator('#delete-bone').click();
    assert.match(await page.locator('#status').innerText(), /^Deleted .+\. 1 layer detached\.$/);
    const remaining = await boneIds(page);
    assert.equal(remaining.length, 3); assert.ok(remaining.includes(root) && !remaining.includes(child));
    for (const [index, id] of sourceIds.entries()) {
      sameMatrix(await matrix(page, id), initial[index]!);
      sameMatrix(await matrix(page, clonedIds[index]!), initial[index]!);
    }
    await selectArt(page, nested);
    assert.equal(await page.locator('#unbind-rigid').isDisabled(), true, 'Removed bone attachments detach rather than dangle');
    assert.match(await page.locator('#binding-status').innerText(), /inherit|ancestor|parent/i);
    await history(page, 'undo');
    assert.equal((await boneIds(page)).includes(child), true);
    await selectArt(page, nested);
    assert.equal(await page.locator('#binding-bone').inputValue(), child);
    assert.equal(await page.locator('#unbind-rigid').isEnabled(), true);
    await history(page, 'redo');
    await page.locator('#mode-pose').click();
    for (const [index, id] of sourceIds.entries()) {
      const expected = multiply(rotation(90, 40, 80), initial[index]!);
      sameMatrix(await matrix(page, id), expected);
      sameMatrix(await matrix(page, clonedIds[index]!), initial[index]!);
    }
    await history(page, 'undo');
    for (const [index, id] of sourceIds.entries()) {
      sameMatrix(await matrix(page, id), posed[index]!);
      sameMatrix(await matrix(page, clonedIds[index]!), initial[index]!);
    }
    await page.locator('#mode-setup').click();
    await selectArt(page, duplicate);
    await page.locator('#delete').click();
    assert.equal(await node(page, duplicate).count(), 0);
    assert.equal(await node(page, assembly).count(), 1);
    await history(page, 'undo');
    await page.locator('#mode-pose').click();
    for (const [index, id] of clonedIds.entries()) sameMatrix(await matrix(page, id), initial[index]!);
  });
});
