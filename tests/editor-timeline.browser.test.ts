import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Locator, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

async function field(page: Page, id: string, value: string): Promise<void> {
  await page.locator('#' + id).fill(value);
  await page.locator('#' + id).press('Tab');
}
async function draw(page: Page, x1: number, x2: number): Promise<void> {
  const points = await page.locator('#stage-camera').evaluate((element, p) => {
    const m = (element as SVGGraphicsElement).getScreenCTM()!;
    return p.map(x => { const v = new DOMPoint(x, 110).matrixTransform(m); return { x: v.x, y: v.y }; });
  }, [x1, x2]);
  await page.mouse.move(points[0]!.x, points[0]!.y); await page.mouse.down();
  await page.mouse.move(points[1]!.x, points[1]!.y, { steps: 4 }); await page.mouse.up();
}
async function geometry(page: Page): Promise<string[]> {
  return page.locator('#stage [data-weighted] path').evaluateAll(elements => elements.map(e => e.getAttribute('d')!));
}
async function tip(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.locator(`#skeleton-overlay [data-bone-id="${id}"][data-bone-part="tip"]`).evaluate(element => ({
    x: Number(element.getAttribute('cx')), y: Number(element.getAttribute('cy')),
  }));
}
function near(a: { x: number; y: number }, b: { x: number; y: number }): void {
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 0.05, JSON.stringify({ a, b }));
}

test('retiming, overrides, frame snapping, pivot choice and locating offboard groups', async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    page.setDefaultTimeout(4000);
    const input = (id:string) => page.locator('#timeline-'+id);
    const set = (id:string,value:number) => field(page,'timeline-'+id,String(value));
    const key = () => input('insert-key').click();
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({name:'ball.svg',mimeType:'image/svg+xml',buffer:Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><g id="pair"><circle cx="80" cy="90" r="30" fill="orange"/><circle cx="200" cy="90" r="30" fill="blue"/></g></svg>')});
    await page.locator('#hierarchy .tree-row').nth(1).click();
    await page.locator('#mode-animate').click(); await input('create').click();
    await page.locator('#timeline-settings summary').click(); await set('fps',30);
    await page.locator('#timeline-settings summary').click();
    await set('frame',3); await set('key-value',30); await key();
    await page.locator('.timeline-key').last().click();
    await set('key-frame',11); await input('move-keys').click();
    assert.equal(await input('frame').inputValue(),'11');
    await set('frame',0); await set('frame',11); await set('key-value',55); await key();
    assert.equal(await page.locator('.timeline-key').count(),2);
    const saved = page.waitForEvent('download'); await page.locator('#save-project').click();
    const path = (await (await saved).path())!;
    const record = JSON.parse(await readFile(path,'utf8')).artboards[0].document.clips[0].tracks[0];
    assert.deepEqual(record.keys.map((k:{time:number,value:number})=>[k.time,k.value]),[[0,0],[11/30,55]]);
    await page.locator('.timeline-key').last().click();
    await set('key-frame',24); await input('duplicate-keys').click();
    assert.equal(await input('frame').inputValue(),'24');
    await set('key-frame',36); await input('move-keys').click();
    assert.equal(await input('frame').inputValue(),'36');
    await set('key-value',180); await key();
    await set('frame',24); assert.ok(Number(await input('key-value').inputValue())<180);
    await input('create').click();
    await set('frame',30); await set('key-value',100); await key();
    await set('frame',15); await set('key-value',175); await input('set-key').click();
    assert.equal(await input('key-value').inputValue(),'175');
    await set('frame',26.4); await set('key-value',110); await key();
    assert.equal(await input('frame').inputValue(),'26');
    await input('snap').uncheck();
    await set('frame',26.4); await set('key-value',125); await key();
    assert.equal(await input('frame').inputValue(),'26.4');
    await input('create').click();
    await input('property').selectOption('rotation');
    const center = () => page.locator('#selection-outline').evaluate(e=>({
      x:Number(e.getAttribute('x'))+Number(e.getAttribute('width'))/2,
      y:Number(e.getAttribute('y'))+Number(e.getAttribute('height'))/2,
    }));
    const original = await center();
    assert.equal(await input('pivot').inputValue(),'center','New tracks turn about the center');
    await input('pivot').selectOption('origin');
    await set('frame',30); await set('key-value',90); await key();
    assert.ok((await center()).x < 0);
    await input('locate').click();
    await page.waitForFunction(()=>{
      const view = document.querySelector('#stage-host')!.getBoundingClientRect();
      const bounds = document.querySelector('#selection-outline')!.getBoundingClientRect();
      return bounds.left>=view.left && bounds.top>=view.top && bounds.right<=view.right && bounds.bottom<=view.bottom;
    });
    await page.locator('#undo').click(); await page.locator('#zoom-fit').click();
    await input('pivot').selectOption('center');
    await page.locator('#rotation-pivot').waitFor();
    await set('key-value',90); await key();
    near(await center(),original);
    await page.screenshot({path:'.proof/key-pivot.png'});
    await set('frame',15);
    near(await center(),original);
    await set('frame',30); await set('key-value',360); await key();
    for (const frame of [7.5,15,22.5,30]) {
      await set('frame',frame);
      near(await center(),original);
    }
    await page.locator('#autosave-status[data-state="saved"]').waitFor();
    await page.reload();
    await page.locator('#status').filter({hasText:'Recovered'}).waitFor();
    await input('property').selectOption('rotation');
    assert.equal(await input('pivot').inputValue(),'center');
    await input('graph-toggle').click();
    const point = page.locator('[data-graph-key]').last();
    const bounds = (await point.boundingBox())!;
    const x = bounds.x + bounds.width/2, y = bounds.y + bounds.height/2;
    await page.mouse.move(x,y); await page.mouse.down();
    await page.mouse.move(x,y+55,{steps:5}); await page.mouse.up();
    assert.ok(Number(await input('key-value').inputValue()) < 350);
    near(await center(),original);
    await page.locator('#undo').click();
    await input('graph-toggle').click();
    await page.locator('.timeline-key').last().click();
    await input('delete-keys').click();
    near(await center(),original);
    await page.locator('#undo').click();
    await input('create').click();
    await input('property').selectOption('x');
    await input('snap').uncheck();
    await set('zoom',137);
    const ruler = (await page.locator('.timeline-ruler-ticks').boundingBox())!;
    await page.mouse.click(ruler.x+79,ruler.y+ruler.height/2);
    const displayed = await input('frame').inputValue();
    await set('key-value',40); await key();
    await set('frame',0); await set('frame',Number(displayed));
    await set('key-value',55); await key();
    assert.equal(await page.locator('.timeline-key').count(),2);
    await set('frame',20);
    assert.equal(await input('key-value').inputValue(),'55');
  } finally { await browser.close(); await server.close(); }
});

