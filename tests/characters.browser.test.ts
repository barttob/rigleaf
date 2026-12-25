import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import type { ProjectFile } from '../src/project/types.ts';
import type { SceneNode, SvgImportResult } from '../src/scene/types.ts';

interface Fidelity {
  coverageError: number;
  premultipliedColorError: number;
  opaqueColorErrors: number;
  opaquePixels: number;
  sourceCoverage: number;
}
declare global {
  interface Window {
    CharacterProbe: {
      importSvg(source: string): SvgImportResult;
      compareStage(source: string, width: number, height: number, scale: number): Promise<Fidelity>;
    };
  }
}

// Read the actual normalized editor DOM. Only this known-safe fixture reference is
// rasterized as source text in an isolated image; no source DOM is ever mounted.
const probeSource = String.raw`
export { importSvg } from './src/import/svg.ts';
async function raster(source: string, width: number, height: number, scale: number) {
  const url = URL.createObjectURL(new Blob([source], {type:'image/svg+xml'}));
  try {
    const image = new Image(); image.src = url; await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width*scale; canvas.height = height*scale;
    const context = canvas.getContext('2d')!;
    context.drawImage(image,0,0,canvas.width,canvas.height);
    return context.getImageData(0,0,canvas.width,canvas.height).data;
  } finally { URL.revokeObjectURL(url); }
}
export async function compareStage(source: string, width: number, height: number, scale: number) {
  const stage = document.querySelector('#stage')!;
  const artwork = stage.querySelector('#stage-camera > g[clip-path] > [data-node-id]');
  if (!artwork) throw new Error('Actual editor artwork was not rendered');
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('xmlns','http://www.w3.org/2000/svg');
  svg.setAttribute('width',String(width)); svg.setAttribute('height',String(height));
  svg.setAttribute('viewBox','0 0 '+width+' '+height);
  for (const defs of stage.querySelectorAll(':scope > defs')) svg.append(defs.cloneNode(true));
  svg.append(artwork.cloneNode(true));
  const [a,b] = await Promise.all([raster(source,width,height,scale),raster(new XMLSerializer().serializeToString(svg),width,height,scale)]);
  let alphaError = 0, colorError = 0, union = 0, sourceCoverage = 0, opaquePixels = 0, opaqueColorErrors = 0;
  for (let i=0;i<a.length;i+=4) {
    const aa=a[i+3]!,ba=b[i+3]!;
    sourceCoverage+=aa; union+=Math.max(aa,ba); alphaError+=Math.abs(aa-ba);
    for (let c=0;c<3;c++) colorError+=Math.abs(a[i+c]!*aa-b[i+c]!*ba);
    if (aa===255 && ba===255) {
      opaquePixels++;
      if (Math.max(Math.abs(a[i]!-b[i]!),Math.abs(a[i+1]!-b[i+1]!),Math.abs(a[i+2]!-b[i+2]!))>3) opaqueColorErrors++;
    }
  }
  return {coverageError:union ? alphaError/union : 1,premultipliedColorError:union ? colorError/(3*255*union) : 1,opaqueColorErrors,opaquePixels,sourceCoverage};
}
`;

function preorder(node: SceneNode): SceneNode[] {
  return [node,...(node.kind === 'group' ? node.children.flatMap(preorder) : [])];
}
async function installProbe(page: Page): Promise<void> {
  const bundle = await build({stdin:{contents:probeSource,resolveDir:fileURLToPath(new URL('../',import.meta.url)),sourcefile:'character-probe.ts',loader:'ts'},bundle:true,write:false,format:'iife',globalName:'CharacterProbe',platform:'browser',target:'es2023'});
  assert.ok(bundle.outputFiles[0]);
  await page.addScriptTag({content:bundle.outputFiles[0].text});
}
async function save(page: Page): Promise<{text: string; project: ProjectFile}> {
  const pending = page.waitForEvent('download'); await page.locator('#save-project').click();
  const download = await pending, text = await readFile((await download.path())!,'utf8');
  return {text,project:JSON.parse(text) as ProjectFile};
}
function assertFidelity(comparison: Fidelity, label: string): void {
  const detail = label+': '+JSON.stringify(comparison);
  assert.ok(comparison.sourceCoverage > 255*1000,detail);
  assert.ok(comparison.coverageError <= .01,detail);
  assert.ok(comparison.premultipliedColorError <= .01,detail);
  assert.ok(comparison.opaquePixels > 100,detail);
  assert.ok(comparison.opaqueColorErrors/comparison.opaquePixels <= .005,detail);
}

const assetDirectory = new URL('../test_assets/characters/',import.meta.url);

