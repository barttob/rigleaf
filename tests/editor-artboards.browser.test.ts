import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="10 20 200 150"><title>Artwork title</title><path id="shape" d="M20 30H90V80H20Z" fill="#f80"/></svg>';
async function field(page: Page,id: string,value: string): Promise<void> {
  await page.locator('#'+id).fill(value); await page.locator('#'+id).press('Tab');
}
async function save(page: Page): Promise<{text:string;project:any}> {
  const waiting = page.waitForEvent('download'); await page.locator('#save-project').click();
  const downloaded = await waiting,text = await readFile((await downloaded.path())!,'utf8');
  return {text,project:JSON.parse(text)};
}
async function importArtwork(page: Page,name = 'Artwork.svg',buffer = svg): Promise<void> {
  await page.locator('#svg-file').setInputFiles({name,mimeType:'image/svg+xml',buffer:Buffer.from(buffer)});
  await page.locator('#status').filter({hasText:/Imported|Placed/}).waitFor();
}

test('Place respects the canvas, root effects stay local, and fitted boards follow the timeline', async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}});
    page.setDefaultTimeout(4000); await page.goto(server.url);
    await page.locator('#add-artboard').click();
    const initialZoom = await page.locator('#zoom-value').innerText();
    await field(page,'artboard-width','1280'); await field(page,'artboard-height','720');
    assert.notEqual(await page.locator('#zoom-value').innerText(),initialZoom);
    const fitted = await page.locator('#zoom-value').innerText(); await page.locator('#zoom-fit').click();
    assert.equal(await page.locator('#zoom-value').innerText(),fitted);
    await field(page,'artboard-width','-1');
    assert.equal(await page.locator('#artboard-width').inputValue(),'1280');
    assert.notEqual(await page.locator('#artboard-width').getAttribute('aria-invalid'),'true');
    const place = async () => {
      const chooser = page.waitForEvent('filechooser'); await page.locator('#place-svg').click();
      await (await chooser).setFiles({name:'Extra.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg)});
      await page.locator('#status').filter({hasText:'Placed Extra.svg'}).waitFor();
    };
    await place(); assert.equal(await page.locator('#artboard-width').inputValue(),'1280');
    assert.equal(await page.locator('#artboard-height').inputValue(),'720');
    await importArtwork(page,'Clipped.svg','<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" opacity=".4" clip-path="url(#mask)"><defs><clipPath id="mask"><rect width="10" height="10"/></clipPath></defs><rect width="200" height="200"/></svg>');
    await page.locator('#status').filter({hasText:'Imported Clipped.svg'}).waitFor();
    await place();
    const root = (await save(page)).project.artboards[1].document.scene.root;
    assert.equal(root.clipPath,null); assert.equal(root.opacity,1);
    assert.ok(root.children[0].clipPath); assert.equal(root.children[0].opacity,0.4);
    assert.equal(root.children[1].opacity,1);
    await page.locator('#zoom-fit').click();
    await page.locator('#artboard-list').selectOption({index:0});
    await page.locator('#artboard-list').selectOption({index:1});
    const zoom = () => page.locator('#stage-camera').evaluate(el => (el as SVGGraphicsElement).getScreenCTM()!.a);
    const full = await zoom(); await page.locator('#mode-animate').click();
    await page.waitForFunction(value => (document.getElementById('stage-camera') as unknown as SVGGraphicsElement).getScreenCTM()!.a < value,full);
    const divider = page.locator('#timeline-separator'), old = await zoom();
    await divider.press('Home');
    await page.waitForFunction(value => (document.getElementById('stage-camera') as unknown as SVGGraphicsElement).getScreenCTM()!.a > value,old);
    await page.locator('#zoom-in').click(); const manual = await zoom();
    await page.locator('#artboard-list').selectOption({index:0});
    await page.locator('#artboard-list').selectOption({index:1});
    await page.locator('#mode-setup').click(); assert.equal(await zoom(),manual);
  } finally { await browser.close(); await server.close(); }
});
test('empty startup boards support structural history, typed and scrubbed extent edits', {timeout:30000},async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1680,height:1100}});
    page.setDefaultTimeout(4000); const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#add-artboard').click();
    assert.equal(await page.locator('#artboard-list option').count(),1);
    assert.equal(await page.locator('#undo').isDisabled(),true);
    assert.equal(await page.locator('#delete-artboard').isDisabled(),true);
    await field(page,'artboard-name','Blank canvas');
    await field(page,'artboard-width','640'); await field(page,'artboard-height','480');
    await page.locator('#duplicate-artboard').click();
    assert.equal(await page.locator('#artboard-list option').count(),2);
    assert.equal(await page.locator('#artboard-name').inputValue(),'Blank canvas copy');
    const height = page.locator('#artboard-height'),box = (await height.boundingBox())!;
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2); await page.mouse.down();
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2-24,{steps:6}); await page.mouse.up();
    assert.equal(await height.inputValue(),'492');
    await page.locator('#undo').click(); assert.equal(await height.inputValue(),'480','Scrub is one undo');
    // Deletion asks in-app first; Cancel keeps the board, and the dialog points at Undo.
    page.on('dialog',dialog => assert.fail('unexpected browser dialog: '+dialog.message()));
    await page.locator('#delete-artboard').click();
    await page.locator('#confirm-dialog[open]').waitFor();
    assert.match(await page.locator('#confirm-title').textContent() ?? '',/Delete artboard “Blank canvas copy”/);
    assert.match(await page.locator('#confirm-message').textContent() ?? '',/Undo \((Ctrl\+|⌘)Z\) restores it/);
    await page.locator('#confirm-cancel').click();
    assert.equal(await page.locator('#artboard-list option').count(),2);
    await page.locator('#delete-artboard').click(); await page.locator('#confirm-accept').click();
    await page.locator('#status').filter({hasText:'Deleted artboard Blank canvas copy'}).waitFor();
    assert.equal(await page.locator('#artboard-list option').count(),1);
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Delete artboard');
    // Undo restores the deleted board with its name and size; redo deletes it again without asking.
    await page.locator('#undo').click(); assert.equal(await page.locator('#artboard-list option').count(),2);
    assert.equal(await page.locator('#artboard-name').inputValue(),'Blank canvas copy');
    assert.equal(await page.locator('#artboard-height').inputValue(),'480');
    await page.locator('#redo').click(); assert.equal(await page.locator('#artboard-list option').count(),1);
    assert.equal(await page.locator('#confirm-dialog').getAttribute('open'),null);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z'); assert.equal(await page.locator('#artboard-list option').count(),2);
    await page.locator('#undo').click(); assert.equal(await page.locator('#artboard-list option').count(),1,'Undo duplicate follows delete undo');
    await page.locator('#redo').click(); assert.equal(await page.locator('#artboard-list option').count(),2);
    const saved = await save(page);
    assert.equal(saved.project.version,2); assert.equal(saved.project.artboards.length,2);
    assert.ok(saved.project.artboards.every((board:any) => board.document.scene.root.children.length === 0));
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('appended SVG boards retain artwork, rig, clips, view and selection across switch, resize, open and recovery',{timeout:30000},async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1680,height:1100}});
    page.setDefaultTimeout(4000); const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await importArtwork(page);
    assert.equal(await page.locator('#undo').isDisabled(),true,'First import is a baseline');
    const first = await page.locator('#artboard-list').inputValue();
    await page.locator('#new-root-bone').click();
    const points = await page.locator('#stage-camera').evaluate(element => {
      const matrix = (element as SVGGraphicsElement).getScreenCTM()!;
      return [new DOMPoint(50,90),new DOMPoint(130,90)].map(point => {const p = point.matrixTransform(matrix);return {x:p.x,y:p.y};});
    });
    await page.mouse.move(points[0]!.x,points[0]!.y); await page.mouse.down();
    await page.mouse.move(points[1]!.x,points[1]!.y,{steps:4}); await page.mouse.up();
    await page.locator('#tool-select').click();
    await page.locator('#hierarchy').getByRole('treeitem',{name:'shape',exact:true}).locator(':scope > .tree-row').click();
    await page.locator('#bind-weighted').click();
    await page.locator('#zoom-in').click();
    const before = (await save(page)).project.artboards[0];
    await field(page,'artboard-width','700'); await field(page,'artboard-height','240');
    const resized = (await save(page)).project.artboards[0];
    assert.equal(resized.document.scene.width,700); assert.equal(resized.document.scene.height,240);
    assert.deepEqual(resized.document.scene.root,before.document.scene.root,'No viewBox normalization or artwork transform');
    assert.deepEqual(resized.document.rig,before.document.rig); assert.deepEqual(resized.editor.camera,before.editor.camera);
    assert.equal(before.document.weightedBindings.length,1);
    assert.deepEqual(resized.document.weightedBindings,before.document.weightedBindings,'Canvas resize retains applied weights exactly');
    await page.locator('#mode-animate').click(); await field(page,'timeline-clip-name','Board clip'); await page.locator('#timeline-create').click();
    await page.locator('#timeline-settings summary').click();
    await field(page,'timeline-fps','30'); await field(page,'timeline-frame','15');
    // Import places into the open board; a separate board is added first and adopts the SVG size.
    await page.locator('#add-artboard').click();
    const secondSource = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><title>Custom title</title><path id="second" d="M5 5H30V30Z"/></svg>';
    await importArtwork(page,'Second.svg',secondSource);
    assert.equal(await page.locator('#artboard-width').inputValue(),'120');
    const second = await page.locator('#artboard-list').inputValue(); assert.notEqual(first,second);
    assert.equal(await page.locator('#skeleton-tree [data-bone-id]').count(),0);
    await page.locator('#artboard-list').selectOption(first);
    assert.equal(await page.locator('#mode-animate').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#timeline-clip-name').inputValue(),'Board clip');
    assert.equal(await page.locator('#timeline-fps').inputValue(),'30'); assert.equal(await page.locator('#timeline-frame').inputValue(),'15');
    assert.equal(await page.locator('#skeleton-tree [data-bone-id]').count(),1);
    assert.equal(await page.locator('#hierarchy [aria-selected="true"]').count(),1);
    await page.locator('#artboard-list').selectOption(second);
    await field(page,'artboard-name','Second renamed');
    await page.locator('#undo').click(); assert.equal(await page.locator('#artboard-name').inputValue(),'Artboard 2');
    await page.locator('#undo').click(); assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Add artboard','Undo removes the placed SVG first');
    assert.equal((await save(page)).project.artboards[1].source.filename,'untitled.svg');
    await page.locator('#undo').click(); assert.equal(await page.locator('#artboard-list option').count(),1,'Undo appended board precedes older clip edits');
    await page.locator('#redo').click(); await page.locator('#redo').click(); assert.equal(await page.locator('#artboard-list option').count(),2);
    const saved = await save(page);
    assert.deepEqual(saved.project.artboards[1].source,{filename:'Second.svg',originalSource:secondSource});
    assert.equal(saved.project.artboards[1].document.scene.title,'Custom title');
    await page.locator('#svg-file').setInputFiles({name:'Blocked.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>unsupported</text></svg>')});
    await page.locator('#import-report').waitFor({state:'visible'}); await page.locator('#close-report').click();
    assert.deepEqual((await save(page)).project,saved.project,'Blocked import retains the entire workspace');
    await page.locator('#project-file').setInputFiles({name:'Workspace.rigleaf.json',mimeType:'application/json',buffer:Buffer.from(saved.text)});
    await page.locator('#status').filter({hasText:'Opened'}).waitFor();
    assert.deepEqual((await save(page)).project,saved.project);
    await page.locator('#autosave-status[data-state="saved"]').waitFor();
    await page.reload(); await page.locator('#status').filter({hasText:'Recovered local autosave'}).waitFor();
    assert.deepEqual((await save(page)).project,saved.project);
    await page.locator('#artboard-list').selectOption(first);
    await page.locator('#timeline-property').selectOption('x');
    await field(page,'timeline-key-value','12'); await page.locator('#timeline-insert-key').click();
    const authored = (await save(page)).project.artboards.find((board:any) => board.id === first).document.clips;
    const key = page.locator('.timeline-key').first(),box = (await key.boundingBox())!;
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2); await page.mouse.down();
    await page.mouse.move(box.x+box.width/2+40,box.y+box.height/2,{steps:4});
    // Keyboard activation navigates while the timeline still owns a captured pointer.
    await page.locator('#add-artboard').focus(); await page.keyboard.press('Enter'); await page.mouse.up();
    assert.equal(await page.locator('#artboard-list option').count(),3);
    await page.locator('#artboard-list').selectOption(first);
    assert.deepEqual((await save(page)).project.artboards.find((board:any) => board.id === first).document.clips,authored,'Board creation cancels an in-flight key move');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});