test('large turns, shared centers, live values, nudges and menu duplication work on several layers', async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    const input = (id:string) => page.locator('#timeline-'+id);
    const set = (id:string,value:number) => field(page,'timeline-'+id,String(value));
    const row = (index:number) => page.locator('#hierarchy .tree-row').nth(index);
    const tracks = async () => {
      const pending = page.waitForEvent('download'); await page.locator('#save-project').click();
      return JSON.parse(await readFile((await (await pending).path())!,'utf8')).artboards[0].document.clips.at(-1).tracks as
        {id:string;property:string;pivot?:unknown;keys:{time:number;value:number}[]}[];
    };
    const center = () => page.locator('#selection-outline').evaluate(e=>({
      x:Number(e.getAttribute('x'))+Number(e.getAttribute('width'))/2, y:Number(e.getAttribute('y'))+Number(e.getAttribute('height'))/2 }));
    const spin = async (degrees:number) => {
      const handle = (await page.locator('[data-transform-handle="rotate"]').boundingBox())!, box = (await page.locator('#selection-outline').boundingBox())!;
      const cx = box.x+box.width/2, cy = box.y+box.height/2, r = cy-handle.y-handle.height/2, steps = Math.abs(degrees)/10;
      await page.mouse.move(cx,cy-r); await page.mouse.down();
      for (let k = 1; k <= steps; k++) { const a = degrees/steps*k*Math.PI/180; await page.mouse.move(cx+r*Math.sin(a),cy-r*Math.cos(a)); }
      await page.mouse.up();
    };
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({name:'dots.svg',mimeType:'image/svg+xml',buffer:Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><circle id="A" cx="120" cy="120" r="20" fill="red"/><circle id="B" cx="200" cy="120" r="20" fill="blue"/></svg>')});
    await row(1).click(); await page.locator('#mode-animate').click();
    await input('property').selectOption('rotation');
    for (const degrees of [240,-240,360]) {
      await input('create').click(); await set('frame',24); await spin(degrees);
      assert.ok(Math.abs(Number(await input('key-value').inputValue())-degrees)<.01,`${degrees}° drag`);
    }
    // Two layers turn about their shared center for the whole move.
    await row(2).click({modifiers:['Shift']}); await input('create').click(); await set('frame',24); await spin(180);
    assert.equal(await page.locator('#selection-name').innerText(),'2 layers selected');
    for (const frame of [6,12,18,24]) { await set('frame',frame); near(await center(),{x:160,y:120}); }
    assert.ok((await tracks()).every(track => track.property === 'rotation'));
    // A typed value shows immediately, reaches both layers, and Escape restores the frame.
    await input('create').click(); await set('frame',24); await input('property').selectOption('y');
    const rest = await center();
    await input('key-value').fill('40'); near(await center(),{x:rest.x,y:rest.y+40});
    await input('key-value').press('Escape'); near(await center(),rest);
    await set('key-value',40); await input('insert-key').click();
    assert.deepEqual((await tracks()).map(track => [track.id,track.property,track.keys.at(-1)!.value]),[['node-1','y',40],['node-2','y',40]]);
    // Changing channel keeps the typed value; one Key transform records both.
    await row(1).click(); await input('create').click(); await set('frame',24);
    await input('property').selectOption('scaleX'); await set('key-value',2);
    await input('property').selectOption('scaleY'); await set('key-value',2);
    assert.match(await input('stage-state').innerText(),/Unkeyed/);
    near(await center(),{x:120,y:120}); await input('set-key').click(); near(await center(),{x:120,y:120});
    assert.deepEqual((await tracks()).filter(track => track.property.startsWith('scale')).map(track => track.keys.at(-1)!.value),[2,2]);
    // Selecting another key asks before leaving a typed value behind.
    await set('key-value',3); await page.locator('.timeline-key').first().click();
    await page.locator('#preview-dialog [value=record]').click();
    assert.equal(await input('key-value').inputValue(),'3');
    // Arrow keys key a nudge as one undo step.
    await input('create').click(); await set('frame',12); await page.locator('#stage').focus();
    await page.keyboard.press('ArrowRight'); await page.keyboard.press('Shift+ArrowDown');
    near(await center(),{x:121,y:130});
    await page.locator('#undo').click(); near(await center(),{x:121,y:120}); await page.locator('#redo').click();
    // The key menu copies to the playhead.
    await input('create').click(); await set('frame',12); await input('property').selectOption('x'); await set('key-value',30); await input('insert-key').click();
    await set('frame',24); await page.locator('.timeline-key[data-key-time="0.5"]').click({button:'right'});
    await page.getByRole('menuitem',{name:'Duplicate keys at playhead'}).click();
    assert.deepEqual((await tracks()).map(track => track.keys.map(k => [k.time,k.value])),[[[0,0],[.5,30],[1,30]]]);
    // Locate explains hidden layers instead of promising a ghost.
    await page.locator('#mode-setup').click(); await row(1).hover(); await row(1).getByRole('button',{name:'Hide A'}).click();
    await page.locator('#mode-animate').click(); await input('locate').click();
    assert.match(await page.locator('#status').innerText(),/“A” is hidden/);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('standard shortcuts step, play, copy and nudge; bone tips keep their length',{timeout:90000},async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    const el = (id:string) => page.locator('#'+id), key = (value:string) => page.keyboard.press(value), status = () => el('status').textContent();
    const frame = async () => Math.round(Number(await el('timeline-frame').inputValue())), keys = page.locator('.timeline-key');
    const svg = (body:string) => '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220">'+body+'</svg>';
    await page.goto(server.url);
    await el('svg-file').setInputFiles({name:'arm.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg('<rect id="arm" x="60" y="100" width="160" height="20"/><rect id="box" x="20" y="20" width="30" height="30"/>'))});
    await el('status').filter({hasText:'Imported'}).waitFor();
    await el('new-root-bone').click(); await draw(page,60,140); await draw(page,140,220);
    const child = (await page.locator('#skeleton-tree [data-bone-id]').last().getAttribute('data-bone-id'))!;
    const channels = () => page.locator('.timeline-key').evaluateAll(all => [...new Set(all.map(e => e.getAttribute('data-key')!.match(/rotation|scaleX|scaleY|opacity|x|y/)![0]))].sort());
    await el('tool-select').click(); await el('mode-animate').click();
    await el('timeline-create').click(); await field(page,'timeline-frame','24');
    const pull = async (shift:boolean) => {
      const box = (await page.locator(`#skeleton-overlay [data-bone-id="${child}"][data-bone-part="tip"]`).boundingBox())!;
      const x = box.x+box.width/2, y = box.y+box.height/2;
      if (shift) await page.keyboard.down('Shift');
      await page.mouse.move(x,y); await page.mouse.down(); await page.mouse.move(x-20,y+50,{steps:5}); await page.mouse.up();
      if (shift) await page.keyboard.up('Shift');
    };
    await pull(true); assert.deepEqual(await channels(),['rotation','scaleX']);
    await el('undo').click();
    await pull(false); assert.deepEqual(await channels(),['rotation'],'A plain tip drag never stretches');

    // Transport keys work from the canvas and from the timeline.
    await page.locator('#timeline-panel').focus();
    await key('ArrowLeft'); assert.equal(await frame(),23);
    await key('Shift+ArrowLeft'); assert.equal(await frame(),13);
    await el('stage').focus();
    await key('.'); assert.equal(await frame(),14); await key('Shift+,'); assert.equal(await frame(),4);
    await key('End'); assert.equal(await frame(),48); await key('.'); assert.equal(await frame(),48);
    await key('Home'); await key(','); assert.equal(await frame(),0);
    await key('Space'); assert.equal(await el('timeline-play').textContent(),'Pause','Tapping Space on the canvas plays');
    await key('Space'); assert.equal(await el('timeline-play').textContent(),'Play');
    const host = (await el('stage-host').boundingBox())!;
    await page.keyboard.down('Space'); await page.mouse.move(host.x+30,host.y+host.height-20); await page.mouse.down(); await page.mouse.move(host.x+60,host.y+host.height-40); await page.mouse.up(); await page.keyboard.up('Space');
    assert.equal(await el('timeline-play').textContent(),'Play','Panning with Space does not play');

    // A mouse-clicked button must not be pressed again by Space.
    await field(page,'timeline-frame','12'); await el('timeline-insert-key').click();
    const count = await keys.count();
    await key('Space'); assert.equal(await el('timeline-play').textContent(),'Pause'); assert.equal(await keys.count(),count);
    await key('Space'); await el('timeline-play').click(); assert.equal(await el('timeline-play').textContent(),'Pause','Focus return does not stop playback');
    await el('timeline-play').click();

    // Nudging a bone, including a held key, is one keyed and undoable edit.
    await field(page,'timeline-frame','24'); await el('stage').focus();
    const before = await tip(page,child);
    await page.keyboard.down('ArrowRight'); await page.keyboard.down('ArrowRight'); await page.keyboard.down('ArrowRight'); await page.keyboard.up('ArrowRight');
    assert.equal(await status(),'Bone nudged and keyed.');
    near(await tip(page,child),{x:before.x+3,y:before.y});
    await el('undo').click(); near(await tip(page,child),before);

    // Keys: select all, copy, paste at the playhead, one undo; overflow explains itself.
    await page.locator('#timeline-panel').focus(); await key('Control+a');
    assert.equal(await page.locator('.timeline-key[aria-pressed="true"]').count(),await keys.count());
    await keys.last().click(); await key('Control+c'); assert.equal(await status(),'Copied 1 key.');
    await field(page,'timeline-frame','36'); await page.locator('#timeline-panel').focus(); await key('Control+v');
    assert.equal(await page.locator('.timeline-key[data-key-time="1.5"]').count(),1); await el('undo').click();
    assert.equal(await page.locator('.timeline-key[data-key-time="1.5"]').count(),0);
    await page.locator('#timeline-panel').focus(); await key('Control+a'); await key('Control+c'); await field(page,'timeline-frame','36'); await page.locator('#timeline-panel').focus(); await key('Control+v');
    assert.match((await status())!,/run past the end/);

    // Layers: same board keeps ids distinct, another board receives them with their animation.
    await el('mode-setup').click();
    const rows = page.locator('#hierarchy .tree-row'), names = () => page.locator('#hierarchy [role="treeitem"]').evaluateAll(all => all.map(e => e.getAttribute('aria-label')));
    await rows.nth(1).click(); await key('Control+c'); await key('Control+v'); assert.equal(await rows.count(),4,String(await status()));
    await key('Control+a'); assert.match((await status())!,/3 layers selected/);
    await rows.nth(1).click(); await key('Control+c'); await el('add-artboard').click(); await el('stage').focus(); await key('Control+v');
    assert.match((await status())!,/^Pasted \w+\.$/); assert.equal(await rows.count(),2,String(await names()));
    await key('Control+z'); assert.equal(await rows.count(),1);

    // Dropped and pasted SVGs import; other files explain what is accepted.
    const drop = (name:string,text:string) => page.evaluate(({name,text}) => {
      const data = new DataTransfer(); data.items.add(new File([text],name));
      for (const type of ['dragenter','dragover','drop']) document.getElementById('stage')!.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:data}));
    },{name,text});
    await drop('notes.txt','hi'); assert.match((await status())!,/^Drop SVG artwork/);
    await drop('drop.svg',svg('<circle r="9"/>')); await el('status').filter({hasText:/^(Imported|Placed) drop\.svg/}).waitFor();
    assert.equal(await page.locator('#stage-host[data-dropping]').count(),0);
    await page.evaluate(text => { const data = new DataTransfer(); data.setData('text/plain',text); document.body.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data})); },svg('<rect width="5" height="5"/>'));
    await el('status').filter({hasText:/^(Imported|Placed) Pasted artwork\.svg/}).waitFor();
  } finally { await browser.close(); await server.close(); }
});

