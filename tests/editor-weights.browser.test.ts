import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { MAX_WEIGHT_STROKE_POINTS } from '../src/rig/weight-edit.ts';
import type { ProjectFile } from '../src/project/types.ts';

test('the brush and Fit suit tiny and huge artwork, and a chosen radius stays', {timeout:60000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    for (const scale of [0.075,1,12.5]) {
      const page = await browser.newPage({viewport:{width:1366,height:768}}); page.setDefaultTimeout(5000);
      await page.goto(server.url);
      const v = (value:number) => value*scale;
      await page.locator('#svg-file').setInputFiles({name:'arm.svg',mimeType:'image/svg+xml',buffer:Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${v(320)} ${v(220)}"><rect id="Arm" x="${v(46)}" y="${v(96)}" width="${v(180)}" height="${v(28)}" rx="${v(14)}"/><rect id="Other" x="${v(20)}" y="${v(180)}" width="${v(10)}" height="${v(10)}"/></svg>`)});
      const row = page.locator('#hierarchy').getByRole('treeitem',{name:'Arm',exact:true}); await row.waitFor();
      const camera = () => page.locator('#stage-camera').evaluate(element => { const m = (element as SVGGraphicsElement).getScreenCTM()!; return {x:m.e,y:m.f,zoom:m.a}; });
      const {x,y,zoom} = await camera();
      const canvas = (await page.locator('#stage').boundingBox())!;
      assert.ok(v(320)*zoom > canvas.width*0.7 || v(220)*zoom > canvas.height*0.7,`Fit fills the canvas at scale ${scale}`);
      await page.locator('#new-root-bone').click(); await page.mouse.move(x+v(60)*zoom,y+v(110)*zoom); await page.mouse.down();
      await page.mouse.move(x+v(220)*zoom,y+v(110)*zoom,{steps:4}); await page.mouse.up(); await page.locator('#tool-select').click();
      await row.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click(); await page.keyboard.press('w');
      const radius = page.locator('#weight-radius'),fitted = Number(await radius.inputValue());
      assert.ok(fitted > v(18) && fitted < v(27),`${fitted} at scale ${scale}`);
      await radius.fill(String(v(10))); await radius.press('Tab');
      await page.locator('#weight-operation').selectOption('add'); assert.equal(Number(await radius.inputValue()),v(10));
      await page.locator('#zoom-in').click(); await page.locator('#save-project').waitFor();
      await page.close();
    }
  } finally { await browser.close(); await server.close(); }
});

interface VertexWeight { readonly key:string; readonly weight:number }
async function weights(page:Page):Promise<VertexWeight[]> {
  return page.locator('#mesh-overlay circle[data-weight-node]').evaluateAll(elements => elements.map(element => ({
    key: `${element.getAttribute('data-weight-part')}/${element.getAttribute('data-weight-contour')}/${element.getAttribute('data-weight-vertex')}`,
    weight: Number(element.getAttribute('data-weight')),
  })));
}
async function point(page:Page,x:number,y:number) {
  return page.locator('#stage-camera').evaluate((element,point) => {
    const result = new DOMPoint(point.x,point.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
    return {x:result.x,y:result.y};
  },{x,y});
}
async function drag(page:Page,start:{x:number;y:number},end:{x:number;y:number},steps=6) {
  await page.mouse.move(start.x,start.y); await page.mouse.down();
  await page.mouse.move(end.x,end.y,{steps}); await page.mouse.up();
}
async function numberField(page:Page,id:string,value:number) {
  await page.locator(id).fill(String(value)); await page.locator(id).press('Tab');
}
async function vertexPoint(page:Page,index:number) {
  return page.locator(`#mesh-overlay circle[data-weight-part="0"][data-weight-contour="0"][data-weight-vertex="${index}"]`).evaluate(element => {
    const point = new DOMPoint(Number(element.getAttribute('cx')),Number(element.getAttribute('cy')))
      .matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
    return {x:point.x,y:point.y};
  });
}
async function normalized(page:Page,bones:readonly string[]) {
  const sums = new Map<string,{sum:number;count:number}>();
  for (const id of bones) {
    await page.locator('#weight-bone').selectOption(id);
    for (const value of await weights(page)) {
      assert.ok(Number.isFinite(value.weight) && value.weight >= 0 && value.weight <= 1);
      const current = sums.get(value.key) ?? {sum:0,count:0};
      current.sum += value.weight; if (value.weight > 0) current.count++;
      sums.set(value.key,current);
    }
  }
  assert.ok(sums.size > 30);
  for (const value of sums.values()) { assert.ok(Math.abs(value.sum-1) < 1e-9); assert.ok(value.count <= 4); }
}
/** Per-vertex weights for every bone, read through the real bone selector. */
async function influenceTable(page:Page,bones:readonly string[]):Promise<Map<string,number[]>> {
  const table = new Map<string,number[]>();
  for (const [index,id] of bones.entries()) {
    await page.locator('#weight-bone').selectOption(id);
    for (const value of await weights(page)) {
      const row = table.get(value.key) ?? bones.map(() => 0);
      row[index] = value.weight; table.set(value.key,row);
    }
  }
  return table;
}
function assertPruned(table:ReadonlyMap<string,readonly number[]>,requireFour:boolean):void {
  assert.ok(table.size > 30);
  let four = false;
  for (const [key,row] of table) {
    const count = row.filter(weight => weight > 0).length;
    assert.ok(row.every(weight => Number.isFinite(weight) && weight >= 0 && weight <= 1),key);
    assert.ok(count >= 1 && count <= 4,`${key} has ${count} influences`);
    assert.ok(Math.abs(row.reduce((sum,weight) => sum+weight,0)-1) < 1e-9,`${key} is normalized`);
    if (count === 4) four = true;
  }
  if (requireFour) assert.ok(four,'Five bones must exercise four-influence pruning');
}

test('real elbow correction supports numeric assignment, swept painting, smoothing and single-stroke undo', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(bones.length,2);
    const root = bones[0]!,child = bones[1]!;
    const art = page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true});
    const arm = (await art.getAttribute('data-node-id'))!;
    await art.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Unbound marker',exact:true}).locator(':scope > .tree-row').click();
    await page.keyboard.press('w');
    assert.equal(await page.locator('#weight-artwork').inputValue(),arm,'Weights opens a bound mesh even from an unbound path');
    await page.locator('#weight-bone').selectOption(child);
    assert.ok(await page.locator('#mesh-overlay circle[data-weight]').count() > 30);
    const first = await vertexPoint(page,20),second = await vertexPoint(page,22);
    await page.mouse.click(first.x,first.y); await page.keyboard.down('Shift'); await page.mouse.click(second.x,second.y); await page.keyboard.up('Shift');
    assert.equal(await page.locator('#weight-selection-count').innerText(),'2 selected vertices');
    await page.locator('#weight-value').fill('25'); await page.locator('#weight-value').press('Enter');
    let data = await weights(page);
    assert.ok(Math.abs(data.find(value => value.key === '0/0/20')!.weight-.25) < 1e-9);
    assert.ok(Math.abs(data.find(value => value.key === '0/0/22')!.weight-.25) < 1e-9);
    await normalized(page,bones);
    await page.locator('#weight-remove').click();
    assert.equal((await weights(page)).find(value => value.key === '0/0/20')!.weight,0);
    await page.locator('#weight-select-all').click(); await page.locator('#weight-bone').selectOption(root); await page.locator('#weight-assign').click();
    assert.ok((await weights(page)).every(value => value.weight === 1));
    await page.locator('#mode-pose').click(); await page.locator('#weight-bone').selectOption(child);
    await page.locator('#bone-rotation').fill('60'); await page.locator('#bone-rotation').press('Enter');
    const poor = await page.locator(`#stage [data-node-id="${arm}"]`).evaluate(element => {
      const box = (element as SVGGraphicsElement).getBBox(); return {height:box.height,paths:[...element.querySelectorAll('path')].map(path => path.getAttribute('d'))};
    });
    assert.ok(poor.height < 30,'A deliberately shoulder-only bind cannot bend at the elbow');
    assert.equal(await page.locator('#weight-apply').isDisabled(),true,'Pose inspects weights without editing them');
    await page.locator('#mode-setup').click();
    await page.locator('#weight-clear-selection').click();
    await page.locator('#weight-operation').selectOption('add');
    await numberField(page,'#weight-radius',40); await numberField(page,'#weight-strength',100);
    const zero = await weights(page);
    assert.ok(zero.every(value => value.weight === 0));
    const from = await point(page,145,110),to = await point(page,220,110);
    await drag(page,from,to,12);
    const painted = await weights(page);
    assert.ok(painted.some(value => value.weight > .6)); assert.ok(painted.some(value => value.weight === 0));
    await page.locator('#undo').click(); assert.deepEqual(await weights(page),zero,'One undo rolls back the entire multi-dab stroke');
    await page.mouse.move(from.x,from.y); await page.mouse.down(); await page.mouse.move(to.x,to.y,{steps:4});
    assert.notDeepEqual(await weights(page),zero,'A live stroke actually previews changed weights');
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.deepEqual(await weights(page),zero,'Escape restores all weights');
    await page.locator('#redo').click(); assert.deepEqual(await weights(page),painted,'Cancelled stroke retains redo');
    await page.locator('#weight-operation').selectOption('select');
    const target = await vertexPoint(page,20); await page.mouse.click(target.x,target.y);
    await page.locator('#weight-value').fill('100'); await page.locator('#weight-apply').click();
    data = await weights(page);
    const expected = [19,20,21].reduce((sum,index) => sum+data.find(value => value.key === `0/0/${index}`)!.weight,0)/3;
    await page.locator('#weight-operation').selectOption('smooth'); await numberField(page,'#weight-radius',1);
    const stamp = await vertexPoint(page,20); await page.mouse.click(stamp.x,stamp.y);
    const smoothed = (await weights(page)).find(value => value.key === '0/0/20')!.weight;
    assert.ok(Math.abs(smoothed-expected) < 1e-5,'Smoothing uses neighboring contour influences');
    await page.locator('#undo').click(); assert.equal((await weights(page)).find(value => value.key === '0/0/20')!.weight,1);
    await page.locator('#redo').click();
    await normalized(page,bones);
    await page.locator('#mode-pose').click();
    const correctedHeight = await page.locator(`#stage [data-node-id="${arm}"]`).evaluate(element => (element as SVGGraphicsElement).getBBox().height);
    assert.ok(correctedHeight > poor.height+30,'The corrected forearm bends with the elbow');
    await mkdir('.proof',{recursive:true}); await page.screenshot({path:'.proof/weight-correction.png'});
    const correctedWeights = await weights(page);
    const bent = await vertexPoint(page,20);
    await page.locator('#weight-pose-preview').click();
    assert.deepEqual(await vertexPoint(page,20),bent);
    await page.locator('#weight-operation').selectOption('subtract');
    await numberField(page,'#weight-strength',5);
    await page.mouse.click(bent.x,bent.y);
    assert.notDeepEqual(await weights(page),correctedWeights);
    await page.locator('#undo').click(); assert.deepEqual(await weights(page),correctedWeights);
    await page.locator('#mode-pose').click();
    await page.locator('#reset-pose').click();
    assert.deepEqual(await weights(page),correctedWeights,'Reset pose does not reset authored corrections');
    await page.locator('#mode-setup').click();
    await art.getByRole('button',{name:'Lock Continuous arm',exact:true}).click();
    assert.equal(await page.locator('#weight-apply').isDisabled(),true);
    await page.mouse.click(stamp.x,stamp.y); assert.deepEqual(await weights(page),correctedWeights,'Locked meshes cannot be painted');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('five-bone binds prune to four influences; vertex selection follows topology; Weights exits with its last target', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,92,110));
    await page.locator('#tool-bone').click();
    for (let x = 92; x < 220; x += 32) await drag(page,await point(page,x,110),await point(page,x+32,110));
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(bones.length,5);
    const last = bones[4]!;
    const art = page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true});
    await art.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click();
    // Explicit wide bone influence makes all five bones overlap, so the bind must prune to four.
    for (const id of bones) { await page.locator('#weight-bone').selectOption(id); await numberField(page,'#bone-influence-range',200); }
    assertPruned(await influenceTable(page,bones),true);

    await page.locator('#weight-bone').selectOption(last);
    const first = await vertexPoint(page,20),second = await vertexPoint(page,22);
    await page.mouse.click(first.x,first.y); await page.keyboard.down('Shift'); await page.mouse.click(second.x,second.y); await page.keyboard.up('Shift');
    assert.equal(await page.locator('#weight-selection-count').innerText(),'2 selected vertices');
    await page.locator('#weight-value').fill('40'); await page.locator('#weight-value').press('Enter');
    assert.equal(await page.locator('#weight-selection-count').innerText(),'2 selected vertices','Weight edits keep the vertex selection');
    assert.ok(Math.abs((await weights(page)).find(value => value.key === '0/0/20')!.weight-.4) < 1e-9);
    assertPruned(await influenceTable(page,bones),false);

    await page.locator('#weight-bone').selectOption(last);
    await page.locator('#weight-operation').selectOption('add');
    await numberField(page,'#weight-radius',20); await numberField(page,'#weight-strength',50);
    const unpainted = await weights(page);
    await drag(page,await point(page,150,110),await point(page,210,110),8);
    assert.notDeepEqual(await weights(page),unpainted,'The fifth bone paint stroke changes weights');
    assert.equal(await page.locator('#weight-selection-count').innerText(),'2 selected vertices','Paint strokes keep the vertex selection');
    assertPruned(await influenceTable(page,bones),false);

    await art.locator(':scope > .tree-row').click();
    assert.equal(await page.locator('#weight-selection-count').innerText(),'2 selected vertices');
    await page.locator('#weighted-spacing').fill('3'); await page.locator('#bind-weighted').click();
    assert.equal(await page.locator('#weight-selection-count').innerText(),'0 selected vertices','Regeneration at a new spacing clears stale vertex references');
    await page.locator('#weight-bone').selectOption(last); await page.locator('#weight-operation').selectOption('select');
    const resampled = await vertexPoint(page,20); await page.mouse.click(resampled.x,resampled.y);
    assert.equal(await page.locator('#weight-selection-count').innerText(),'1 selected vertices');
    await page.locator('#undo').click();
    assert.equal(await page.locator('#weight-selection-count').innerText(),'0 selected vertices','Undoing regeneration clears stale vertex references');

    await page.locator('#undo').click(); await page.locator('#undo').click();
    for (let index = 0; index < bones.length; index++) {
      assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Set bone influence'); await page.locator('#undo').click();
    }
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Bind with automatic weights');
    assert.equal(await page.locator('#tool-weights').getAttribute('aria-pressed'),'true');
    await page.locator('#undo').click();
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'),'true','Losing the last weighted target returns to Select');
    assert.equal(await page.locator('#tool-weights').getAttribute('aria-pressed'),'false');
    assert.equal(await page.locator('#tool-weights').isDisabled(),true);
    const marker = await point(page,36,186); await page.mouse.click(marker.x,marker.y);
    assert.equal(await page.locator('#selection-name').innerText(),'Unbound marker','The stage selects artwork again');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('a stroke reaching the sample limit commits once instead of being lost', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    assert.equal(bones.length,2);
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).locator(':scope > .tree-row').click();
    // Coarse sampling keeps the thousands of swept previews cheap.
    await page.locator('#weighted-spacing').fill('16'); await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click(); await page.locator('#weight-bone').selectOption(bones[1]!);
    await page.locator('#weight-operation').selectOption('add');
    await numberField(page,'#weight-radius',4); await numberField(page,'#weight-strength',100);
    const before = await weights(page),history = await page.locator('#undo').getAttribute('title');
    await page.evaluate(() => document.getElementById('stage')!.addEventListener('pointerdown',event => {
      document.body.dataset.strokePointer = String(event.pointerId);
    },{once:true,capture:true}));
    const start = await point(page,50,90);
    await page.mouse.move(start.x,start.y); await page.mouse.down();
    // Distinct synthetic moves 2 screen px apart sweep the arm; extra moves after the cap must be ignored.
    await page.locator('#stage-camera').evaluate((camera,moves) => {
      const stage = document.getElementById('stage')!,matrix = (camera as SVGGraphicsElement).getScreenCTM()!;
      const pointerId = Number(document.body.dataset.strokePointer),step = 2/Math.hypot(matrix.a,matrix.b);
      let y = 90,direction = 1;
      for (let index = 1; index <= moves; index++) {
        y += direction*step;
        if (y > 130 || y < 90) { direction = -direction; y += 2*direction*step; }
        const client = new DOMPoint(50+180*index/moves,y).matrixTransform(matrix);
        stage.dispatchEvent(new PointerEvent('pointermove',{pointerId,pointerType:'mouse',isPrimary:true,buttons:1,
          clientX:client.x,clientY:client.y,bubbles:true,cancelable:true}));
      }
    },MAX_WEIGHT_STROKE_POINTS+200);
    assert.equal(await page.locator('#status').innerText(),
      'Stroke reached the 4,096-sample limit and was committed; start a new stroke to continue.');
    await page.mouse.up();
    const painted = await weights(page);
    assert.notDeepEqual(painted,before,'The capped stroke keeps its painted weights');
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Paint weights');
    await page.locator('#undo').click();
    assert.deepEqual(await weights(page),before,'One undo removes the whole capped stroke');
    assert.equal(await page.locator('#undo').getAttribute('title'),history,'The capped stroke recorded exactly one history entry');
    await page.locator('#redo').click(); assert.deepEqual(await weights(page),painted);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('painting another weighted mesh retargets to it; Pose strokes explain instead of silently failing', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const ids:Record<string,string> = {};
    for (const name of ['Unbound marker','Continuous arm']) {
      const item = page.locator('#hierarchy').getByRole('treeitem',{name,exact:true});
      ids[name] = (await item.getAttribute('data-node-id'))!;
      await item.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    }
    await page.locator('#tool-weights').click();
    assert.equal(await page.locator('#weight-artwork').inputValue(),ids['Continuous arm']);
    await page.locator('#weight-operation').selectOption('add');
    await drag(page,await point(page,30,186),await point(page,42,186));
    assert.equal(await page.locator('#weight-artwork').inputValue(),ids['Unbound marker'],'The stroke painted the mesh under the brush');
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Paint weights');
    await page.locator('#mode-pose').click();
    await drag(page,await point(page,30,186),await point(page,42,186));
    assert.match(await page.locator('#status').innerText(),/Switch to Setup/);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('automatic candidates keep manual corrections by default, stay unsaved, and test deformation in Pose before one Apply', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    const root = bones[0]!,child = bones[1]!;
    const art = page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true});
    const arm = (await art.getAttribute('data-node-id'))!;
    await art.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click(); await page.locator('#weight-bone').selectOption(root);
    await page.locator('#weight-select-all').click(); await page.locator('#weight-assign').click();
    await page.locator('#weight-bone').selectOption(child);
    const manual = await weights(page),count = manual.length;
    assert.ok(manual.every(item => item.weight === 0));
    const savedWeights = async () => {
      const pending = page.waitForEvent('download'); await page.locator('#save-project').click();
      const stream = await (await pending).createReadStream(),chunks:Buffer[] = [];
      assert.ok(stream);
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const project = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProjectFile;
      return project.artboards.find(board => board.id === project.activeArtboardId)!.document.weightedBindings;
    };
    const saved = await savedWeights();
    assert.equal(saved.find(binding => binding.nodeId === arm)!.manual!.length,count,'Assign fully records every vertex as hand-corrected');
    await page.locator('#automatic-smooth').click();
    assert.deepEqual(await weights(page),manual,'Kept manual corrections are not overwritten by a candidate');
    await page.locator('#automatic-keep-manual').uncheck();
    assert.equal((await weights(page)).length,count,'Candidates keep fixed topology');
    assert.notDeepEqual(await weights(page),manual,'Candidate colors show changed influences');
    assert.deepEqual(await savedWeights(),saved,'Saving while previewing retains original manual corrections');
    await page.locator('#automatic-cancel').click();
    assert.deepEqual(await weights(page),manual);
    await page.locator('#automatic-smooth').click();
    await page.locator('#mode-pose').click(); await page.locator('#weight-bone').selectOption(child);
    await numberField(page,'#bone-rotation',60);
    assert.equal(await page.locator('#automatic-preview-status').isVisible(),true,'Pose edits retain candidate preview');
    assert.equal(await page.locator('#automatic-apply').isDisabled(),true);
    const height = () => page.locator(`#stage [data-node-id="${arm}"]`).evaluate(element => (element as SVGGraphicsElement).getBBox().height);
    const candidateHeight = await height();
    await page.locator('#automatic-cancel').click();
    assert.ok(candidateHeight > await height()+30,'Pose previews deform with candidate weights; Cancel restores shoulder-only corrections');
    assert.deepEqual(await weights(page),manual);
    await page.locator('#mode-setup').click();
    await page.locator('#automatic-blend').fill('80'); await page.locator('#automatic-blend').dispatchEvent('change');
    assert.match(await page.locator('#automatic-preview-status').innerText(),/falloff 80%/);
    const candidate = await weights(page);
    await page.locator('#automatic-apply').click();
    assert.deepEqual(await weights(page),candidate);
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Apply automatic weights');
    const config = (await savedWeights()).find(binding => binding.nodeId === arm)!.automatic!;
    assert.equal(config.preset,'smooth'); assert.equal(config.blend,0.8);
    await page.locator('#undo').click(); assert.deepEqual(await weights(page),manual,'One Undo restores all manual corrections');
    await page.locator('#redo').click(); assert.deepEqual(await weights(page),candidate);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('bone influence range and softness are bone properties: inspector, canvas capsule drag, reweight and undo', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const art = page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true});
    await art.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click();
    const child = await page.locator('#weight-bone').inputValue();
    const capsule = page.locator(`#skeleton-overlay [data-influence-bone="${child}"]`);
    const automatic = Number(await capsule.getAttribute('data-influence-range'));
    assert.ok(automatic > 14 && automatic < 60,'Automatic range fits the 28-unit-thick arm, not bone length');
    assert.match(await page.locator('#bone-influence-range').getAttribute('placeholder') ?? '',/^Auto · /);
    const before = await weights(page);
    await numberField(page,'#bone-influence-range',6); await numberField(page,'#bone-influence-softness',70);
    assert.equal(await capsule.getAttribute('data-influence-range'),'6');
    assert.equal(await capsule.getAttribute('data-influence-softness'),'0.7');
    assert.notDeepEqual(await weights(page),before,'Changing the range reweights immediately');
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Set bone influence');
    await page.locator('#bone-influence-range').fill('');
    await page.locator('#bone-influence-range').press('Tab');
    assert.equal(Number(await capsule.getAttribute('data-influence-range')),automatic);
    assert.equal(await page.locator('#bone-influence-auto').isDisabled(),true);
    assert.deepEqual(await weights(page),before);
    await page.locator('#undo').click();
    assert.equal(await capsule.getAttribute('data-influence-range'),'6');
    assert.equal(await capsule.getAttribute('data-influence-softness'),'0.7');
    // Drag the capsule edge outward to 30 units from the forearm segment.
    await page.locator('#tool-select').click(); await page.locator('#weight-bone').count();
    const edge = await point(page,180,116),out = await point(page,180,140);
    await page.mouse.move(edge.x,edge.y); await page.mouse.down(); await page.mouse.move(out.x,out.y,{steps:4}); await page.mouse.up();
    assert.ok(Math.abs(Number(await capsule.getAttribute('data-influence-range'))-30) < 0.5);
    await page.locator('#undo').click();
    assert.equal(await capsule.getAttribute('data-influence-range'),'6');
    await page.locator('#bone-influence-auto').click();
    assert.equal(Number(await capsule.getAttribute('data-influence-range')),automatic);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('in Paint mode a click on a bone switches bones without painting; painted edits stay marked and kept', {timeout:30000}, async () => {
  const server = await startEditorServer(0),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1600,height:1040}});
    page.setDefaultTimeout(4000);
    const errors:string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await page.locator('#svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).waitFor();
    await page.locator('#new-root-bone').click(); await drag(page,await point(page,60,110),await point(page,140,110));
    await page.locator('#tool-bone').click(); await drag(page,await point(page,140,110),await point(page,220,110));
    const [root,child] = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements => elements.map(element => element.getAttribute('data-bone-id')!));
    await page.locator('#hierarchy').getByRole('treeitem',{name:'Continuous arm',exact:true}).locator(':scope > .tree-row').click();
    await page.locator('#bind-weighted').click();
    await page.locator('#tool-weights').click(); await page.locator('#weight-bone').selectOption(child!);
    await page.locator('#weight-operation').selectOption('subtract'); await numberField(page,'#weight-strength',100);
    await drag(page,await point(page,150,100),await point(page,200,100),8);
    const painted = await weights(page),history = await page.locator('#undo').getAttribute('title');
    assert.ok(await page.locator('#mesh-overlay [data-weight-manual="true"]').count() > 0,'Painted vertices are marked as hand-corrected');
    await page.locator('#weight-bone').selectOption(root!); const rootBefore = await weights(page);
    await page.locator('#weight-bone').selectOption(child!);
    // Clicking the root bone (over the mesh) switches bones; a stroke would have subtracted the child near the click.
    const body = await point(page,80,110); await page.mouse.click(body.x,body.y);
    assert.equal(await page.locator('#weight-bone').inputValue(),root);
    assert.deepEqual(await weights(page),rootBefore,'The click painted nothing');
    assert.equal(await page.locator('#undo').getAttribute('title'),history);
    await page.locator('#weight-bone').selectOption(child!);
    assert.deepEqual(await weights(page),painted,'Painted weights are unchanged after switching bones');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});