test('all 12 supplied characters import into empty workspace artboards with native visual fidelity', {timeout:60000},async () => {
  const files = (await readdir(assetDirectory)).filter(name => name.endsWith('.svg')).sort();
  assert.equal(files.length,12,'Keep the full supplied acceptance set');
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport:{width:1680,height:1100}});
    page.setDefaultTimeout(5000);
    const errors: string[] = [], external: string[] = [];
    page.on('pageerror',error => errors.push(error.message));
    page.on('request',request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(new URL(server.url).origin)) external.push(request.url()); });
    await page.goto(server.url); await installProbe(page);
    const measurements = [];
    for (const [index,name] of files.entries()) {
      const source = await readFile(new URL(name,assetDirectory),'utf8');
      const imported = await page.evaluate(source => window.CharacterProbe.importSvg(source),source);
      assert.equal(imported.status,'ready',name+': '+JSON.stringify(imported.report));
      if (imported.status !== 'ready') throw new Error(name+' blocked');
      assert.equal(imported.originalSource,source);
      const nodes = preorder(imported.scene.root);
      await page.locator('#add-artboard').click();
      await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL(name,assetDirectory)));
      await page.locator('#status').filter({hasText:new RegExp('(?:Imported|Placed) '+name.replaceAll('.','\\.'))}).waitFor();
      assert.equal(await page.locator('#artboard-list option').count(),index+1,'Import fills the existing empty board');
      assert.equal(await page.locator('#artboard-width').inputValue(),String(imported.scene.width));
      assert.equal(await page.locator('#artboard-height').inputValue(),String(imported.scene.height));
      assert.equal(await page.locator('#stage-camera > g[clip-path] path[data-node-id]').count(),nodes.filter(node => node.kind === 'path').length,name);
      assert.equal(await page.locator('#stage linearGradient').count(),imported.scene.linearGradients?.length ?? 0,name);
      for (const scale of [1,2]) {
        const comparison = await page.evaluate(({source,width,height,scale}) => window.CharacterProbe.compareStage(source,width,height,scale),{source,width:imported.scene.width,height:imported.scene.height,scale});
        assertFidelity(comparison,name+' @'+scale); measurements.push({name,scale,...comparison});
      }
      if (name.startsWith('03-')) assert.deepEqual(nodes.find(node => node.sourceId === 'right-arm')!.transform,[-1,0,0,1,312,220]);
      if (name.startsWith('06-')) assert.equal(nodes.find(node => node.sourceId === 'shine')!.opacity,.36);
      if (name.startsWith('08-')) {
        const ring = nodes.find(node => node.sourceId === 'ring-body')!;
        assert.equal(ring.paint.fillRule,'evenodd');
        assert.equal(ring.kind === 'path' && ring.commands.filter(command => command.type === 'M').length,2);
      }
      if (name.startsWith('10-')) assert.equal(imported.scene.clipPaths.length,1);
      if (name.startsWith('11-')) assert.deepEqual(imported.scene.root.transform,[1,0,0,1,240,240]);
      assert.equal(await page.locator('#stage-camera > g[clip-path] script, #stage-camera > g[clip-path] image, #stage-camera > g[clip-path] use').count(),0,'Active artwork stays native normalized vectors');
    }
    const saved = await save(page);
    assert.equal(saved.project.artboards.length,12);
    const allIds = await page.locator('#stage [id]').evaluateAll(elements => elements.map(element => element.id));
    assert.equal(new Set(allIds).size,allIds.length);
    assert.deepEqual(errors,[]); assert.deepEqual(external,[]);
    console.log('Character workspace fidelity: '+JSON.stringify(measurements));
  } finally { await browser.close(); await server.close(); }
});