test('a duplicated or pasted character is complete, and undo and bone deletion say what they changed', {timeout:60000}, async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}}); page.setDefaultTimeout(5000);
    const el = (id:string) => page.locator('#'+id), status = () => el('status').textContent();
    await page.goto(server.url); await el('svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await el('status').filter({hasText:'Imported'}).waitFor();
    await el('new-root-bone').click(); await draw(page,60,140); await draw(page,140,220); await el('tool-select').click();
    const row = (name:string) => el('hierarchy').getByRole('treeitem',{name,exact:true}).locator(':scope > .tree-row');
    const bones = page.locator('#skeleton-tree [data-bone-id]');
    await row('Continuous arm').click(); await el('bind-weighted').click();
    await el('mode-animate').click(); await el('timeline-create').click(); await page.locator('#skeleton-tree .tree-row').last().click();
    await el('timeline-property').selectOption('rotation'); await field(page,'timeline-frame','24');
    await el('timeline-key-value').fill('40'); await el('timeline-key-value').press('Enter'); await el('mode-setup').click();

    await row('arm-assembly').click(); await page.keyboard.press('Control+d');
    assert.equal(await status(),'Artwork duplicated with its own skeleton.'); assert.equal(await bones.count(),4);
    assert.equal(await el('move-skeleton').isChecked(),true); await row('arm-assembly').click(); assert.equal(await el('move-skeleton').count(),1);
    await el('undo').click(); assert.equal(await status(),'Undo: Duplicate artwork.'); assert.equal(await bones.count(),2);

    // Another artboard receives the skeleton and the clip; undoing there and here names the artboard it returns to.
    await row('arm-assembly').click(); await page.keyboard.press('Control+c'); await el('add-artboard').click();
    await el('stage').focus(); await page.keyboard.press('Control+v');
    assert.equal(await status(),'Pasted arm-assembly with its own skeleton.'); assert.equal(await bones.count(),2);
    await el('mode-animate').click(); assert.equal(await page.locator('.timeline-key').count(),2); await el('mode-setup').click();
    const first = (await el('artboard-list').locator('option').first().getAttribute('value'))!;
    await el('artboard-list').selectOption(first); await el('undo').click();
    assert.equal(await status(),'Undo: Paste layers · now on artboard “Artboard 2”.'); await el('redo').click(); assert.equal(await status(),'Redo: Paste layers.');

    // Deleting the artwork selects the skeleton it leaves, so a second Delete clears both; each is its own undo step.
    await row('arm-assembly').click(); await page.keyboard.press('Delete');
    assert.equal(await status(),'Artwork deleted. Its skeleton is still here and selected. Press Delete to remove it too.');
    await page.keyboard.press('Delete'); assert.equal(await status(),'Deleted Bone 1 and 1 below it with its keys.'); assert.equal(await bones.count(),0);
    await el('undo').click(); await el('undo').click(); assert.equal(await bones.count(),2);
    await row('arm-assembly').click(); await el('edit-scale-x').fill('-100'); await el('edit-scale-x').press('Enter');
    assert.equal(await status(),'Transform applied. Its skeleton moved with it.'); await el('undo').click();

    await page.locator('#skeleton-tree .tree-row').last().click(); await el('stage').focus(); await page.keyboard.press('Delete');
    assert.equal(await status(),'Deleted Bone 2 with its keys. 1 layer reweighted to other bones.');
    await page.locator('#skeleton-tree .tree-row').first().click(); await el('delete-bone').click();
    assert.equal(await status(),'Deleted Bone 1. 1 layer detached.');
  } finally { await browser.close(); await server.close(); }
});

test('a rigged character moves with its skeleton; easing and key times commit directly', {timeout:60000}, async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}}); page.setDefaultTimeout(5000);
    const el = (id:string) => page.locator('#'+id), status = () => el('status').textContent();
    await page.goto(server.url); await el('svg-file').setInputFiles('fixtures/weighted-arm.svg');
    await el('status').filter({hasText:'Imported'}).waitFor();
    await el('new-root-bone').click(); await draw(page,60,140); await draw(page,140,220); await el('tool-select').click();
    const row = (name:string) => el('hierarchy').getByRole('treeitem',{name,exact:true}).locator(':scope > .tree-row');
    await row('Continuous arm').click(); await el('bind-weighted').click();
    const child = (await page.locator('#skeleton-tree [data-bone-id]').last().getAttribute('data-bone-id'))!, rest = await tip(page,child);
    await row('arm-assembly').click(); assert.equal(await el('move-skeleton').isChecked(),true);
    const y = Number(await el('edit-y').inputValue());
    await el('edit-y').fill(String(y+30)); await el('edit-y').press('Enter');
    assert.equal(await status(),'Transform applied. Its skeleton moved with it.'); near(await tip(page,child),{x:rest.x,y:rest.y+30});
    await el('undo').click(); near(await tip(page,child),rest);
    await el('edit-scale-x').fill('150'); await el('edit-scale-x').press('Enter'); assert.match((await status())!,/skeleton stayed/); await el('undo').click();
    await el('move-skeleton').click(); await el('stage').focus(); await page.keyboard.press('ArrowDown'); near(await tip(page,child),rest); await el('undo').click();
    await row('Continuous arm').click(); await el('move-skeleton').click();

    // Animate, then turn the rest bone: the status says the motion is kept.
    await el('mode-animate').click(); await el('timeline-create').click();
    await page.locator('#skeleton-tree .tree-row').last().click(); await el('timeline-property').selectOption('rotation');
    await field(page,'timeline-frame','24'); await el('timeline-key-value').fill('40'); await el('timeline-key-value').press('Enter');
    await el('mode-setup').click(); await page.locator('#skeleton-tree .tree-row').last().click();
    const handle = (await page.locator('#skeleton-overlay [data-bone-id="'+child+'"][data-bone-part="tip"]').boundingBox())!;
    await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2); await page.mouse.down(); await page.mouse.move(handle.x,handle.y+60,{steps:4}); await page.mouse.up();
    assert.equal(await status(),'Rest skeleton updated. Its animation keeps the same motion.'); await el('undo').click();

    // Choosing an easing is enough; Enter moves keys to the typed frame.
    await el('mode-animate').click(); const keys = page.locator('.timeline-key');
    await keys.first().click(); await el('timeline-easing').selectOption('stepped'); assert.equal(await status(),'Keys updated.');
    await keys.last().click(); assert.equal(await el('timeline-easing').inputValue(),'linear');
    await keys.first().click(); assert.equal(await el('timeline-easing').inputValue(),'stepped');
    await keys.last().click(); await el('timeline-key-frame').fill('12'); await el('timeline-key-frame').press('Enter');
    assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(),1); assert.equal(await status(),'Keys moved.');
    await el('timeline-key-time').fill('1.5'); await el('timeline-key-time').press('Enter');
    assert.equal(await page.locator('.timeline-key[data-key-time="1.5"]').count(),1);

    // Every named curve moves differently from Linear; Cubic starts smooth and overshoot fits both graphs.
    await keys.first().click(); const easing = el('timeline-easing');
    await easing.selectOption('linear'); await easing.selectOption('cubic'); assert.equal(await easing.inputValue(),'ease-in-out');
    for (const name of ['ease-in','ease-out','overshoot']) { await easing.selectOption(name); assert.equal(await easing.inputValue(),name); assert.equal(await status(),'Keys updated.'); }
    await el('timeline-cubic-y1').fill('1.9'); await el('timeline-cubic-y1').press('Enter'); await el('timeline-cubic-y1').blur(); assert.equal(await easing.inputValue(),'cubic');
    await el('timeline-cubic-y1').fill('3'); await el('timeline-cubic-y1').press('Tab'); assert.match((await status())!,/Y must be between -1 and 2/);
    await easing.selectOption('overshoot'); await el('timeline-graph-toggle').click();
    const inside = async (selector:string,frame:string) => { const a = (await page.locator(selector).first().boundingBox())!,b = (await page.locator(frame).boundingBox())!; return a.y >= b.y-1 && a.y+a.height <= b.y+b.height+1; };
    assert.ok(await inside('[data-graph-handle="1"]','svg.timeline-graph')); assert.ok(await inside('[data-curve-handle="0"]','#timeline-curve'));
    const grip = (await page.locator('[data-graph-handle="1"]').boundingBox())!;
    await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2); await page.mouse.down(); await page.mouse.move(grip.x+grip.width/2+10,grip.y+grip.height/2+25,{steps:4});
    const held = (await page.locator('[data-graph-handle="1"]').boundingBox())!;
    assert.ok(Math.hypot(held.x-grip.x-10,held.y-grip.y-25) < 2,'The handle stays under the pointer'); await page.mouse.up();
    await el('timeline-graph-toggle').click();

    // Export: proportions, both previews and copyable code.
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await el('export-open').click(); await page.locator('input[name="export-format"][value="svg"]').check();
    await el('export-poster-figure').waitFor(); await field(page,'export-width','640'); assert.equal(await el('export-height').inputValue(),'440');
    await field(page,'export-height','110'); assert.equal(await el('export-width').inputValue(),'160');
    await el('export-proportions').uncheck(); await field(page,'export-width','500'); assert.equal(await el('export-height').inputValue(),'110');
    await el('export-poster-figure').waitFor();
    assert.ok(await el('export-poster-preview').evaluate(image => (image as HTMLImageElement).decode().then(() => (image as HTMLImageElement).naturalWidth > 0)));
    await page.locator('.export-embed summary').click(); await el('export-copy').click(); await el('export-copy').filter({hasText:'Copied'}).waitFor();
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n','\n'),await el('export-snippet').textContent());
  } finally { await browser.close(); await server.close(); }
});

test('two fingers zoom and pan without moving, selecting or keying anything', async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const context = await browser.newContext({viewport:{width:1100,height:760},hasTouch:true}), page = await context.newPage();
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({name:'touch.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220"><rect id="a" x="20" y="20" width="60" height="60"/><rect id="b" x="140" y="80" width="80" height="60"/></svg>')});
    await page.locator('#status').filter({hasText:'Imported'}).waitFor();
    await page.locator('#hierarchy .tree-row').nth(1).click();
    const cdp = await context.newCDPSession(page);
    const touch = async (type:'touchStart'|'touchMove'|'touchEnd',points:readonly (readonly [number,number])[]) => {
      await cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points.map(([x,y],id) => ({x,y,id}))});
      // Chromium delivers touch moves with the next frame.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const camera = () => page.locator('#stage-camera').evaluate(element => { const m = (element as SVGGraphicsElement).getScreenCTM()!; return {x:m.e,y:m.f,zoom:m.a}; });
    const target = (await page.locator('#stage path[data-node-id]').nth(1).boundingBox())!, x = target.x+target.width/2, y = target.y+target.height/2;
    const before = await camera();
    // The first finger lands on another layer and starts dragging it before the second arrives.
    await touch('touchStart',[[x-20,y]]); await touch('touchMove',[[x-12,y]]); await touch('touchMove',[[x-20,y]]);
    await touch('touchStart',[[x-20,y],[x+20,y]]); await touch('touchMove',[[x-40,y],[x+40,y]]);
    const zoomed = await camera();
    assert.ok(Math.abs(zoomed.zoom/before.zoom-2) < 0.01,JSON.stringify({before,zoomed}));
    assert.ok(Math.abs((x-before.x)/before.zoom-(x-zoomed.x)/zoomed.zoom) < 0.5,'The point between the fingers stays put');
    await touch('touchMove',[[x-10,y+50],[x+70,y+50]]);
    const panned = await camera();
    assert.ok(Math.abs(panned.x-zoomed.x-30) < 1 && Math.abs(panned.y-zoomed.y-50) < 1 && Math.abs(panned.zoom-zoomed.zoom) < 0.01,JSON.stringify({zoomed,panned}));
    // Lifting one finger leaves the other inert.
    await touch('touchEnd',[[x-10,y+50]]); await touch('touchMove',[[x-60,y+90]]); await touch('touchEnd',[]);
    assert.deepEqual(await camera(),panned);
    assert.equal(await page.locator('#undo').isDisabled(),true); assert.equal(await page.locator('#selection-name').textContent(),'a');
    // One finger still drags afterwards.
    const box = (await page.locator('#stage path[data-node-id]').nth(1).boundingBox())!, px = box.x+box.width/2, py = box.y+box.height/2;
    await touch('touchStart',[[px,py]]); await touch('touchMove',[[px+15,py]]); await touch('touchMove',[[px+30,py]]); await touch('touchEnd',[]);
    assert.equal(await page.locator('#status').textContent(),'Artwork transformed.');
  } finally { await browser.close(); await server.close(); }
});

