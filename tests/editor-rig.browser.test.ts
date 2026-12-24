import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

async function withRigEditor(run: (page:Page) => Promise<void>): Promise<void> {
  const server = await startEditorServer();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({viewport:{width:1600,height:1040},deviceScaleFactor:1});
    page.setDefaultTimeout(4000);
    const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/stroked-arm.svg',import.meta.url)));
    await page.locator('#status').filter({hasText:'Imported'}).waitFor();
    await run(page);
    assert.deepEqual(errors,[]);
  } finally { try { await browser?.close(); } finally { await server.close(); } }
}
async function screenPoint(page:Page,x:number,y:number) {
  return page.locator('#stage-camera').evaluate((element,p) => {
    const m = (element as SVGGraphicsElement).getScreenCTM();
    if (!m) throw new Error('Missing stage camera');
    const result = new DOMPoint(p.x,p.y).matrixTransform(m); return {x:result.x,y:result.y};
  },{x,y});
}
async function draw(page:Page,start:{x:number;y:number},end:{x:number;y:number},cancel=false): Promise<void> {
  const a = await screenPoint(page,start.x,start.y),b = await screenPoint(page,end.x,end.y);
  await page.mouse.move(a.x,a.y); await page.mouse.down();
  await page.mouse.move(b.x,b.y,{steps:5});
  if (cancel) await page.keyboard.press('Escape');
  await page.mouse.up();
}
/** Showing or hiding the timeline refits the canvas on a later frame. */
async function settled(page:Page): Promise<void> {
  await page.evaluate(() => new Promise<void>(resolve => {
    const camera = document.getElementById('stage-camera')!; let last = '',still = 0;
    const step = () => { const now = camera.getAttribute('transform')!; still = now === last ? still+1 : 0; last = now; if (still > 5) resolve(); else requestAnimationFrame(step); };
    step();
  }));
}
async function boneIds(page:Page): Promise<string[]> {
  return page.locator('#skeleton-tree [role="treeitem"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!));
}
async function waitBones(page:Page,count:number): Promise<void> {
  await page.waitForFunction(count => document.querySelectorAll('#skeleton-tree [role="treeitem"]').length === count,count);
}
async function choose(page:Page,id:string): Promise<void> {
  await page.locator('#skeleton-tree [data-bone-id="'+id+'"] > .tree-row').click();
  await page.locator('#bone-name').waitFor();
}
async function rename(page:Page,name:string): Promise<void> {
  await page.locator('#bone-name').fill(name); await page.locator('#bone-name').press('Enter');
  await page.locator('#selection-name').filter({hasText:name}).waitFor();
}
async function point(page:Page,id:string,part:'joint'|'tip'): Promise<{x:number;y:number}> {
  // A camera refit replaces the circles. Resolve and measure one in the same frame.
  return page.locator('#skeleton-overlay').evaluate((overlay,{id,part}) => {
    const shape = overlay.querySelector<SVGGraphicsElement>(`circle[data-bone-id="${id}"][data-bone-part="${part}"]`)!;
    const box = shape.getBBox();
    const screen = shape.getScreenCTM(),camera = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    if (!screen || !camera.getScreenCTM()) throw new Error('Missing bone transform');
    const p = new DOMPoint(box.x+box.width/2,box.y+box.height/2).matrixTransform(screen).matrixTransform(camera.getScreenCTM()!.inverse());
    return {x:p.x,y:p.y};
  },{id,part});
}
function near(actual:{x:number;y:number},expected:{x:number;y:number}): void {
  assert.ok(Math.hypot(actual.x-expected.x,actual.y-expected.y) < 0.1,JSON.stringify({actual,expected}));
}
async function artwork(page:Page): Promise<unknown> {
  return page.locator('#stage [data-node-id]').evaluateAll(elements => elements.map(element => ({
    id:element.getAttribute('data-node-id'),transform:element.getAttribute('transform'),path:element.getAttribute('d'),
    opacity:element.getAttribute('opacity'),clip:element.getAttribute('clip-path'),
  })));
}

test('draw a connected skeleton, pose a parent, hide/show, and reset without changing artwork or rest', {timeout:30000},async () => {
  await withRigEditor(async page => {
    const originalArt = await artwork(page);
    await page.locator('#new-root-bone').click();
    await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    const root = (await boneIds(page))[0]!;
    await rename(page,'Upper arm');
    await draw(page,{x:100,y:80},{x:150,y:80}); await waitBones(page,2);
    const child = (await boneIds(page)).find(id => id !== root)!;
    await rename(page,'Forearm');
    assert.equal(await page.locator('#bone-parent').inputValue(),root);
    near(await point(page,root,'joint'),{x:40,y:80}); near(await point(page,root,'tip'),{x:100,y:80});
    near(await point(page,child,'joint'),{x:100,y:80}); near(await point(page,child,'tip'),{x:150,y:80});
    await page.locator('#mode-pose').click();
    assert.equal(await page.locator('#mode-pose').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#new-root-bone').isDisabled(),true);
    assert.equal(await page.locator('#bone-length').isDisabled(),false);
    await choose(page,root);
    await page.locator('#bone-rotation').fill('90'); await page.locator('#bone-rotation').press('Enter');
    near(await point(page,root,'joint'),{x:40,y:80}); near(await point(page,root,'tip'),{x:40,y:140});
    near(await point(page,child,'joint'),{x:40,y:140}); near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#bone-length').fill('90'); await page.locator('#bone-length').press('Enter');
    near(await point(page,root,'tip'),{x:40,y:170});
    near(await point(page,child,'joint'),await point(page,root,'tip'));
    await page.locator('#undo').click();
    near(await point(page,root,'tip'),{x:40,y:140});
    await page.locator('#tool-select').click();
    await draw(page,{x:40,y:140},{x:70,y:180});
    // Aiming keeps the 60-unit length; only Shift stretches.
    const reach = 60/Math.hypot(30,100);
    near(await point(page,root,'tip'),{x:40+30*reach,y:80+100*reach});
    await page.locator('#undo').click();
    await page.keyboard.down('Shift'); await draw(page,{x:40,y:140},{x:70,y:180}); await page.keyboard.up('Shift');
    near(await point(page,root,'tip'),{x:70,y:180});
    near(await point(page,child,'joint'),await point(page,root,'tip'));
    await page.locator('#undo').click();
    near(await point(page,root,'tip'),{x:40,y:140});
    assert.deepEqual(await artwork(page),originalArt,'Bones remain unbound: posing must not change imported artwork');
    await page.locator('#mode-setup').click();
    near(await point(page,root,'tip'),{x:100,y:80}); near(await point(page,child,'tip'),{x:150,y:80});
    assert.ok(Math.abs(Number(await page.locator('#bone-rotation').inputValue())) < 0.01,'Setup still shows authored rest rotation');
    await page.locator('#mode-pose').click();
    near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#toggle-skeleton').click();
    assert.equal(await page.locator('#skeleton-overlay').isVisible(),false);
    assert.equal(await page.locator('#bone-rotation').isDisabled(),true);
    await page.locator('#toggle-skeleton').click();
    near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#pose-copy').click();
    await page.locator('#mode-setup').click(); await rename(page,'Renamed upper arm');
    await page.locator('#mode-pose').click();
    assert.equal(await page.locator('#pose-paste').isEnabled(),true);
    await page.locator('#reset-pose').click();
    near(await point(page,root,'tip'),{x:100,y:80}); near(await point(page,child,'tip'),{x:150,y:80});
    await page.locator('#undo').click(); near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#redo').click(); near(await point(page,child,'tip'),{x:150,y:80});
    await page.locator('#pose-paste').click(); near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#pose-new-clip').click();
    await page.locator('#timeline-panel').waitFor(); near(await point(page,child,'tip'),{x:40,y:190});
    await page.locator('#timeline-frame').fill('24'); await page.locator('#timeline-frame').press('Tab');
    await page.locator('#mode-pose').click(); await page.locator('#reset-pose').click();
    await page.locator('#pose-record').click(); near(await point(page,child,'tip'),{x:150,y:80});
    await page.locator('#timeline-frame').fill('0'); await page.locator('#timeline-frame').press('Tab');
    near(await point(page,child,'tip'),{x:40,y:190});
    assert.deepEqual(await artwork(page),originalArt);
    await page.locator('#mode-setup').click(); await page.locator('#tool-select').click();
    await page.locator('#skeleton-overlay circle[data-bone-id="'+root+'"][data-bone-part="joint"]').click();
    assert.match(await page.locator('#inspector-panel').innerText(),/joint/i,'Joints can be selected independently of bodies');
  });
});

test('IK follows the dragged tip, bends either way, keys its target and survives undo', {timeout:30000},async () => {
  await withRigEditor(async page => {
    const el = (id:string) => page.locator('#'+id);
    await el('new-root-bone').click();
    await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    const root = (await boneIds(page))[0]!; await rename(page,'Upper arm');
    assert.equal(await el('bone-ik').count(),0,'A root bone has no parent to bend');
    await draw(page,{x:100,y:80},{x:150,y:80}); await waitBones(page,2);
    const child = (await boneIds(page)).find(id => id !== root)!; await rename(page,'Forearm');
    await el('tool-select').click();
    await el('ik-add').click(); await waitBones(page,3);
    const target = (await boneIds(page)).find(id => id !== root && id !== child)!;
    near(await point(page,target,'joint'),{x:150,y:80});
    assert.deepEqual(await el('ik-target').locator('option').allTextContents(),['Forearm target']);

    await el('mode-pose').click();
    near(await point(page,child,'tip'),{x:150,y:80});
    await draw(page,{x:150,y:80},{x:110,y:120});
    near(await point(page,child,'tip'),{x:110,y:120}); near(await point(page,root,'joint'),{x:40,y:80});
    assert.equal(await el('selection-name').textContent(),'Forearm target');
    const clockwise = await point(page,root,'tip');
    await el('ik-bend').selectOption('-1');
    const other = await point(page,root,'tip');
    near(await point(page,child,'tip'),{x:110,y:120});
    // The elbow lands mirrored across the line from the shoulder to the target.
    const side = (p:{x:number;y:number}) => 70*(p.y-80)-40*(p.x-40);
    assert.ok(side(clockwise) < 0 && Math.abs(side(clockwise)+side(other)) < 20,JSON.stringify({clockwise,other}));
    await el('undo').click(); near(await point(page,root,'tip'),clockwise);
    await choose(page,child); assert.equal(await el('bone-rotation').isDisabled(),true);
    await page.screenshot({path:fileURLToPath(new URL('../.proof/editor-ik.png',import.meta.url))});

    await el('pose-new-clip').click(); await el('timeline-panel').waitFor(); await settled(page);
    near(await point(page,child,'tip'),{x:110,y:120});
    await el('timeline-frame').fill('24'); await el('timeline-frame').press('Tab');
    await draw(page,{x:110,y:120},{x:90,y:130});
    near(await point(page,child,'tip'),{x:90,y:130});
    await el('timeline-frame').fill('0'); await el('timeline-frame').press('Tab'); near(await point(page,child,'tip'),{x:110,y:120});
    await el('timeline-frame').fill('12'); await el('timeline-frame').press('Tab'); near(await point(page,child,'tip'),{x:100,y:125});

    // Keying the blend hands the limb back to its own rotations, which can then be dragged directly.
    const channel = el('timeline-property'),blendOption = channel.locator('option[value="ikMix"]');
    assert.equal(await blendOption.isDisabled(),true,'The target itself has no blend');
    await page.locator('#skeleton-tree [data-bone-id="'+child+'"] > .tree-row').click();
    await channel.selectOption('ikMix'); assert.equal(await el('timeline-key-value').inputValue(),'1');
    await el('timeline-insert-key').click();
    await el('timeline-frame').fill('24'); await el('timeline-frame').press('Tab');
    await el('timeline-key-value').fill('0'); await el('timeline-insert-key').click();
    near(await point(page,child,'tip'),{x:150,y:80});
    await draw(page,{x:150,y:80},{x:100,y:130});
    near(await point(page,child,'tip'),{x:100,y:130});
    await el('timeline-frame').fill('12'); await el('timeline-frame').press('Tab'); near(await point(page,child,'tip'),{x:100,y:125});

    await el('mode-setup').click(); await choose(page,child);
    await el('ik-mix').fill('40'); await el('ik-mix').press('Tab');
    assert.equal(await el('ik-mix').inputValue(),'40');
    await el('mode-pose').click(); await choose(page,child); assert.equal(await el('bone-rotation').isDisabled(),false);
    await el('mode-setup').click();
    await el('ik-remove').click(); assert.equal(await el('ik-add').count(),1);
    await el('undo').click(); assert.equal(await el('ik-remove').count(),1);
  });
});

test('the keyboard can build a chain, rename without moving anything, and keep its place on timeline keys', async () => {
  await withRigEditor(async page => {
    const el = (id:string) => page.locator('#'+id),press = (key:string) => page.keyboard.press(key);
    const focused = () => page.evaluate(() => document.activeElement?.closest('[role="treeitem"]')?.getAttribute('aria-label') ?? document.activeElement?.id ?? '');
    await el('new-root-bone').focus(); await press('Enter'); await waitBones(page,1);
    assert.match((await el('status').textContent())!,/^Root bone placed/); assert.equal(await focused(),'Bone 1');
    const root = (await boneIds(page))[0]!,start = await point(page,root,'joint'),end = await point(page,root,'tip');
    // Measured through float32 screen matrices, so the rounding depends on where the stage sits.
    assert.ok(end.x > start.x && Math.abs(end.y-start.y) < 1e-4);
    await el('add-child-bone').focus(); await press('Enter'); await waitBones(page,2); assert.equal(await focused(),'Bone 2');
    const child = (await boneIds(page))[1]!; near(await point(page,child,'joint'),end); near(await point(page,child,'tip'),{x:2*end.x-start.x,y:end.y});

    // F2 returns to the row, so arrows browse instead of nudging.
    await press('F2'); await page.keyboard.type('Elbow'); await press('Enter'); assert.equal(await focused(),'Elbow');
    await press('ArrowUp'); assert.equal(await focused(),'Bone 1'); near(await point(page,child,'joint'),end);
    await press('F2'); await press('Escape'); assert.equal(await focused(),'Bone 1');
    const art = page.locator('#hierarchy [role="treeitem"]').nth(1); await art.locator(':scope > .tree-row').click();
    const before = await artwork(page),name = await art.getAttribute('aria-label');
    await press('F2'); await page.keyboard.type('Renamed'); await press('Enter'); assert.equal(await focused(),'Renamed');
    await press('ArrowUp'); await press('ArrowDown'); await press('F2'); await press('Escape'); assert.equal(await focused(),'Renamed');
    assert.deepEqual(await artwork(page),before,`${name} did not move`);

    // Selecting a key or a summary diamond keeps the focus there; deleting it leaves the timeline focused.
    await el('mode-animate').click(); await el('timeline-create').click();
    await page.locator('#skeleton-tree [data-bone-id="'+child+'"] > .tree-row').click(); await el('timeline-property').selectOption('rotation');
    await el('timeline-frame').fill('24'); await press('Tab'); await el('timeline-key-value').fill('40'); await press('Enter');
    const key = page.locator('.timeline-key[data-key-time="1"]'),current = () => page.evaluate(() => (document.activeElement as HTMLElement).dataset.key ?? (document.activeElement as HTMLElement).dataset.summary ?? document.activeElement!.id);
    await key.first().focus(); const id = await current(); await press('Enter'); assert.equal(await current(),id);
    await press('Shift+F10'); await page.getByRole('menuitem',{name:'Delete keys'}).waitFor(); await press('Escape'); assert.equal(await current(),id);
    const diamond = page.locator('[data-summary][data-summary-time="1"]'); await diamond.focus(); const summary = await current();
    await press('Enter'); assert.equal(await current(),summary); assert.match(await el('timeline-panel').innerText(),/1 key selected/);
    await key.first().focus(); await press('Delete'); assert.equal(await key.count(),0); assert.equal(await current(),'timeline-panel');
  });
});

test('a pose made in the Pose tab is offered in Animate until it is recorded', async () => {
  await withRigEditor(async page => {
    const el = (id:string) => page.locator('#'+id), keys = page.locator('.timeline-key');
    await el('new-root-bone').click(); await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    const id = (await boneIds(page))[0]!;
    await el('mode-pose').click(); await page.locator('#skeleton-tree .tree-row').first().click();
    await el('bone-rotation').fill('90'); await el('bone-rotation').press('Tab');
    await el('mode-animate').click(); assert.match((await el('status').textContent())!,/pose from the Pose tab/);
    // The empty frame shows no pose, so a new clip takes the waiting one.
    await el('pose-new-clip').click(); near(await point(page,id,'tip'),{x:40,y:140}); assert.equal(await el('pose-use').isVisible(),false);
    await el('mode-pose').click(); await el('bone-rotation').fill('180'); await el('bone-rotation').press('Tab'); await el('mode-animate').click();
    await el('timeline-frame').fill('24'); await el('timeline-frame').press('Tab');
    await el('pose-use').click(); near(await point(page,id,'tip'),{x:-20,y:80}); assert.equal(await el('pose-use').isVisible(),false);
    assert.equal(await page.locator('.timeline-key[data-key-time="1"]').count() > 0,true);
    // A posed frame is what "New clip from pose" saves, even with another pose waiting.
    await el('mode-pose').click(); await el('bone-rotation').fill('30'); await el('bone-rotation').press('Tab'); await el('mode-animate').click();
    await el('pose-new-clip').click(); near(await point(page,id,'tip'),{x:-20,y:80}); assert.equal(await el('pose-use').isVisible(),true); assert.ok(await keys.count() > 0);
  });
});

test('copying an unwrapped turn through Pose does not spin backward when recorded', async () => {
  await withRigEditor(async page => {
    const click = (id:string) => page.locator('#'+id).click();
    const set = async (id:string,value:string) => {
      await page.locator('#'+id).fill(value);
      await page.locator('#'+id).press('Tab');
    };
    await click('new-root-bone'); await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    await click('mode-animate'); await click('timeline-create');
    await page.locator('#timeline-property').selectOption('rotation');
    await set('timeline-frame','24'); await set('timeline-key-value','445'); await click('timeline-insert-key');
    await click('pose-copy'); await set('timeline-frame','36'); await click('pose-paste');
    await click('mode-pose'); await click('pose-paste'); await click('pose-record');
    await set('timeline-frame','30');
    assert.equal(await page.locator('#timeline-key-value').inputValue(),'445');
    await set('timeline-frame','36'); await click('mode-pose');
    await set('bone-rotation','90'); await click('pose-record');
    assert.equal(await page.locator('#timeline-key-value').inputValue(),'450');
  });
});

test('length, parenting, safe names, subtree deletion and cancelled drafts share structural undo', {timeout:30000},async () => {
  await withRigEditor(async page => {
    const originalArt = await artwork(page);
    await page.locator('#new-root-bone').click(); await draw(page,{x:40,y:80},{x:100,y:80}); await waitBones(page,1);
    const root = (await boneIds(page))[0]!; await rename(page,'Root');
    await draw(page,{x:100,y:80},{x:150,y:80}); await waitBones(page,2);
    const child = (await boneIds(page)).find(id => id !== root)!; await rename(page,'Child');
    await choose(page,root);
    const descendantOption = page.locator('#bone-parent option[value="'+child+'"]');
    assert.equal(await descendantOption.isDisabled(),true,'A descendant cannot become the parent');
    await page.locator('#bone-length').fill('90'); await page.locator('#bone-length').press('Enter');
    near(await point(page,root,'tip'),{x:130,y:80}); near(await point(page,child,'joint'),{x:130,y:80});
    near(await point(page,child,'tip'),{x:180,y:80});
    await page.locator('#undo').click(); near(await point(page,child,'joint'),{x:100,y:80});
    await page.locator('#redo').click(); near(await point(page,child,'joint'),{x:130,y:80});
    await page.locator('#new-root-bone').click(); await draw(page,{x:190,y:110},{x:230,y:110}); await waitBones(page,3);
    const detached = (await boneIds(page)).find(id => id !== root && id !== child)!;
    await page.locator('#undo').click(); await waitBones(page,2);
    await page.locator('#redo').click(); await waitBones(page,3);
    assert.ok((await boneIds(page)).includes(detached),'Undo/redo restores stable bone identity');
    const hostileName = '<img src=x onerror=alert(1)> & root';
    await rename(page,hostileName);
    assert.equal(await page.locator('#skeleton-tree img, #inspector-panel img, #skeleton-tree [onerror]').count(),0);
    await choose(page,child);
    const before = await point(page,child,'joint'),tip = await point(page,child,'tip');
    await page.locator('#bone-parent').selectOption(detached);
    assert.equal(await page.locator('#bone-parent').inputValue(),detached);
    near(await point(page,child,'joint'),before); near(await point(page,child,'tip'),tip);
    await choose(page,detached);
    assert.equal(await page.locator('#bone-parent option[value="'+child+'"]').isDisabled(),true);
    await page.locator('#delete-bone').click(); await waitBones(page,1);
    assert.deepEqual(await boneIds(page),[root]);
    await page.locator('#undo').click(); await waitBones(page,3);
    assert.ok((await boneIds(page)).includes(child)); assert.ok((await boneIds(page)).includes(detached));
    await page.locator('#redo').click(); await waitBones(page,1);
    await choose(page,root);
    const beforeHiddenDelete = await page.locator('#undo').getAttribute('title');
    await page.locator('#toggle-skeleton').click();
    await page.keyboard.press('Delete');
    assert.deepEqual(await boneIds(page),[root],'A hidden skeleton protects the selected bone from keyboard deletion');
    assert.equal(await page.locator('#undo').getAttribute('title'),beforeHiddenDelete);
    assert.equal(await page.locator('#status').innerText(),'Show the skeleton to edit bones.');
    await page.locator('#toggle-skeleton').click();
    await page.locator('#new-root-bone').click();
    const history = await page.locator('#undo').getAttribute('title');
    await draw(page,{x:30,y:20},{x:70,y:20},true);
    await waitBones(page,1); assert.equal(await page.locator('#undo').getAttribute('title'),history,'Cancelled draft records no bone or undo entry');
    assert.deepEqual(await artwork(page),originalArt);
  });
});

test('a detached child joint dropped near its parent tip snaps back on and follows parent length again', {timeout:30000},async () => {
  await withRigEditor(async page => {
    await page.locator('#new-root-bone').click(); await draw(page,{x:60,y:110},{x:140,y:110});
    await page.locator('#tool-bone').click(); await draw(page,{x:140,y:110},{x:220,y:110});
    const [parent,child] = await boneIds(page);
    await page.locator('#tool-select').click();
    const joint = page.locator(`#skeleton-overlay [data-bone-id="${child}"][data-bone-part="joint"]`);
    const tip = page.locator(`#skeleton-overlay [data-bone-id="${parent}"][data-bone-part="tip"]`);
    const position = async (locator: typeof joint) => ({x:Number(await locator.getAttribute('cx')),y:Number(await locator.getAttribute('cy'))});
    // Dragging the elbow bends the parent in every mode, whichever bone is selected.
    for (const mode of ['setup','pose','animate']) for (const selected of [null,parent!,child!]) {
      await page.locator('#mode-'+mode).click();
      await settled(page);
      if (selected) await page.locator('#skeleton-tree [data-bone-id="'+selected+'"] > .tree-row').click(); else await page.keyboard.press('Escape');
      await draw(page,{x:140,y:110},{x:140,y:140});
      const elbow = await position(joint),end = await position(tip);
      assert.ok(Math.hypot(elbow.x-end.x,elbow.y-end.y) < 1e-6,`${mode} keeps the elbow connected`); assert.ok(end.y > 120,`${mode} bends the parent`);
      await page.locator('#undo').click();
    }
    await page.locator('#mode-setup').click(); await settled(page);
    // Alt detaches by 30 units; dropping just off the tip then snaps exactly onto it.
    await page.keyboard.down('Alt'); await draw(page,{x:140,y:110},{x:140,y:140}); await page.keyboard.up('Alt');
    assert.ok(Math.abs((await position(joint)).y-140) < 1e-4,'Drag detaches the joint by 30 units (pointer mapping is zoom-dependent float)');
    await draw(page,{x:140,y:140},{x:140.6,y:110.5});
    const snapped = await position(joint),tipPoint = await position(tip);
    assert.ok(Math.abs(snapped.x-tipPoint.x) < 1e-9 && Math.abs(snapped.y-tipPoint.y) < 1e-9,'Joint lands exactly on the parent tip');
    const body = await screenPoint(page,100,110); await page.mouse.click(body.x,body.y);
    assert.equal(await page.locator('#bone-name').inputValue(),'Bone 1');
    await page.locator('#bone-length').fill('100'); await page.locator('#bone-length').press('Enter');
    const moved = await position(joint),longer = await position(tip);
    assert.ok(moved.x > snapped.x+19,'The parent got longer');
    assert.ok(Math.abs(moved.x-longer.x) < 1e-6 && Math.abs(moved.y-longer.y) < 1e-6,'The reconnected child follows the longer parent');
  });
});
