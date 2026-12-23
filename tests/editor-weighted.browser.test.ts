import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

interface BrowserGeometry {
  readonly paths: readonly { readonly commands: string; readonly coordinates: readonly number[] }[];
  readonly box: { readonly x:number; readonly y:number; readonly width:number; readonly height:number };
}
function sameGeometry(actual: BrowserGeometry, expected: BrowserGeometry, label = 'Visible geometry is preserved'): void {
  assert.equal(actual.paths.length,expected.paths.length,label);
  for (const [index,path] of actual.paths.entries()) {
    const reference = expected.paths[index]!;
    assert.equal(path.commands,reference.commands,label);
    assert.equal(path.coordinates.length,reference.coordinates.length,label);
    path.coordinates.forEach((value,i) => assert.ok(Math.abs(value-reference.coordinates[i]!) < 1e-8,label));
  }
  for (const key of ['x','y','width','height'] as const) assert.ok(Math.abs(actual.box[key]-expected.box[key]) < 1e-5,label);
}

async function select(page: Page, name: string) {
  const row = page.locator('#hierarchy').getByRole('treeitem', {name, exact: true});
  await row.locator(':scope > .tree-row').click();
  return (await row.getAttribute('data-node-id'))!;
}
async function draw(page: Page, start: number, end: number, y = 110) {
  const points = await page.locator('#stage-camera').evaluate((element, input) => {
    const matrix = (element as SVGGraphicsElement).getScreenCTM()!;
    return input.range.map(x => { const point = new DOMPoint(x, input.y).matrixTransform(matrix); return {x:point.x,y:point.y}; });
  }, {range:[start,end],y});
  await page.mouse.move(points[0]!.x,points[0]!.y); await page.mouse.down();
  await page.mouse.move(points[1]!.x,points[1]!.y,{steps:4}); await page.mouse.up();
}
async function field(page: Page, selector: string, value: string) {
  await page.locator(selector).fill(value); await page.locator(selector).press('Enter');
}
async function geometry(page: Page, id: string): Promise<BrowserGeometry> {
  return page.locator(`#stage [data-node-id="${id}"]`).evaluate(element => ({
    paths: [...element.querySelectorAll('path')].map(path => {
      const d = path.getAttribute('d')!;
      return {commands:(d.match(/[MLZ]/g) ?? []).join(''),coordinates:(d.match(/[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number)};
    }),
    box: (() => { const b = (element as SVGGraphicsElement).getBBox(); return {x:b.x,y:b.y,width:b.width,height:b.height}; })(),
  }));
}
/** Rendered path vertices mapped into artboard space through every rigid and compensating transform. */
async function artboardVertices(page: Page, id: string): Promise<number[]> {
  return page.locator(`#stage [data-node-id="${id}"]`).evaluate(element => {
    const stage = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    const camera = stage.getScreenCTM()!.inverse();
    return [...element.querySelectorAll('path')].flatMap(path => {
      const matrix = camera.multiply(path.getScreenCTM()!);
      const values = (path.getAttribute('d')!.match(/[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
      const result: number[] = [];
      for (let index = 0; index + 1 < values.length; index += 2) {
        const point = new DOMPoint(values[index], values[index + 1]).matrixTransform(matrix); result.push(point.x, point.y);
      }
      return result;
    });
  });
}
async function artboardMatrix(page: Page, id: string): Promise<number[]> {
  return page.locator(`#stage [data-node-id="${id}"]`).evaluate(element => {
    const stage = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    const camera = stage.getScreenCTM()!.inverse();
    const m = camera.multiply((element as SVGGraphicsElement).getScreenCTM()!); return [m.a,m.b,m.c,m.d,m.e,m.f];
  });
}
function close(actual: readonly number[], expected: readonly number[], label: string, tolerance = 1e-3): void {
  assert.equal(actual.length, expected.length, label);
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < tolerance, `${label} [${index}]: ${value} != ${expected[index]}`));
}
function moved(actual: readonly number[], expected: readonly number[]): number {
  return actual.reduce((largest, value, index) => Math.max(largest, Math.abs(value - expected[index]!)), 0);
}

test('neighbouring limbs stay apart and the bone list changes which bones bend artwork', {timeout:30000}, async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}}); page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({name:'tentacles.svg',mimeType:'image/svg+xml',buffer:Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><path id="top" fill="none" stroke="#a6c" stroke-width="16" d="M40 60 H200"/><path id="low" fill="none" stroke="#c6a" stroke-width="16" d="M40 80 H200"/><path id="dashes" fill="none" stroke="#333" stroke-dasharray="4 4" d="M40 150 H200"/></svg>')});
    await page.locator('#hierarchy').getByRole('treeitem',{name:'top',exact:true}).waitFor();
    for (const y of [60,80]) {
      await page.locator('#stage-host').click({position:{x:4,y:4}});
      await page.locator('#new-root-bone').click(); await draw(page,40,120,y); await draw(page,120,200,y);
    }
    await page.locator('#tool-select').click();
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(items => items.map(item => item.getAttribute('data-bone-id')!));
    assert.equal(bones.length,4);
    // Binding everything keeps an attached part, leaves out what cannot bend, and says so.
    await select(page,'low'); await page.locator('#binding-bone').selectOption(bones[2]!); await page.locator('#bind-rigid').click();
    await page.keyboard.press('Control+a'); await page.locator('#bind-weighted').click();
    assert.equal(await page.locator('#status').innerText(),'1 layer can now bend. Kept 1 layer already attached to bones. Left out dashes: clipped, dashed or unsupported artwork cannot bend.');
    for (let i = 0; i < 2; i++) await page.locator('#undo').click();
    const top = await select(page,'top');
    await page.locator('#bind-weighted').click();
    assert.equal(await page.locator('#status').innerText(),'1 layer can now bend.');
    const list = page.locator('#weighted-bones'), ticked = () => list.locator('input:checked').evaluateAll(items => items.map(item => (item as HTMLInputElement).value));
    assert.deepEqual(await ticked(),bones.slice(0,2),'only the limb itself bends it');
    const rest = await artboardVertices(page,top);
    await page.locator('#mode-pose').click();
    assert.equal(await list.locator('input').first().isDisabled(),true,'bones are chosen in Setup');
    await page.locator(`#skeleton-tree [data-bone-id="${bones[3]}"] > .tree-row`).click(); await field(page,'#bone-rotation','60');
    close(await artboardVertices(page,top),rest,'Bending the neighbour leaves it alone');
    // Letting the neighbour bend it, and undoing that.
    await page.locator('#mode-setup').click(); await select(page,'top');
    const neighbour = list.locator(`input[value="${bones[3]}"]`);
    await neighbour.focus(); await page.keyboard.press('Space');
    assert.deepEqual(await ticked(),[bones[0],bones[1],bones[3]]);
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).value),bones[3],'keyboard focus stays in the list');
    await page.locator('#mode-pose').click();
    assert.ok(moved(await artboardVertices(page,top),rest) > 1);
    await page.locator('#mode-setup').click(); await select(page,'top');
    await page.locator('#weighted-suggest').click();
    assert.deepEqual(await ticked(),bones.slice(0,2));
    // The last bone cannot be unticked.
    await list.locator(`input[value="${bones[1]}"]`).click(); await list.locator(`input[value="${bones[0]}"]`).click();
    await page.locator('#status').filter({hasText:'At least one bone must bend this artwork'}).waitFor();
    assert.deepEqual(await ticked(),[bones[0]]);
    await page.locator('#undo').click();
    assert.deepEqual(await ticked(),bones.slice(0,2));
    // Points picked for correction are not marked over a pose, and are still picked back in Setup.
    await page.locator('#tool-weights').click(); await page.locator('#weight-select-all').click();
    const marked = page.locator('#mesh-overlay [data-weight-selected]');
    assert.ok(await marked.count() > 10);
    await page.locator('#mode-pose').click(); assert.equal(await marked.count(),0);
    await page.locator('#mode-setup').click(); assert.ok(await marked.count() > 10);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('acceptance arm binds, bends, resets, regenerates and rebinds through real controls', {timeout:30000}, async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    const marker = await select(page,'Unbound marker');
    const markerRest = await page.locator(`#stage [data-node-id="${marker}"]`).evaluate(element => {
      const m = (element as SVGGraphicsElement).getCTM()!; return [m.a,m.b,m.c,m.d,m.e,m.f];
    });
    await page.locator('#new-root-bone').click(); await draw(page,60,140);
    await page.locator('#tool-bone').click(); await draw(page,140,220);
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(bones.length,2);
    const arm = await select(page,'Continuous arm');
    const original = await page.locator(`#stage [data-node-id="${arm}"]`).getAttribute('d');
    await page.locator('#automatic-tight').click();
    assert.equal(await page.locator('#automatic-preview-status').isVisible(),true);
    assert.match(await page.locator('#weighted-status').innerText(),/No weighted geometry/,'Initial candidates are not bound yet');
    await page.locator('#automatic-cancel').click();
    assert.equal(await page.locator(`#stage [data-node-id="${arm}"]`).getAttribute('d'),original,'Cancel restores unbound authored geometry');
    await page.locator('#automatic-balanced').click(); await page.locator('#automatic-apply').click();
    assert.match(await page.locator('#weighted-status').innerText(),/1 weighted path/);
    const rest = await geometry(page,arm);
    await page.locator('#weighted-spacing').fill('32'); await page.locator('#bind-weighted').click();
    await page.locator('#inspector-content .geometry-warning').filter({hasText:'Deformation detail'}).waitFor();
    assert.equal(await page.locator('#deformation-warning').isVisible(),false,'A sound pose shows no banner above the canvas');
    await page.locator('#undo').click();
    sameGeometry(await geometry(page,arm),rest);
    await page.locator('#toggle-mesh').click();
    assert.ok(await page.locator('#mesh-overlay circle').count() > 30);
    const coarseCount = await page.locator('#mesh-overlay circle').count();
    await page.locator('#weighted-spacing').fill('2'); await page.locator('#bind-weighted').click();
    assert.ok(await page.locator('#mesh-overlay circle').count() > coarseCount);
    await page.locator('#undo').click();
    sameGeometry(await geometry(page,arm),rest,'Undo density restores fixed contour topology');
    for (const [name,bone] of [['Upper arm',bones[0]!],['Forearm',bones[1]!]] as const) {
      await select(page,name); await page.locator('#binding-bone').selectOption(bone); await page.locator('#bind-rigid').click();
    }
    const hand = await select(page,'Hand');
    await page.locator('#binding-bone').selectOption(bones[1]!); await page.locator('#bind-rigid').click();
    const handRest = await page.locator(`#stage [data-node-id="${hand}"]`).getAttribute('transform');
    await page.locator('#mode-pose').click();
    await page.locator(`#skeleton-tree [data-bone-id="${bones[1]}"] > .tree-row`).click();
    await field(page,'#bone-rotation','60');
    const bent = await geometry(page,arm);
    assert.notDeepEqual(bent.paths,rest.paths,'The continuous elbow deforms, not just its matrix');
    assert.ok(bent.box.height > rest.box.height + 30);
    assert.notEqual(await page.locator(`#stage [data-node-id="${hand}"]`).getAttribute('transform'),handRest);
    await select(page,'Continuous arm');
    assert.equal(await page.locator('#bind-weighted').isDisabled(),true);
    assert.ok(await page.locator('#mesh-overlay circle').count() > 30);
    await mkdir('.proof',{recursive:true});
    assert.deepEqual(await page.locator(`#stage [data-node-id="${marker}"]`).evaluate(element => {
      const m = (element as SVGGraphicsElement).getCTM()!; return [m.a,m.b,m.c,m.d,m.e,m.f];
    }),markerRest,'Unbound artwork stays fixed');
    await page.screenshot({path:'.proof/weighted-arm-bent.png'});
    await page.locator('#toggle-skeleton').click();
    sameGeometry(await geometry(page,arm),bent,'Hiding guides does not disable deformation');
    await page.locator('#reset-pose').click();
    sameGeometry(await geometry(page,arm),rest);
    await page.locator('#mode-setup').click(); await page.locator('#toggle-skeleton').click();
    await page.locator(`#skeleton-tree [data-bone-id="${bones[0]}"] > .tree-row`).click();
    await field(page,'#bone-length','90');
    const rebound = await geometry(page,arm);
    sameGeometry(rebound,rest,'Rest rebind does not move the visible sampled artwork');
    await page.locator('#undo').click(); sameGeometry(await geometry(page,arm),rest);
    await page.locator('#redo').click(); sameGeometry(await geometry(page,arm),rebound);
    await page.locator('#mode-pose').click();
    await page.locator(`#skeleton-tree [data-bone-id="${bones[1]}"] > .tree-row`).click();
    await field(page,'#bone-rotation','60');
    assert.notDeepEqual((await geometry(page,arm)).paths,rebound.paths,'The rebound arm still bends');
    await page.locator('#reset-pose').click();
    sameGeometry(await geometry(page,arm),rebound,'Reset pose after a rest rebind reproduces rest geometry');
    await page.locator('#mode-setup').click();
    await select(page,'Continuous arm'); await page.locator('#unbind-weighted').click();
    assert.equal(await page.locator(`#stage [data-node-id="${arm}"]`).getAttribute('d'),original,'Detach restores authored curves/strokes');
    await page.locator('#undo').click(); sameGeometry(await geometry(page,arm),rebound);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('a weighted path inside a posed rigid group deforms only from its own bones', {timeout:30000}, async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    const bones = page.locator('#skeleton-tree [data-bone-id]');
    await page.locator('#new-root-bone').click(); await draw(page,60,140);
    await page.locator('#tool-bone').click(); await draw(page,140,220);
    const chain = await bones.evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(chain.length,2);
    const elbow = chain[1]!;
    await page.locator('#new-root-bone').click(); await draw(page,240,300,40);
    const separate = (await bones.evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!))).find(id => !chain.includes(id))!;
    assert.ok(separate);
    await select(page,'arm-assembly');
    await page.locator('#binding-bone').selectOption(separate); await page.locator('#bind-rigid').click();
    const arm = await select(page,'Continuous arm');
    await page.locator('#bind-weighted').click();
    // Automatic weights use only the arm's own chain, never the separate bone.
    await page.locator('#tool-weights').click(); await page.locator('#weight-bone').selectOption(separate);
    assert.ok((await page.locator('#mesh-overlay circle[data-weight]').evaluateAll(elements =>
      elements.map(element => Number(element.getAttribute('data-weight'))))).every(weight => weight === 0));
    await page.locator('#tool-select').click();
    const upper = await select(page,'Upper arm');
    const armRest = await artboardVertices(page,arm),upperRest = await artboardMatrix(page,upper);
    await page.locator('#mode-pose').click();
    await page.locator(`#skeleton-tree [data-bone-id="${separate}"] > .tree-row`).click();
    await field(page,'#bone-rotation','40');
    assert.ok(moved(await artboardMatrix(page,upper),upperRest) > 1,'Rigid siblings follow the posed group bone');
    close(await artboardVertices(page,arm),armRest,'The weighted arm does not inherit its rigid ancestor motion');
    await page.locator(`#skeleton-tree [data-bone-id="${elbow}"] > .tree-row`).click();
    await field(page,'#bone-rotation','60');
    assert.ok(moved(await artboardVertices(page,arm),armRest) > 10,'The elbow bone deforms the weighted arm');
    await page.locator('#reset-pose').click();
    close(await artboardVertices(page,arm),armRest,'Reset restores the weighted arm');
    close(await artboardMatrix(page,upper),upperRest,'Reset restores rigid siblings');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});