test('clicked controls never repeat on Space; events, cut and layer dragging work',{timeout:90000},async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    const el = (id:string) => page.locator('#'+id), key = (value:string) => page.keyboard.press(value), status = () => el('status').textContent();
    const row = (name:string) => el('hierarchy').getByRole('treeitem',{name,exact:true}).locator(':scope > .tree-row');
    const names = () => page.locator('#hierarchy [role="treeitem"]').evaluateAll(all => all.map(e => e.getAttribute('aria-label')).join(' '));
    await page.goto(server.url);
    await el('svg-file').setInputFiles({name:'set.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" id="set" width="320" height="220"><circle id="a" cx="50" cy="50" r="20"/><circle id="b" cx="150" cy="50" r="20"/><g id="g"><circle id="c" cx="250" cy="50" r="20"/></g></svg>')});
    await el('status').filter({hasText:'Imported'}).waitFor();
    // Dragging restacks siblings; a different group refuses with a reason.
    await row('a').dragTo(row('b'),{targetPosition:{x:60,y:22}}); assert.equal(await names(),'set b a g c'); assert.equal(await status(),'Layers reordered.');
    await row('b').dragTo(row('c'),{targetPosition:{x:60,y:22}}); assert.equal(await names(),'set a g c b','A row inside a sibling group means after that group');
    await row('c').dragTo(row('a')); assert.equal(await names(),'set a g c b'); assert.match((await status())!,/own group/);
    const list = (await el('hierarchy').boundingBox())!;
    await row('g').dragTo(el('hierarchy'),{targetPosition:{x:60,y:list.height-6}}); assert.equal(await names(),'set a b g c','Empty space below the list means last');
    await el('undo').click();
    // Undo with the mouse, then Space: nothing more is undone.
    await el('undo').click(); assert.equal(await names(),'set b a g c'); await key('Space'); assert.equal(await names(),'set b a g c');
    // A keyboard user still activates the focused button.
    await el('undo').focus(); await key('Space'); assert.equal(await names(),'set a b g c');
    // Cut returns to the same place; paste explains an exact overlap.
    await row('a').click(); await key('Control+x'); assert.equal(await names(),'set b g c'); assert.equal(await status(),'Cut a.');
    await key('Control+v'); assert.equal(await names(),'set a b g c'); await key('Control+c'); await key('Control+v');
    assert.match((await status())!,/on top of the original/); await el('undo').click();
    // Animate: Space plays after clicking a layer, a checkbox, or the scrubber.
    await row('a').click(); await el('mode-animate').click(); await el('timeline-create').click();
    const play = async (label:string) => { await key('Space'); assert.equal(await el('timeline-play').textContent(),'Pause',label); await key('Space'); assert.equal(await el('timeline-play').textContent(),'Play',label); };
    await row('b').click(); await play('layer row');
    await el('timeline-loop').click(); await play('checkbox'); assert.equal(await el('timeline-loop').isChecked(),false);
    await el('timeline-seconds').click(); await play('scrubber');
    await page.locator('#timeline-events > summary').click(); await play('disclosure');
    // Events: Enter adds, the flag marks the time and selects the event.
    await field(page,'timeline-frame','12'); await el('timeline-event-name').fill('step'); await el('timeline-event-name').press('Enter');
    assert.equal(await status(),'Event “step” added at 0.5 s.');
    await field(page,'timeline-frame','30'); const flag = page.getByRole('button',{name:'Event step at 0.5 s'}); await flag.click();
    assert.equal(await el('timeline-frame').inputValue(),'12'); assert.equal(await el('timeline-event-list').inputValue(),'0');
    await el('timeline-event-remove').click(); assert.equal(await flag.count(),0);
    // Messages say what happened; a duplicated clip opens ready to edit.
    await el('timeline-duplicate-clip').click(); assert.equal(await status(),'Clip “Clip 1” duplicated.');
    assert.equal(await page.locator('#timeline-clip option:checked').textContent(),'Clip 1 copy');
    // Cutting keys leaves the timeline without them until they are pasted.
    await field(page,'timeline-key-value','9'); await el('timeline-key-value').press('Enter');
    await page.locator('.timeline-key').last().click(); const total = await page.locator('.timeline-key').count();
    await key('Control+x'); assert.equal(await page.locator('.timeline-key').count(),total-1); assert.equal(await status(),'Cut 1 key.');
    await key('Control+v'); assert.equal(await page.locator('.timeline-key').count(),total);
  } finally { await browser.close(); await server.close(); }
});

test('keys paste right after choosing a frame; messages and fields never show something outdated',{timeout:60000},async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    const el = (id:string) => page.locator('#'+id), key = (value:string) => page.keyboard.press(value), status = () => el('status').textContent();
    await page.goto(server.url);
    await el('svg-file').setInputFiles({name:'set.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" id="set" width="320" height="220"><circle id="a" cx="50" cy="50" r="20"/></svg>')});
    await el('status').filter({hasText:'Imported'}).waitFor();
    await el('hierarchy').getByRole('treeitem',{name:'a',exact:true}).locator(':scope > .tree-row').click();
    await el('mode-animate').click(); await el('timeline-create').click();
    await field(page,'timeline-frame','12'); await el('timeline-key-value').fill('9'); await el('timeline-key-value').press('Enter');
    const keys = page.locator('.timeline-track-keys .timeline-key'), at = (frame:number) => page.locator(`.timeline-track-keys .timeline-key[aria-label*="frame ${frame},"]`).count();
    await keys.last().click(); await key('Control+c'); assert.equal(await status(),'Copied 1 key.');
    // From the frame field, with and without Enter, and from the scrubber.
    await el('timeline-frame').fill('20'); await key('Enter'); await key('Control+v'); assert.equal(await status(),'1 key pasted.'); assert.equal(await at(20),1);
    await el('timeline-frame').fill('24'); await key('Control+v'); assert.equal(await at(24),1);
    await field(page,'timeline-frame','30'); await el('timeline-seconds').focus(); await key('Control+v'); assert.equal(await at(30),1);
    // Text still pastes nothing into the timeline from a number field.
    const total = await keys.count(); await el('timeline-clip-name').fill('150'); await key('Control+a'); await key('Control+c');
    await el('timeline-zoom').fill(''); await key('Control+v'); assert.equal(await el('timeline-zoom').inputValue(),'150'); assert.equal(await keys.count(),total);
    await el('timeline-clip-name').fill('Clip 1');
    // A rejected length goes back to the clip's length.
    await page.locator('#timeline-settings > summary').click();
    await field(page,'timeline-duration','0.5'); assert.match((await status())!,/keys are after 0\.5 s/); assert.equal(await el('timeline-duration').inputValue(),'2');
    await field(page,'timeline-duration','0'); assert.equal(await el('timeline-duration').inputValue(),'2');
    await field(page,'timeline-duration','3'); assert.equal(await status(),'Clip length set to 3 s.'); assert.equal(await el('timeline-duration').inputValue(),'3');
    // An error goes away once the value is right.
    await field(page,'timeline-fps','0'); assert.match((await status())!,/FPS/); await field(page,'timeline-fps','30'); assert.equal(await status(),'');
    await el('timeline-duplicate-clip').click(); await el('timeline-clip-name').fill('Clip 1'); await el('timeline-rename').click();
    assert.equal(await status(),'Another clip is already named “Clip 1”. Choose a different name.');
    await el('add-artboard').click(); await el('status').filter({hasText:'Added “Artboard 2”.'}).waitFor();
    await el('delete-artboard').click(); await el('confirm-accept').click(); await el('status').filter({hasText:'Deleted artboard'}).waitFor();
    await el('duplicate-artboard').click(); await el('status').filter({hasText:/^Duplicated as “.* copy”\.$/}).waitFor();
  } finally { await browser.close(); await server.close(); }
});