test('Place SVG adds into the open board; other boards preview beside it; canvas handles resize the active board', {timeout:30000},async () => {
  const server = await startEditorServer(),browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1680,height:1100}});
    page.setDefaultTimeout(4000); const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
    await page.goto(server.url); await importArtwork(page);
    const layers = await page.locator('#hierarchy [role="treeitem"]').count();
    const chooser = page.waitForEvent('filechooser'); await page.locator('#place-svg').click();
    await (await chooser).setFiles({name:'Extra.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><path id="dup" d="M0 0H10V10Z"/></svg>')});
    await page.locator('#status').filter({hasText:'Placed Extra.svg'}).waitFor();
    assert.equal(await page.locator('#artboard-list option').count(),1,'Place SVG keeps one board');
    assert.ok(await page.locator('#hierarchy [role="treeitem"]').count() > layers);
    assert.equal(await page.locator('#hierarchy').getByRole('treeitem',{name:'Extra',exact:true}).count(),1,'Placed artwork is one named group');
    await page.locator('#undo').click();
    assert.equal(await page.locator('#hierarchy [role="treeitem"]').count(),layers,'Placing is one undo');
    // A second board shows the first as a clickable preview beside it.
    await page.locator('#tool-pan').click();
    await page.locator('#add-artboard').click();
    assert.ok((await page.locator('#tool-hint').innerText()).startsWith('Select / move'));
    const first = page.locator('[data-artboard-preview]');
    assert.equal(await first.count(),1);
    for (let index = 0; index < 4; index++) await page.locator('#zoom-out').click();
    assert.match(await first.locator('image').getAttribute('href') ?? '',/^data:image\/svg\+xml/);
    await first.locator('image').click();
    assert.equal(await page.locator('#artboard-list').inputValue(),'artboard-1');
    // Drag the corner handle: snapped whole units, one undo, artwork untouched.
    const width = Number(await page.locator('#artboard-width').inputValue()),height = Number(await page.locator('#artboard-height').inputValue());
    const corner = (await page.locator('[data-artboard-handle="corner"]').boundingBox())!;
    const zoom = await page.locator('#stage-camera').evaluate(element => (element as SVGGraphicsElement).getScreenCTM()!.a);
    await page.mouse.move(corner.x+corner.width/2,corner.y+corner.height/2); await page.mouse.down();
    await page.mouse.move(corner.x+corner.width/2+40*zoom,corner.y+corner.height/2+20*zoom,{steps:4}); await page.mouse.up();
    assert.equal(Number(await page.locator('#artboard-width').inputValue()),width+40);
    assert.equal(Number(await page.locator('#artboard-height').inputValue()),height+20);
    assert.equal(await page.locator('#undo').getAttribute('title'),'Undo Resize artboard');
    await page.locator('#undo').click();
    assert.equal(Number(await page.locator('#artboard-width').inputValue()),width);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); await server.close(); }
});