test('gradient characters survive editable rigid binding, colliding Place SVG and save/reopen', {timeout:60000},async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    for (const name of ['06-orbit-jelly.svg','10-prism-crystal.svg']) {
      const page = await browser.newPage({viewport:{width:1680,height:1100}});
      page.setDefaultTimeout(5000);
      const errors: string[] = []; page.on('pageerror',error => errors.push(error.message));
      await page.goto(server.url); await installProbe(page);
      await page.locator('#add-artboard').click();
      await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL(name,assetDirectory)));
      await page.locator('#status').filter({hasText:new RegExp('(?:Imported|Placed) '+name.replaceAll('.','\\.'))}).waitFor();
      const before = await save(page), board = before.project.artboards.find(board => board.id === before.project.activeArtboardId)!;
      assert.equal(board.document.scene.linearGradients?.length,1);
      const target = name.startsWith('06-') ? 'bell-shape' : 'body-shape';
      await page.locator('#new-root-bone').click();
      const points = await page.locator('#stage-camera').evaluate(element => {
        const matrix = (element as SVGGraphicsElement).getScreenCTM()!;
        return [new DOMPoint(210,160),new DOMPoint(280,160)].map(point => { const p=point.matrixTransform(matrix); return {x:p.x,y:p.y}; });
      });
      await page.mouse.move(points[0]!.x,points[0]!.y); await page.mouse.down();
      await page.mouse.move(points[1]!.x,points[1]!.y,{steps:4}); await page.mouse.up();
      await page.locator('#tool-select').click();
      const disclosures = page.locator('#hierarchy').getByRole('button',{name:/^Expand /});
      while (await disclosures.count()) await disclosures.first().click();
      await page.locator('#hierarchy').getByRole('treeitem',{name:target,exact:true}).locator(':scope > .tree-row').click();
      await page.locator('#bind-weighted').click();
      await page.locator('#stage [data-weighted="true"] [data-material-triangle]').first().waitFor();
      const weighted = await save(page), weightedBoard = weighted.project.artboards.find(board => board.id === weighted.project.activeArtboardId)!;
      assert.equal(weightedBoard.document.weightedBindings.length,1);
      assert.ok(weightedBoard.document.weightedBindings[0]!.parts.some(part => part.gradient));
      const boneId = await page.locator('#skeleton-tree [data-bone-id]').first().getAttribute('data-bone-id');
      assert.ok(boneId);
      await page.locator('#binding-bone').selectOption(boneId);
      await page.locator('#bind-rigid').click();
      await page.locator('#rename-node').fill(target+' edited'); await page.locator('#rename-node').press('Enter');
      const rigid = await save(page), bound = rigid.project.artboards.find(board => board.id === rigid.project.activeArtboardId)!;
      assert.equal(bound.document.bindings.length,1); assert.equal(bound.document.weightedBindings.length,0);
      assert.equal(await page.locator('#stage linearGradient').count(),1);
      await page.locator('#mode-pose').click();
      await page.locator('#skeleton-tree [data-bone-id] > .tree-row').first().click();
      await page.locator('#bone-rotation').fill('12'); await page.locator('#bone-rotation').press('Enter');
      assert.equal(await page.locator('#stage linearGradient').count(),1,'Rigid pose keeps native gradient paint');
      await page.locator('#mode-setup').click();
      const chooser = page.waitForEvent('filechooser'); await page.locator('#place-svg').click();
      await (await chooser).setFiles(fileURLToPath(new URL(name,assetDirectory)));
      await page.locator('#status').filter({hasText:'Placed '+name}).waitFor();
      assert.equal(await page.locator('#artboard-list option').count(),1);
      assert.equal(await page.locator('#stage linearGradient').count(),2,'Both colliding imported definitions survive');
      const placed = await save(page), placedBoard = placed.project.artboards.find(board => board.id === placed.project.activeArtboardId)!;
      const gradients = placedBoard.document.scene.linearGradients!;
      assert.equal(gradients.length,2); assert.notEqual(gradients[0]!.id,gradients[1]!.id);
      const painted = preorder(placedBoard.document.scene.root).filter(node => node.paint.fill?.startsWith('url('));
      assert.equal(new Set(painted.map(node => node.paint.fill)).size,2,'Each placed subtree resolves its own normalized paint server');
      for (const gradient of gradients) assert.ok(placedBoard.document.ids.usedNodeIds.includes(gradient.id));
      const rendered = await page.locator('#stage linearGradient').evaluateAll(elements => elements.map(element => ({id:element.id,xml:element.outerHTML})));
      assert.equal(new Set(rendered.map(element => element.id)).size,2);
      assert.ok(rendered.every(element => /^stage-/.test(element.id)),'DOM IDs are instance-owned, not source IDs');
      await page.reload();
      const open = page.waitForEvent('filechooser'); await page.locator('#open-project').click();
      await (await open).setFiles({name:'gradients.rigleaf.json',mimeType:'application/json',buffer:Buffer.from(placed.text)});
      await page.locator('#status').filter({hasText:'Project restored'}).waitFor();
      const reopened = await save(page);
      assert.deepEqual(reopened.project,placed.project,'Save/reopen preserves gradients, authored paint, rig, clipping and allocator state');
      assert.equal(await page.locator('#stage linearGradient').count(),2);
      const dom = await page.locator('#stage [data-node-id][fill^="url("]').evaluateAll(elements => elements.map(element => {
        const fill = element.getAttribute('fill')!, id=fill.slice(5,-1);
        return {id,resolved:document.getElementById(id)?.localName};
      }));
      assert.ok(dom.length >= 2); assert.ok(dom.every(paint => paint.resolved === 'linearGradient'));
      assert.deepEqual(errors,[]);
      await page.close();
    }
  } finally { await browser.close(); await server.close(); }
});