test('Rotate corners turn, export follows Loop, deletion mentions keys, and sizes and empty files read plainly',{timeout:60000},async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    const el = (id:string) => page.locator('#'+id), key = (value:string) => page.keyboard.press(value), status = () => el('status').textContent();
    const row = () => el('hierarchy').getByRole('treeitem',{name:'a',exact:true}).locator(':scope > .tree-row');
    const svg = (name:string,text:string) => ({name,mimeType:'image/svg+xml',buffer:Buffer.from(text)});
    await page.goto(server.url);
    await el('svg-file').setInputFiles(svg('empty.svg',' \n')); await el('import-report').waitFor();
    assert.match((await el('import-report').textContent())!,/This file is empty/); await el('close-report').click();
    await el('svg-file').setInputFiles(svg('set.svg','<svg xmlns="http://www.w3.org/2000/svg" width="50mm" height="50mm" viewBox="0 0 50 50"><rect id="a" x="20" y="20" width="10" height="10"/></svg>'));
    await el('status').filter({hasText:'Imported'}).waitFor();
    assert.equal(await el('artboard-width').inputValue(),'188.976');
    // The same corner drag turns with Rotate and resizes with Select.
    const size = () => page.locator('#stage [data-node-id]').last().evaluate(e => { const m = (e as SVGGraphicsElement).getScreenCTM()!; return [Math.hypot(m.a,m.b),Math.atan2(m.b,m.a)]; });
    const corner = async () => {
      const box = (await page.locator('[data-transform-handle="scale"]').nth(1).boundingBox())!, x = box.x+box.width/2, y = box.y+box.height/2;
      await page.mouse.move(x,y); await page.mouse.down(); await page.mouse.move(x+20,y+30,{steps:3}); await page.mouse.move(x+30,y+60,{steps:3}); await page.mouse.up();
    };
    await row().click(); const before = await size();
    await key('r'); await corner(); const turned = await size();
    assert.ok(Math.abs(turned[0]!-before[0]!) < 1e-6*before[0]! && turned[1]! > 0.1,'Rotate turns without resizing'); await key('Control+z');
    await row().click(); await key('v'); await corner(); const scaled = await size();
    assert.ok(Math.abs(scaled[0]!-before[0]!) > 0.01 && Math.abs(scaled[1]!) < 1e-6,'Select resizes'); await key('Control+z');
    // Export starts from the timeline's Loop setting; a choice made there wins.
    await row().click(); await el('mode-animate').click(); await el('timeline-create').click(); await field(page,'timeline-frame','12');
    await el('timeline-key-value').fill('9'); await el('timeline-key-value').press('Enter');
    const playback = async (choose?:string) => { await el('export-open').click(); await page.locator('[name="export-format"][value="svg"]').check(); if (choose) await el('export-playback').selectOption(choose);
      const value = await el('export-playback').inputValue(); await el('close-export').click(); return value; };
    assert.equal(await playback(),'loop'); await el('timeline-loop').uncheck(); assert.equal(await playback(),'once');
    await playback('loop'); assert.equal(await playback(),'loop');
    await el('mode-setup').click(); await row().click(); await key('Delete'); assert.equal(await status(),'Artwork deleted with its keys.');
    await key('Control+z'); await row().click(); await el('mode-animate').click(); await el('timeline-settings').locator('summary').click(); await el('timeline-delete-clip').click();
    await el('mode-setup').click(); await row().click(); await key('Delete'); assert.equal(await status(),'Artwork deleted.');
  } finally { await browser.close(); await server.close(); }
});

test('a very long clip stays usable at any zoom, keeps its ruler and graph, and reopens',{timeout:60000},async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}}); page.setDefaultTimeout(5000);
    const el = (id:string) => page.locator('#'+id), marks = page.locator('.timeline-tick');
    await page.goto(server.url);
    await el('svg-file').setInputFiles({name:'set.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220"><circle id="a" cx="50" cy="50" r="20"/></svg>')});
    await el('status').filter({hasText:'Imported'}).waitFor();
    await el('hierarchy').getByRole('treeitem',{name:'a',exact:true}).locator(':scope > .tree-row').click();
    await el('mode-animate').click(); await el('timeline-create').click();
    await field(page,'timeline-frame','24'); await el('timeline-key-value').fill('90'); await el('timeline-key-value').press('Enter');
    await page.locator('#timeline-settings > summary').click(); await el('timeline-graph-toggle').click();
    const scroll = (to:number) => page.locator('.timeline-scroll').evaluate((e,x) => { e.scrollLeft = x === Infinity ? e.scrollWidth : x; },to);
    const texts = async () => (await marks.allTextContents()).map(text => parseFloat(text));
    for (const [zoom,length] of [[120,3600],[2000,36000],[2000,1e9]] as const) {
      await field(page,'timeline-zoom',String(zoom)); await field(page,'timeline-duration',String(length));
      assert.equal(await el('status').textContent(),`Clip length set to ${length} s.`);
      await scroll(0); await page.waitForFunction(() => document.querySelector('.timeline-tick')?.textContent?.startsWith('0s'));
      assert.ok(await marks.count() < 200,'Only marks near the view exist');
      await scroll(Infinity); await page.waitForFunction(end => parseFloat([...document.querySelectorAll('.timeline-tick')].at(-1)?.textContent ?? '0') > end*0.9,length);
      const shown = await texts(); assert.ok(shown.length > 5 && shown.length < 200 && shown.every((value,index) => !index || value > shown[index-1]!));
    }
    assert.ok((await page.locator('.timeline-graph-curve').getAttribute('d'))!.length < 5000);
    await page.locator('#autosave-status').filter({hasText:'Autosaved'}).waitFor();
    await page.reload(); await el('status').filter({hasText:'Recovered'}).waitFor();
    assert.equal(await el('timeline-duration').inputValue(),'1000000000');
    // Curves keep their steps and bends: a stepped segment is flat, then vertical.
    await page.locator('#timeline-settings > summary').click(); await field(page,'timeline-duration','2'); await page.locator('.timeline-key').first().click(); await el('timeline-easing').selectOption('stepped');
    if (await el('timeline-graph-toggle').getAttribute('aria-pressed') === 'false') await el('timeline-graph-toggle').click();
    const points = (await page.locator('.timeline-graph-curve').getAttribute('d'))!.split(/[ML]/).filter(Boolean).map(pair => pair.split(' ').map(Number));
    const jump = points.findIndex((point,index) => index > 0 && point[0] === points[index-1]![0] && Math.abs(point[1]!-points[index-1]![1]!) > 20);
    assert.ok(jump > 1 && points[jump-1]![1] === points[jump-2]![1]);
  } finally { await browser.close(); await server.close(); }
});

test('bones, artboards and placed artwork explain themselves and land in view',{timeout:60000},async () => {
  const server = await startEditorServer(0), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    const el = (id:string) => page.locator('#'+id), key = (value:string) => page.keyboard.press(value), status = () => el('status').textContent();
    const svg = (name:string,width:number,height:number) => ({name,mimeType:'image/svg+xml',buffer:Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}"/></svg>`)});
    const bone = (index:number) => page.locator('#skeleton-tree .tree-row').nth(index).click();
    await page.goto(server.url); await el('svg-file').setInputFiles(svg('board.svg',400,300)); await el('status').filter({hasText:'Imported'}).waitFor();
    await field(page,'artboard-name','  '); assert.equal(await status(),'An artboard needs a name. The previous name was kept.'); assert.equal(await el('artboard-name').inputValue(),'board');
    await field(page,'artboard-name','Stage'); await el('status').filter({hasText:'Artboard renamed to “Stage”.'}).waitFor();
    const place = async (file:ReturnType<typeof svg>) => { const [chooser] = await Promise.all([page.waitForEvent('filechooser'),el('place-svg').click()]); await chooser.setFiles(file); await el('status').filter({hasText:'Placed '+file.name}).waitFor();
      return [Number(await el('edit-x').inputValue()),Number(await el('edit-y').inputValue())]; };
    assert.deepEqual(await place(svg('small.svg',40,20)),[180,140],'The middle of a board that is fully visible');
    assert.deepEqual(await place(svg('sheet.svg',400,300)),[0,0],'Art on the same canvas size keeps its registration');
    // Zoomed into a corner, the middle of what is visible.
    await el('stage').hover({position:{x:5,y:5}}); await key('Escape');
    const corner = await page.locator('#stage-camera').evaluate(e => { const m = (e as unknown as SVGGraphicsElement).getScreenCTM()!; return [m.e,m.f]; });
    await page.mouse.move(corner[0]!+4,corner[1]!+4); await page.keyboard.down('Control'); for (let i = 0;i < 6;i++) await page.mouse.wheel(0,-200); await page.keyboard.up('Control');
    const [x,y] = await place(svg('near.svg',4,4)); assert.ok(x! < 150 && y! < 120,`Placed at ${x}, ${y}`);
    await el('new-root-bone').focus(); await key('Enter'); await bone(0); await el('add-child-bone').click(); await bone(1);
    await field(page,'bone-name','arm'); assert.equal(await status(),'Bone renamed to “arm”.');
    for (const value of ['0','-3']) { await bone(1); const before = await el('bone-length').inputValue(); await field(page,'bone-length',value);
      assert.equal(await status(),'Bone length must be greater than zero. Previous length kept.'); assert.equal(await el('bone-length').inputValue(),before); }
    await bone(1); await field(page,'bone-length','100000000000000'); assert.match((await status())!,/a number is too large/); assert.doesNotMatch((await status())!,/\$/);
    await bone(1); const root = await page.locator('#bone-parent option').nth(1).textContent();
    await el('bone-parent').selectOption(''); assert.equal(await status(),'“arm” is now a root bone.');
    await el('bone-parent').selectOption({label:root!}); assert.equal(await status(),`“arm” now follows “${root}”.`);
  } finally { await browser.close(); await server.close(); }
});

test('Enter keys values, undo drops only a typed value, flips work and problems show while typing', async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    page.setDefaultTimeout(4000);
    const input = (id:string) => page.locator('#timeline-'+id), value = input('key-value');
    const row = (index:number) => page.locator('#hierarchy .tree-row').nth(index);
    const count = () => page.locator('.timeline-key').count();
    const box = async () => { const b = (await page.locator('#selection-outline').boundingBox())!; return [b.x,b.width].map(Math.round); };
    const enter = async (text:string) => { await value.fill(text); await value.press('Enter'); };
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({name:'pair.svg',mimeType:'image/svg+xml',buffer:Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><path id="A" d="M100 100H160L100 140Z" fill="red"/><circle id="B" cx="230" cy="120" r="20" fill="blue"/></svg>')});
    await row(1).click(); await page.locator('#mode-animate').click(); await input('create').click();
    await field(page,'timeline-frame','24');
    await enter('50'); assert.equal(await count(),2); assert.equal(await input('override').isVisible(),false);
    await input('property').selectOption('y'); await enter('30'); assert.equal(await count(),4);
    // Ctrl+Z after Tab drops the typed value only; the next one undoes the last key.
    const keyed = await box();
    await field(page,'timeline-key-value','99'); await page.keyboard.press('ControlOrMeta+z');
    assert.equal(await input('override').isVisible(),false); assert.equal(await count(),4); assert.deepEqual(await box(),keyed);
    await page.locator('#undo').click(); assert.equal(await count(),2);
    // With Auto-key off, Enter keeps an unkeyed preview; discarding it leaves history alone.
    await input('auto-key').uncheck(); await enter('20'); assert.equal(await count(),2);
    assert.match(await input('stage-state').innerText(),/Unkeyed/);
    await page.locator('#undo').click(); await page.locator('#preview-dialog [value=discard]').click();
    await page.locator('#preview-dialog').waitFor({state:'hidden'});
    assert.equal(await count(),2); await input('auto-key').check();
    // Problems explain themselves before keying.
    await input('property').selectOption('opacity'); await value.fill('50');
    assert.match(await input('override').innerText(),/0–1/); assert.equal(await value.getAttribute('aria-invalid'),'true');
    await input('property').selectOption('scaleX');
    assert.match(await page.locator('#status').innerText(),/Typed value discarded/);
    // A flip previews, keys and stays centered.
    const width = (await box())[1];
    await value.fill('-1'); assert.match(await input('override').innerText(),/Flips/);
    await value.press('Enter'); assert.equal((await box())[1],width);
    const matrix = () => page.locator('#stage path[data-node-id]').first().getAttribute('transform');
    assert.match((await matrix())!,/^matrix\(-1/);
    // Changing one track's pivot and undoing it leaves the default for new tracks alone.
    await input('pivot').selectOption('origin'); await page.locator('#undo').click();
    await row(2).click(); await input('property').selectOption('rotation');
    assert.equal(await input('pivot').inputValue(),'center');
    // Every selected layer is graphed and named.
    await input('property').selectOption('x'); await enter('10');
    await row(1).click({modifiers:['Shift']}); await input('graph-toggle').click();
    assert.deepEqual((await page.locator('.timeline-graph-legend span').allInnerTexts()).sort(),['A · X','B · X']);
    // Enter renames the clip.
    await input('clip-name').fill('Bounce'); await input('clip-name').press('Enter');
    assert.deepEqual(await page.locator('#timeline-clip option').allTextContents(),['Bounce']);
    // Setup mirrors with a negative scale; locked layers never preview a typed value.
    await page.locator('#mode-setup').click(); await row(2).click();
    const setup = await box();
    await page.locator('#edit-scale-x').fill('-100'); await page.locator('#edit-scale-x').press('Enter');
    assert.deepEqual(await box(),setup); assert.equal(await page.locator('#status').innerText(),'Transform applied.');
    await row(2).hover(); await row(2).getByRole('button',{name:'Lock B'}).click();
    await page.locator('#mode-animate').click(); await input('property').selectOption('x');
    // Opening the timeline resizes the canvas; it refits on the next frame.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const still = await box(); await value.fill('80');
    assert.deepEqual(await box(),still); assert.match(await input('override').innerText(),/locked: B/);
  } finally { await browser.close(); await server.close(); }
});

test('channel keys sample the playhead, timeline shortcuts save, and undo returns to the deleted clip', async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    page.setDefaultTimeout(4000);
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({name:'square.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="60" height="60"/></svg>')});
    await page.locator('#hierarchy .tree-row').last().click();
    await page.locator('#mode-animate').click();
    await page.locator('#timeline-create').click(); await page.locator('#timeline-create').click();
    assert.deepEqual(await page.locator('#timeline-clip option').allTextContents(),['Clip 1','Clip 2']);
    const key = page.locator('#timeline-insert-key');
    await field(page,'timeline-frame','24'); await field(page,'timeline-key-value','100'); await key.click();
    await field(page,'timeline-key-value','100'); await key.click();
    assert.equal(await page.locator('#timeline-override').isVisible(),false);
    assert.equal(await page.locator('#timeline-key-frame').isDisabled(),true);
    assert.equal(await page.locator('#timeline-key-time').isDisabled(),true);
    await field(page,'timeline-frame','12');
    assert.equal(await page.locator('#timeline-key-value').inputValue(),'50');
    await key.click(); await field(page,'timeline-frame','24'); await key.click();
    for (const id of ['timeline-frame','timeline-clip-name','timeline-insert-key','stage','rename-node']) {
      if (id === 'rename-node') await page.locator('#mode-setup').click();
      const pending = page.waitForEvent('download');
      await page.locator('#'+id).press('ControlOrMeta+s');
      const project = JSON.parse(await readFile((await (await pending).path())!,'utf8'));
      assert.deepEqual(project.artboards[0].document.clips[1].tracks[0].keys.map((k:{value:number})=>k.value),[0,50,100]);
    }
    await page.locator('#mode-animate').click(); await page.locator('#timeline-settings summary').click();
    await field(page,'timeline-fps','0'); assert.equal(await page.locator('#timeline-fps').inputValue(),'24');
    await field(page,'timeline-speed','0'); assert.equal(await page.locator('#timeline-speed').inputValue(),'1');
    await field(page,'timeline-fps','0.25'); assert.equal(await page.locator('#timeline-fps').inputValue(),'24');
    await field(page,'timeline-speed','0.001'); assert.equal(await page.locator('#timeline-speed').inputValue(),'1');
    assert.ok(await page.locator('#timeline-zoom').evaluate(el=>(el as HTMLInputElement).validity.valid));
    await field(page,'timeline-frame','-1'); assert.equal(await page.locator('#timeline-frame').inputValue(),'24');
    for (const invalid of ['0','3000']) {
      await field(page,'timeline-zoom',invalid);
      assert.equal(await page.locator('#timeline-zoom').inputValue(),'120');
    }
    await field(page,'timeline-key-value','999');
    await field(page,'timeline-frame','12');
    assert.match(await page.locator('#timeline-override').innerText(),/24.*12/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#timeline-key-value').inputValue(),'50');
    await field(page,'timeline-frame','24');
    await page.locator('#timeline-delete-clip').click(); await page.locator('#undo').click();
    assert.equal(await page.locator('#timeline-clip-name').inputValue(),'Clip 2');
    assert.equal(await page.locator('#timeline-frame').inputValue(),'24');
    await page.locator('#timeline-settings summary').click();
    for (const width of [1024,900,800,720]) {
      await page.setViewportSize({width,height:600});
      await page.locator('#inspector-panel').waitFor({state:'hidden'});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await page.locator('.timeline-channel').first().evaluate(el=>el.getBoundingClientRect().top < document.querySelector('#timeline-panel')!.getBoundingClientRect().bottom));
    }
    await page.screenshot({path:'.proof/compact-timeline.png'});
    await field(page,'timeline-frame','12');
    await page.locator('.timeline-key[data-key-time="1"]').click();
    assert.equal(await page.locator('#timeline-frame').inputValue(),'24');
    assert.match(await page.locator('#timeline-insertion-frame').innerText(),/frame 24/);
    await field(page,'timeline-key-value','180'); await key.click();
    await field(page,'timeline-frame','12');
    assert.equal(await page.locator('#timeline-key-value').inputValue(),'50');
    await page.setViewportSize({width:640,height:560});
    await page.locator('#timeline-graph-toggle').click();
    const graph = (await page.locator('.timeline-graph-lane').boundingBox())!;
    assert.ok(graph.y >= 0 && graph.y + graph.height <= 560);
    await page.screenshot({path:'.proof/compact-graph.png'});
    await page.locator('#timeline-graph-toggle').click();
    await page.setViewportSize({width:720,height:600});
    await page.locator('#stage').press('Shift+f'); await page.locator('#layers-panel').waitFor();
    await page.locator('#toggle-inspector').click(); await page.locator('#inspector-panel').waitFor();
    await page.locator('#timeline-channel-jump').click();
    await page.locator('#timeline-return').click();
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'timeline-play');
    assert.equal(await page.locator('.timeline-content').evaluate(el=>el.scrollTop),0);
  } finally { await browser.close(); await server.close(); }
});

test('timeline authors and edits a weighted elbow clip with shared undo and deterministic playback', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T00:00:00Z'));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/weighted-arm.svg', import.meta.url)));
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    await page.locator('#new-root-bone').click();
    await draw(page, 60, 140); await draw(page, 140, 220);
    const ids = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(e => e.getAttribute('data-bone-id')!));
    assert.equal(ids.length, 2);
    const child = ids[1]!;
    await page.locator('#tool-select').click();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#bind-weighted').click();
    const original = await geometry(page);
    assert.ok(original[0]?.includes('C'), 'Real weighted geometry exists before animation');
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-animate').click();
    assert.equal(await page.locator('#mode-pose').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#reset-pose').isDisabled(), true);
    await field(page, 'timeline-clip-name', 'Elbow');
    await page.locator('#timeline-create').click();
    await page.locator('#timeline-settings summary').click();
    await field(page, 'timeline-fps', '30');
    await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-frame', '0');
    await field(page, 'timeline-key-value', '0');
    await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '60');
    await field(page, 'timeline-key-value', '60');
    await page.locator('#timeline-insert-key').click();
    // Focus is still on Key channel inside the timeline: global undo/redo shortcuts must still work.
    const keyAtEnd = page.locator('#timeline-tracks button[data-key-time="2"]');
    await page.keyboard.press('Control+z');
    assert.equal(await keyAtEnd.count(), 0, 'Ctrl+Z inside the timeline undoes the key insertion');
    await page.keyboard.press('Control+y');
    assert.equal(await keyAtEnd.count(), 1, 'Ctrl+Y inside the timeline redoes it');
    const bent = await geometry(page);
    assert.notDeepEqual(bent, original);
    const endTip = await tip(page, child);
    near(endTip, { x: 180, y: 110 + 80 * Math.sin(Math.PI / 3) });
    await field(page, 'timeline-frame', '30');
    const middle = await tip(page, child);
    near(middle, { x: 140 + 80 * Math.cos(Math.PI / 6), y: 150 });

    const endKey = page.locator('#timeline-tracks button[data-track-index="0"][data-key-time="2"]');
    await page.locator('#timeline-tracks button[data-track-index="0"][data-key-time="0"]').click();
    // Easing-only edits on several keys must not copy the first key's value onto the others.
    await endKey.click({ modifiers: ['Control'] });
    await page.locator('#timeline-easing').selectOption('stepped');
    await page.locator('#timeline-apply-keys').click();
    near(await tip(page, child), { x: 220, y: 110 });
    await field(page, 'timeline-frame', '60');
    near(await tip(page, child), endTip);
    await field(page, 'timeline-frame', '30');
    await page.locator('#undo').click();
    near(await tip(page, child), middle);
    await endKey.click();
    await field(page, 'timeline-key-frame', '45');
    await page.locator('#timeline-move-keys').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 1);
    await page.locator('#undo').click();
    assert.equal(await endKey.count(), 1);
    await endKey.click();
    await field(page, 'timeline-key-frame', '45');
    await page.locator('#timeline-duplicate-keys').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 1);
    await page.locator('#timeline-delete-keys').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 0);
    await page.locator('#undo').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time="1.5"]').count(), 1);
    await page.locator('#redo').click();

    await page.locator('#timeline-panel').focus();
    await page.keyboard.press(' ');
    assert.equal(await page.locator('#timeline-play').textContent(), 'Pause', 'Space on the focused timeline starts playback');
    await page.keyboard.press(' ');
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    // Playback reaches the exact terminal pose; paused scrubbing reaches the same result.
    await page.locator('#timeline-loop').uncheck();
    await field(page, 'timeline-frame', '0');
    await page.locator('#timeline-play').click();
    await page.clock.runFor(2100);
    near(await tip(page, child), endTip);
    assert.deepEqual(await geometry(page), bent);
    assert.equal(await page.locator('#timeline-play').textContent(), 'Play');
    const historyAfterPlayback = await page.locator('#history-status').textContent();
    await field(page, 'timeline-fps', '60');
    await field(page, 'timeline-frame', '120');
    assert.deepEqual(await geometry(page), bent);
    assert.equal(await page.locator('#history-status').textContent(), historyAfterPlayback);
    await field(page, 'timeline-speed', '2');
    await page.locator('#timeline-loop').check();
    await field(page, 'timeline-frame', '0');
    await page.locator('#timeline-play').click(); await page.clock.runFor(500);
    await page.locator('#timeline-play').click();
    const playedTime = Number(await page.locator('#timeline-seconds').inputValue());
    assert.ok(playedTime > 0.95 && playedTime <= 1.01, 'Speed 2 advances approximately one second in 500 ms');
    const playedTip = await tip(page, child);
    near(playedTip, { x: 140 + 80 * Math.cos(playedTime * Math.PI / 6), y: 110 + 80 * Math.sin(playedTime * Math.PI / 6) });
    await field(page, 'timeline-frame', String(playedTime * 60));
    near(await tip(page, child), playedTip);
    assert.equal(await page.locator('#history-status').textContent(), historyAfterPlayback);

    await field(page, 'timeline-frame', '120');
    await mkdir('.proof', { recursive: true });
    await page.screenshot({ path: '.proof/timeline-elbow.png' });
    // Animate bone posing uses the same real stage endpoint affordance, but authors clip keys.
    await page.locator('#timeline-auto-key').check();
    const pointer = await page.locator('#stage-camera').evaluate((element, p) => {
      const m = (element as SVGGraphicsElement).getScreenCTM()!;
      return [p, { x: p.x + 15, y: p.y - 10 }].map(point => {
        const result = new DOMPoint(point.x, point.y).matrixTransform(m); return { x: result.x, y: result.y };
      });
    }, endTip);
    await page.keyboard.down('Shift');
    await page.mouse.move(pointer[0]!.x, pointer[0]!.y); await page.mouse.down();
    await page.mouse.move(pointer[1]!.x, pointer[1]!.y, { steps: 4 }); await page.mouse.up();
    await page.keyboard.up('Shift');
    near(await tip(page, child), { x: endTip.x + 15, y: endTip.y - 10 });
    await page.locator('#undo').click();
    near(await tip(page, child), endTip);
    assert.deepEqual(await geometry(page), bent, 'One undo restores all bone clip channels');
    await page.locator('#mode-setup').click();
    near(await tip(page, child), { x: 220, y: 110 });
    assert.deepEqual(await geometry(page), original, 'Animate did not rewrite rest geometry');
    await page.locator('#mode-pose').click();
    near(await tip(page, child), { x: 220, y: 110 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});

test('visual timeline gestures and stage keying use real pointer actions, one undo and cancellable previews', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({ name: 'stage.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="220"><rect id="moving" x="50" y="50" width="60" height="40" fill="#f80"/></svg>') });
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    const stagePoint = async (x: number, y: number) => page.locator('#stage-camera').evaluate((element, p) => {
      const point = new DOMPoint(p.x, p.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
      return { x: point.x, y: point.y };
    }, { x, y });
    const stageDrag = async (x: number, y: number, dx: number, dy: number, cancel = false) => {
      const from = await stagePoint(x, y), to = await stagePoint(x + dx, y + dy);
      await page.mouse.move(from.x, from.y); await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 4 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    const dragKey = async (locator: Locator, dx: number, cancel = false, duplicate = false) => {
      const box = (await locator.boundingBox())!;
      if (duplicate) await page.keyboard.down('Alt');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2, { steps: 4 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
      if (duplicate) await page.keyboard.up('Alt');
    };
    await page.locator('#mode-animate').click();
    assert.equal(await page.locator('#timeline-auto-key').isChecked(), true, 'Auto-key starts on');
    await page.locator('#timeline-auto-key').uncheck();
    await stageDrag(80, 70, 30, 10);
    assert.equal(await page.locator('#timeline-clip option').count(), 0, 'Manual preview does not create an empty clip');
    await page.locator('#timeline-insert-key').click();
    assert.equal(await page.locator('.timeline-key').count(), 1);
    assert.match(await page.locator('#timeline-stage-state').innerText(), /Unkeyed/);
    await page.locator('#timeline-property').selectOption('y');
    await page.locator('#timeline-insert-key').click();
    assert.equal(await page.locator('.timeline-key').count(), 2);
    assert.doesNotMatch(await page.locator('#timeline-stage-state').innerText(), /Unkeyed/);
    await page.locator('#undo').click(); await page.locator('#undo').click();
    await page.locator('#timeline-property').selectOption('x');
    await stageDrag(80, 70, 30, 10);
    await page.locator('#mode-setup').click();
    await page.locator('#preview-dialog [value="cancel"]').click();
    assert.equal(await page.locator('#mode-animate').getAttribute('aria-pressed'),'true');
    assert.match(await page.locator('#timeline-stage-state').innerText(), /Not saved/);
    await page.locator('#mode-setup').click();
    await page.locator('#preview-dialog [value="record"]').click();
    await page.locator('#mode-animate').click();
    assert.equal(await page.locator('.timeline-key').count(), 2);
    await page.locator('#undo').click();
    assert.equal(await page.locator('#timeline-clip option').count(), 0, 'Undo removes the manual first clip and keys together');
    await field(page, 'timeline-clip-name', 'Direct');
    await page.locator('#timeline-create').click();
    await page.locator('#timeline-set-key').click();
    await stageDrag(80, 70, 40, 20);
    await field(page,'timeline-key-value','0'); await page.locator('#timeline-insert-key').click();
    assert.equal(await page.locator('#timeline-override').isVisible(),false);
    await page.locator('#timeline-set-key').click();
    const savedDraft = page.waitForEvent('download');
    await page.locator('#save-project').click();
    const channels = JSON.parse(await readFile((await (await savedDraft).path())!,'utf8')).artboards[0].document.clips[0].tracks;
    assert.equal(channels[0].keys[0].value,0);
    assert.ok(Math.abs(channels[1].keys[0].value - 20) < .01);
    await page.locator('#undo').click();
    await stageDrag(80,70,40,20);
    await field(page,'timeline-key-value','120');
    await page.locator('#timeline-set-key').click();
    assert.equal(await page.locator('#timeline-key-value').inputValue(),'120');
    await page.locator('#timeline-property').selectOption('y');
    assert.ok(Math.abs(Number(await page.locator('#timeline-key-value').inputValue())-20)<.01);
    await page.locator('#timeline-property').selectOption('x');
    await page.locator('#undo').click(); await page.locator('#undo').click();
    await stageDrag(80, 70, 30, 10);
    assert.equal(await page.locator('.timeline-key').count(), 0, 'Manual stage preview does not author keys');
    assert.match(await page.locator('#timeline-stage-state').textContent() ?? '', /Unkeyed/);
    const saved = page.waitForEvent('download');
    await page.locator('#save-project').click();
    const download = await saved;
    const project = JSON.parse(await readFile((await download.path())!, 'utf8'));
    assert.deepEqual(project.artboards.find((board: {id:string}) => board.id === project.activeArtboardId).document.clips[0].tracks, [], 'Saving an unkeyed preview captures only authored clip state');
    await page.locator('#timeline-set-key').click();
    assert.equal(await page.locator('.timeline-key').count(), 2, 'A translate drag keys only X and Y');
    await page.locator('#undo').click();
    assert.equal(await page.locator('.timeline-key').count(), 0, 'A complete transform is one history entry');
    await page.locator('#redo').click();
    await page.locator('#timeline-auto-key').check();
    await field(page, 'timeline-frame', '24');
    await stageDrag(110, 80, 20, 0);
    assert.equal(await page.locator('.timeline-key[data-key-time="1"]').count(), 1, 'A horizontal drag keys only X');
    const history = await page.locator('#history-status').textContent();
    await stageDrag(130, 80, 10, 0, true);
    assert.equal(await page.locator('#history-status').textContent(), history, 'Cancelled stage gestures preserve history');
    await page.locator('#undo').click();
    assert.equal(await page.locator('.timeline-key[data-key-time="1"]').count(), 0, 'Auto-key is one undo for all channels');
    await page.locator('#redo').click();

    const x0 = page.locator('.timeline-key[data-track-index="0"][data-key-time="0"]');
    const y0 = page.locator('.timeline-key[data-track-index="1"][data-key-time="0"]');
    await x0.click(); await y0.click({ modifiers: ['Shift'] });
    assert.equal(await page.locator('.timeline-key[aria-pressed="true"]').count(), 2);
    await dragKey(x0, 60);
    assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(), 2, 'Spatial multi-key drag snaps to frame time');
    await page.locator('#undo').click();
    await x0.click();
    await dragKey(x0, 60, true);
    assert.equal(await x0.count(), 1, 'Escape restores the exact source key times');
    await dragKey(x0, 60, false, true);
    assert.equal(await page.locator('.timeline-key[data-track-index="0"][data-key-time="0.5"]').count(), 1, 'Alt-drag duplicates');
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('.timeline-key[data-track-index="0"][data-key-time="0.5"]').count(), 0);

    await x0.click();
    const handle = (await page.locator('#timeline-curve [data-curve-handle="0"]').boundingBox())!;
    const beforeCurve = await page.locator('#history-status').textContent();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 20, handle.y + handle.height / 2 - 20, { steps: 3 });
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'linear');
    assert.equal(await page.locator('#history-status').textContent(), beforeCurve, 'Cancelling curve edits preserves history');
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 20, handle.y + handle.height / 2 - 20, { steps: 3 }); await page.mouse.up();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'cubic');
    await page.locator('#undo').click();
    await x0.click();
    assert.equal(await page.locator('#timeline-easing').inputValue(), 'linear');
    await field(page, 'timeline-zoom', '240');
    const ruler = (await page.locator('.timeline-ruler-ticks').boundingBox())!;
    await page.mouse.click(ruler.x + 123, ruler.y + ruler.height / 2);
    assert.equal(Number(await page.locator('#timeline-frame').inputValue()), 12, 'Ruler scrub snaps to nearest frame');
    await page.locator('#timeline-snap').uncheck();
    await page.mouse.click(ruler.x + 123, ruler.y + ruler.height / 2);
    assert.ok(Math.abs(Number(await page.locator('#timeline-seconds').inputValue()) - 0.5125) < 1e-6);
    await page.locator('#timeline-snap').check();
    await page.mouse.click(ruler.x + 120, ruler.y + ruler.height / 2);
    for (const mode of ['rotate', 'scale']) {
      const handle = (await page.locator(`[data-transform-handle="${mode}"]`).first().boundingBox())!;
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2 + (mode === 'rotate' ? 30 : -20), handle.y + handle.height / 2 - 20, { steps: 4 }); await page.mouse.up();
      // Centered handles store a pivot instead of translation keys.
      assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(), mode === 'rotate' ? 1 : 2, `${mode} keys only changed channels`);
      await page.locator('#undo').click();
      assert.equal(await page.locator('.timeline-key[data-key-time="0.5"]').count(), 0, `${mode} is one undo`);
    }
    await page.locator('#mode-setup').click();
    const originalCenter = await stagePoint(80, 70);
    await page.mouse.click(originalCenter.x, originalCenter.y);
    const bounds = await page.locator('#selection-outline').evaluate(element => ({ x: Number(element.getAttribute('x')) + Number(element.getAttribute('width')) / 2, y: Number(element.getAttribute('y')) + Number(element.getAttribute('height')) / 2 }));
    near(bounds, { x: 80, y: 70 });
    assert.deepEqual(errors, []);
    await mkdir('.proof', { recursive: true });
    await page.locator('#mode-animate').click();
    await page.screenshot({ path: '.proof/timeline-visual-stage.png' });
  } finally { await browser.close(); await server.close(); }
});

test('keyframe editor: named object groups, summary drag, box select, wheel zoom and graph key/handle editing', { timeout: 30000 }, async () => {
  const server = await startEditorServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1100 } });
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles({ name: 'stage.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="220"><rect id="moving" aria-label="Box" x="50" y="50" width="60" height="40" fill="#f80"/></svg>') });
    await page.locator('#status').filter({ hasText: 'Imported' }).waitFor();
    const stagePoint = async (x: number, y: number) => page.locator('#stage-camera').evaluate((element, p) => {
      const point = new DOMPoint(p.x, p.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!);
      return { x: point.x, y: point.y };
    }, { x, y });
    const stageDrag = async (x: number, y: number, dx: number, dy: number) => {
      const from = await stagePoint(x, y), to = await stagePoint(x + dx, y + dy);
      await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps: 4 }); await page.mouse.up();
    };
    await page.locator('#mode-animate').click();
    // Opening the timeline resizes the canvas; it refits on the next frame.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    // A provisional clip belongs to the drag, including when a redo branch exists.
    await stageDrag(80, 70, 30, 10);
    assert.equal(await page.locator('#timeline-clip option').count(), 1, 'First drag creates a clip');
    const message = () => page.locator('#status').innerText();
    assert.equal(await message(), 'Artwork keyed at 0 s.');
    assert.equal(await page.locator('.timeline-key').count(), 2);
    await page.locator('#undo').click();
    assert.equal(await page.locator('#timeline-clip option').count(), 0, 'One undo removes keys and clip');
    const from = await stagePoint(80, 70), to = await stagePoint(100, 85);
    await page.mouse.move(from.x, from.y); await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.equal(await page.locator('#timeline-clip option').count(), 0);
    await page.locator('#redo').click();
    assert.equal(await page.locator('.timeline-key').count(), 2, 'Cancelled first drag preserves redo');
    await field(page, 'timeline-frame', '24');
    await stageDrag(110, 80, 20, 20);
    assert.equal(await page.locator('.timeline-group-name').innerText(), 'Box', 'Object rows show names, not IDs');
    assert.deepEqual(await page.locator('.timeline-channel-name').allInnerTexts(), ['X', 'Y']);
    assert.match(await page.locator('#timeline-target').innerText(), /Artwork · Box/);
    // Collapse hides channel rows; the object row keeps one summary diamond per keyed time.
    await page.locator('[data-group-toggle]').click();
    assert.equal(await page.locator('.timeline-channel').count(), 0);
    assert.equal(await page.locator('.timeline-summary').count(), 2);
    const summary = page.locator('.timeline-summary[data-summary-time="1"]'), box = (await summary.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 }); await page.mouse.up();
    assert.equal(await page.locator('.timeline-summary[data-summary-time="1.5"]').count(), 1, 'Summary drag moves every channel at that time');
    assert.equal(await message(), '2 keys moved.');
    await page.locator('[data-group-toggle]').click();
    assert.equal(await page.locator('.timeline-key[data-key-time="1.5"]').count(), 2);
    assert.equal(await page.locator('#timeline-frame').inputValue(),'36');
    // Box-select the two keys at 1.5 s.
    const lanes = (await page.locator('.timeline-channel .timeline-track-keys').first().boundingBox())!;
    const late = (await page.locator('.timeline-key[data-key-time="1.5"]').first().boundingBox())!;
    await page.mouse.move(late.x - 10, lanes.y + 2); await page.mouse.down();
    await page.mouse.move(late.x + late.width + 10, lanes.y + lanes.height * 2 - 2, { steps: 4 }); await page.mouse.up();
    assert.equal(await page.locator('.timeline-key[aria-pressed="true"]').count(), 2);
    assert.match(await page.locator('#timeline-selected-count').innerText(), /2 keys selected/);
    // Ctrl + wheel zooms time.
    const before = Number(await page.locator('#timeline-zoom').inputValue());
    await page.mouse.move(late.x, late.y); await page.keyboard.down('Control'); await page.mouse.wheel(0, -300); await page.keyboard.up('Control');
    assert.ok(Number(await page.locator('#timeline-zoom').inputValue()) > before);
    // Graph editor: drag the selected X key down raises its value; apply cubic easing and drag a handle.
    await page.locator('.timeline-key[data-track-index="0"][data-key-time="0"]').click();
    await page.locator('#timeline-easing').selectOption('cubic'); await page.locator('#timeline-apply-keys').click();
    await page.locator('#timeline-graph-toggle').click();
    assert.equal(await page.locator('.timeline-graph-curve').count(), 1);
    const handle = page.locator('[data-graph-handle="1"]'), hb = (await handle.boundingBox())!;
    const easingBefore = await page.locator('#timeline-cubic-x1').inputValue();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2); await page.mouse.down();
    await page.mouse.move(hb.x + hb.width / 2 + 40, hb.y + hb.height / 2, { steps: 4 }); await page.mouse.up();
    assert.notEqual(await page.locator('#timeline-cubic-x1').inputValue(), easingBefore, 'Dragging a curve handle edits the cubic easing');
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Edit animation easing');
    assert.equal(await message(), 'Easing changed.');
    const point = page.locator('[data-graph-key]').last();
    await point.click();
    const pb = (await point.boundingBox())!, valueBefore = Number(await page.locator('#timeline-key-value').inputValue());
    await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2); await page.mouse.down();
    await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2 - 30, { steps: 4 }); await page.mouse.up();
    assert.ok(Number(await page.locator('#timeline-key-value').inputValue()) > valueBefore, 'Dragging a graph key up raises its value');
    assert.equal(await message(), 'Key updated.');
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Edit animation key');
    await page.locator('#undo').click();
    assert.equal(Number(await page.locator('#timeline-key-value').inputValue()), valueBefore);
    const source = (await point.boundingBox())!, occupied = (await page.locator('[data-graph-key]').first().boundingBox())!;
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2); await page.mouse.down();
    await page.mouse.move(occupied.x + occupied.width / 2, occupied.y + occupied.height / 2, { steps: 5 });
    await page.mouse.up();
    assert.equal(await point.getAttribute('data-key-time'), '1.5', 'Dropping on another key rolls back intermediate graph previews');
    assert.equal(await page.locator('#redo').isEnabled(), true, 'An invalid graph drag keeps redo');
    await page.mouse.move(source.x + source.width/2,source.y + source.height/2);
    await page.mouse.down();
    await page.mouse.move(source.x + source.width/2 - Number(await page.locator('#timeline-zoom').inputValue())/2,source.y + source.height/2,{steps:5});
    await page.mouse.up();
    assert.equal(await page.locator('#timeline-frame').inputValue(),'24');
    // The object name selects its artwork.
    await page.locator('#timeline-graph-toggle').click();
    await page.locator('.timeline-group-name').click();
    assert.equal(await page.locator('#hierarchy [aria-selected="true"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
