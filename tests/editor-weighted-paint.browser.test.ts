import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { inverse, transformPoint, type Point } from '../src/math/affine.ts';
import { evaluateWeighted, type WeightedBinding } from '../src/rig/weighted.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';

interface Fidelity { coverage: number; color: number; sourceCoverage: number }
interface PaintProof { interior: number; alphaErrors: number; samples: readonly (readonly number[])[] }
declare global {
  interface Window {
    WeightedPaintProbe: {
      compare(source: string, width: number, height: number): Promise<Fidelity>;
      paint(id: string, layer: 'fill' | 'stroke', width: number, height: number, alpha: number, points: readonly Point[]): Promise<PaintProof>;
      instances(board: ProjectArtboard): { counts: number[]; unique: boolean; resolved: boolean; detached: number; reset: number; destroyed: number };
    };
  }
}

// Only known test source is decoded as an isolated SVG image. The editor itself
// renders its sanitized scene; these probes never write application state or DOM.
const probe = String.raw`
import { ArtworkStage } from './src/editor/stage.ts';
import type { ProjectArtboard } from './src/project/types.ts';
async function raster(svg: string, width: number, height: number, scale = 3) {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const image = new Image(); image.src = url; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width=width*scale; canvas.height=height*scale;
    const context = canvas.getContext('2d')!; context.drawImage(image,0,0,canvas.width,canvas.height);
    return context.getImageData(0,0,canvas.width,canvas.height).data;
  } finally { URL.revokeObjectURL(url); }
}
function snapshot(width: number, height: number, id?: string, layer?: string) {
  const stage=document.querySelector('#stage')!;
  const artwork=stage.querySelector('#stage-camera > g[clip-path] > [data-node-id]')!;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('xmlns','http://www.w3.org/2000/svg'); svg.setAttribute('width',String(width)); svg.setAttribute('height',String(height)); svg.setAttribute('viewBox','0 0 '+width+' '+height);
  for(const defs of stage.querySelectorAll(':scope > defs')) svg.append(defs.cloneNode(true));
  const clone=artwork.cloneNode(true) as SVGElement; svg.append(clone);
  if(id) {
    const target=clone.querySelector('[data-node-id="'+id+'"]') ?? (clone.getAttribute('data-node-id')===id ? clone : null);
    if(!target) throw new Error('Missing weighted paint target');
    for(const node of [...clone.querySelectorAll('[data-node-id]')]) if(node!==target&&!node.contains(target)) node.remove();
    if(layer) for(const paint of [...target.querySelectorAll(':scope > [data-paint-layer]')]) if(paint.getAttribute('data-paint-layer')!==layer) paint.remove();
  }
  return svg;
}
export async function compare(source: string,width: number,height: number) {
  const svg=snapshot(width,height);
  const [a,b]=await Promise.all([raster(source,width,height),raster(new XMLSerializer().serializeToString(svg),width,height)]);
  let coverage=0,color=0,union=0,sourceCoverage=0;
  for(let i=0;i<a.length;i+=4) {
    const aa=a[i+3]!,ba=b[i+3]!; union+=Math.max(aa,ba);sourceCoverage+=aa;coverage+=Math.abs(aa-ba);
    for(let c=0;c<3;c++)color+=Math.abs(a[i+c]!*aa-b[i+c]!*ba);
  }
  return {coverage:coverage/union,color:color/(3*255*union),sourceCoverage};
}
export async function paint(id: string,layer: string,width: number,height: number,alpha: number,points: readonly {x:number;y:number}[]) {
  const svg=snapshot(width,height,id,layer),reference=svg.cloneNode(true) as SVGSVGElement;
  const target=reference.querySelector('[data-node-id="'+id+'"]')!;
  const outline=target.querySelector('[data-paint-layer="'+layer+'"] clipPath path')!.cloneNode(true) as SVGPathElement;
  outline.setAttribute('fill','black');outline.setAttribute('fill-rule','evenodd');outline.setAttribute('stroke','none');target.replaceChildren(outline);
  for(const element of [reference,...reference.querySelectorAll('*')]) if(element.hasAttribute('opacity'))element.setAttribute('opacity','1');
  const serialize=(element: Element)=>new XMLSerializer().serializeToString(element);
  const [pixels,mask]=await Promise.all([raster(serialize(svg),width,height),raster(serialize(reference),width,height)]);
  let interior=0,alphaErrors=0;
  const w=width*3,h=height*3;
  // One-pixel erosion excludes the single antialiased OUTER contour, not seams.
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++) {
    const i=(y*w+x)*4;
    if(mask[i+3]!==255||mask[i-4+3]!==255||mask[i+4+3]!==255||mask[i-w*4+3]!==255||mask[i+w*4+3]!==255)continue;
    interior++;if(Math.abs(pixels[i+3]!-alpha)>3)alphaErrors++;
  }
  const samples=points.map(point=>{const x=Math.floor(point.x*3),y=Math.floor(point.y*3),i=(y*w+x)*4;return [...pixels.slice(i,i+4)];});
  return {interior,alphaErrors,samples};
}
export function instances(board: ProjectArtboard) {
  const hosts=[document.createElement('div'),document.createElement('div')],events:unknown[]=[];
  for(const host of hosts){host.style.cssText='position:fixed;left:-10000px;top:0;width:360px;height:260px';document.body.append(host);}
  const options={onSelect:(...args:unknown[])=>{events.push(args);},onCameraChange:(...args:unknown[])=>{events.push(args);},onTransform:(...args:unknown[])=>{events.push(args);return false;},onSelectBone:(...args:unknown[])=>{events.push(args);},onCreateBone:(...args:unknown[])=>{events.push(args);return false;},onBoneTransform:(...args:unknown[])=>{events.push(args);return false;}};
  const stages=hosts.map(host=>new ArtworkStage(host,options));
  try {
    const {scene,rig,bindings,weightedBindings}=board.document;
    for(const stage of stages){stage.setScene(scene);stage.setRig(rig,null,'setup',false,new Map(bindings.map(item=>[item.nodeId,item])),new Map(weightedBindings.map(item=>[item.nodeId,item])));}
    const ids=hosts.flatMap(host=>[...host.querySelectorAll('[id^="stage-material-"]')].map(element=>element.id));
    const counts=hosts.map(host=>host.querySelectorAll('[data-material-triangle]').length);
    const resolved=hosts.every(host=>[...host.querySelectorAll('[data-material-triangle]')].every(element=>{const id=element.getAttribute('fill')!.slice(5,-1);return [...host.querySelectorAll('linearGradient')].some(gradient=>gradient.id===id);}));
    stages[0]!.setRig(rig,null,'setup',false,new Map(),new Map());
    const detached=hosts[0]!.querySelectorAll('[id^="stage-material-"]').length;
    stages[1]!.setScene(scene);
    const reset=hosts[1]!.querySelectorAll('[id^="stage-material-"]').length;
    for(const stage of stages)stage.destroy();
    return {counts,unique:new Set(ids).size===ids.length,resolved,detached,reset,destroyed:hosts.reduce((n,host)=>n+host.children.length,0)};
  } finally {for(const stage of stages)stage.destroy();for(const host of hosts)host.remove();}
}
`;
let probeBundle: string | undefined;
async function installProbe(page: Page): Promise<void> {
  probeBundle ??= (await build({ stdin: { contents: probe, resolveDir: fileURLToPath(new URL('../',import.meta.url)), sourcefile: 'weighted-paint-probe.ts', loader: 'ts' }, bundle: true, write: false, format: 'iife', globalName: 'WeightedPaintProbe', platform: 'browser', target: 'es2023' })).outputFiles[0]!.text;
  await page.addScriptTag({ content: probeBundle });
}
async function save(page: Page): Promise<{ text: string; project: ProjectFile; board: ProjectArtboard }> {
  const pending=page.waitForEvent('download');await page.locator('#save-project').click();
  const text=await readFile((await (await pending).path())!,'utf8'),project=JSON.parse(text) as ProjectFile;
  return { text,project,board:project.artboards.find(board=>board.id===project.activeArtboardId)! };
}
async function select(page: Page,name: string): Promise<string> {
  await page.locator('#tool-select').click();
  const collapsed=page.locator('#hierarchy').getByRole('button',{name:/^Expand /});
  while(await collapsed.count())await collapsed.first().click();
  const row=page.locator('#hierarchy').getByRole('treeitem',{name,exact:true});await row.locator(':scope > .tree-row').click();
  return (await row.getAttribute('data-node-id'))!;
}
async function draw(page: Page,a: Point,b: Point): Promise<void> {
  const points=await page.locator('#stage-camera').evaluate((element,points)=>{
    const matrix=(element as SVGGraphicsElement).getScreenCTM()!;
    return points.map(point=>{const result=new DOMPoint(point.x,point.y).matrixTransform(matrix);return {x:result.x,y:result.y};});
  },[a,b]);
  await page.mouse.move(points[0]!.x,points[0]!.y);await page.mouse.down();await page.mouse.move(points[1]!.x,points[1]!.y,{steps:5});await page.mouse.up();
}
async function field(page: Page,id: string,value: number): Promise<void> {
  await page.locator(id).fill(String(value));await page.locator(id).press('Enter');
}
async function geometry(page: Page,id: string): Promise<string[]> {
  return page.locator('#stage [data-node-id="'+id+'"]').evaluate(element=>[...element.querySelectorAll(':scope > path,[data-material-triangle]')].map(path=>path.getAttribute('d')!));
}
function fidelity(value: Fidelity,label: string): void {
  const detail=label+': '+JSON.stringify(value);
  assert.ok(value.sourceCoverage>255*1000,detail);assert.ok(value.coverage<.012,detail);assert.ok(value.color<.012,detail);
}
function materialFrames(binding: WeightedBinding) { return binding.parts.map(part=>part.gradient); }

const synthetic = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="260" viewBox="0 0 360 260"><defs><linearGradient id="authored-paint" x1="0%" y1="0%" x2="100%" y2="0%" gradientTransform="matrix(1 .1 .15 1 0 0)"><stop stop-color="#ff0000" stop-opacity=".5"/><stop offset="1" stop-color="#0000ff" stop-opacity=".5"/></linearGradient></defs><g transform="translate(15 5) scale(1.05 .85)" opacity=".8"><path id="material-arm" opacity=".7" fill="url(#authored-paint)" fill-opacity=".6" stroke="url(#authored-paint)" stroke-opacity=".4" stroke-width="12" stroke-linejoin="round" d="M40 90 C85 60 145 60 175 90 S245 120 280 90 L280 140 C240 170 200 170 165 140 S80 110 40 140 Z"/></g></svg>`;

// Actual supplied artwork, not a surrogate rectangle: Scribble's open C/Q stroke
// and Jelly's C/Q gradient bell (with its separately composited solid outline).
test('Scribble11 curved stroke and Jelly06 gradient bind, bend, correct, reset, rebind and save/reopen without changing source paths', { timeout: 60000 },async()=>{
  const server=await startEditorServer(0),browser=await chromium.launch();
  try {
    for(const fixture of [
      { file:'11-scribble-offset.svg',target:'left-arm-stroke',points:[{x:205,y:233},{x:142,y:260},{x:89,y:287}],spacing:2,gradient:false },
      { file:'06-orbit-jelly.svg',target:'bell-shape',points:[{x:110,y:210},{x:240,y:190},{x:365,y:210}],spacing:4,gradient:true },
    ]) {
      const page=await browser.newPage({viewport:{width:1680,height:1100}});page.setDefaultTimeout(5000);
      const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
      await page.goto(server.url);await installProbe(page);
      const path=fileURLToPath(new URL('../test_assets/characters/'+fixture.file,import.meta.url)),source=await readFile(path,'utf8');
      await page.locator('#svg-file').setInputFiles(path);await page.locator('#status').filter({hasText:new RegExp('(?:Imported|Placed) '+fixture.file.replaceAll('.','\\.'))}).waitFor();
      const before=await save(page),id=await select(page,fixture.target);
      const original=await page.locator('#stage [data-node-id="'+id+'"]').getAttribute('d');
      await page.locator('#new-root-bone').click();await draw(page,fixture.points[0]!,fixture.points[1]!);
      await page.locator('#tool-bone').click();await draw(page,fixture.points[1]!,fixture.points[2]!);
      const bones=await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements=>elements.map(element=>element.getAttribute('data-bone-id')!));assert.equal(bones.length,2);
      await select(page,fixture.target);await field(page,'#weighted-spacing',fixture.spacing);await page.locator('#bind-weighted').click();
      await page.locator('#stage [data-node-id="'+id+'"][data-weighted="true"]').waitFor();
      const bound=await save(page),binding=bound.board.document.weightedBindings[0]!;
      assert.deepEqual(bound.board.document.scene,before.board.document.scene);
      assert.equal(bound.board.source.originalSource,source);
      assert.equal(binding.parts.some(part=>!!part.gradient),fixture.gradient);
      assert.ok(binding.parts.some(part=>part.layer==='stroke'));
      fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,480,560),source),fixture.file+' weighted rest');
      const rest=await geometry(page,id);
      await page.locator('#tool-weights').click();await page.locator('#weight-bone').selectOption(bones[1]!);
      const vertices=page.locator('#mesh-overlay circle[data-weight-node="'+id+'"]');assert.ok(await vertices.count()>20);
      const candidate=await vertices.evaluateAll(elements=>{
        let index=elements.findIndex(element=>{const weight=Number(element.getAttribute('data-weight'));return weight>.2&&weight<.8;});if(index<0)index=0;
        const element=elements[index]!,rect=element.getBoundingClientRect();return {index,x:rect.x+rect.width/2,y:rect.y+rect.height/2,weight:Number(element.getAttribute('data-weight'))};
      });
      await page.mouse.click(candidate.x,candidate.y);await field(page,'#weight-value',Math.min(99,Math.max(1,Math.round(candidate.weight*100)+1)));
      const corrected=await save(page);assert.ok(corrected.board.document.weightedBindings[0]!.manual!.length>0);
      assert.deepEqual(materialFrames(corrected.board.document.weightedBindings[0]!),materialFrames(binding));
      await page.locator('#undo').click();await page.locator('#redo').click();
      await page.locator('#tool-select').click();await page.locator('#mode-pose').click();
      await page.locator('#skeleton-tree [data-bone-id="'+bones[1]+'"] > .tree-row').click();
      await field(page,'#bone-rotation',Number(await page.locator('#bone-rotation').inputValue())+18);
      assert.notDeepEqual(await geometry(page,id),rest,'The actual curved artwork bends');
      assert.equal(await page.locator('#stage [data-invalid-material]').count(),0,'An ordinary character bend retains truthful gradient patches');
      await page.locator('#reset-pose').click();await page.locator('#mode-setup').click();
      fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,480,560),source),fixture.file+' reset');
      await page.locator('#skeleton-tree [data-bone-id="'+bones[0]+'"] > .tree-row').click();
      const length=Number(await page.locator('#bone-length').inputValue());await field(page,'#bone-length',length+2);
      const rebound=await save(page);assert.deepEqual(materialFrames(rebound.board.document.weightedBindings[0]!),materialFrames(binding));
      assert.deepEqual(rebound.board.document.weightedBindings[0]!.parts.map(part=>part.contours.map(ring=>ring.map(sample=>sample.point))),binding.parts.map(part=>part.contours.map(ring=>ring.map(sample=>sample.point))));
      fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,480,560),source),fixture.file+' rest rebind');
      await page.reload();
      const chooser=page.waitForEvent('filechooser');await page.locator('#open-project').click();await (await chooser).setFiles({name:'weighted-paint.rigleaf.json',mimeType:'application/json',buffer:Buffer.from(rebound.text)});
      await page.locator('#status').filter({hasText:'Project restored'}).waitFor();
      const reopened=await save(page);assert.deepEqual(reopened.project,rebound.project);
      await select(page,fixture.target);await page.locator('#unbind-weighted').click();
      assert.equal(await page.locator('#stage [data-node-id="'+id+'"]').getAttribute('d'),original);
      assert.equal(await page.locator('#stage [id^="stage-material-"]').count(),0,'Unbind removes every owned patch definition');
      assert.deepEqual(errors,[]);await page.close();
    }
  } finally {await browser.close();await server.close();}
});

function paintSamples(binding: WeightedBinding,board: ProjectArtboard,partIndex: number): { points: Point[]; scalars: number[] } {
  const part=evaluateWeighted(binding,board.document.rig,'pose').parts[partIndex]!,vertices=part.contours.flat(),points:Point[]=[],scalars:number[]=[];
  for(const patch of part.gradient!.patches) {
    if(patch.constant!==undefined)continue;
    const [a,b,c]=patch.indices.map(index=>vertices[index]!) as [Point,Point,Point];
    const area=Math.abs((b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x));
    const ab=Math.hypot(b.x-a.x,b.y-a.y),bc=Math.hypot(c.x-b.x,c.y-b.y),ca=Math.hypot(a.x-c.x,a.y-c.y),perimeter=ab+bc+ca;
    // At 3x raster scale, sample real interior pixels rather than requiring
    // triangles with an incidental aspect ratio or a particular diagonal.
    if(area/perimeter < .5)continue;
    const center={x:(bc*a.x+ca*b.x+ab*c.x)/perimeter,y:(bc*a.y+ca*b.y+ab*c.y)/perimeter};
    const point={x:(Math.floor(center.x*3)+.5)/3,y:(Math.floor(center.y*3)+.5)/3};
    const scalar=transformPoint(inverse(patch.transform),point).x;
    if(scalar<.1||scalar>.9)continue;
    points.push(point);scalars.push(scalar);if(points.length===8)break;
  }
  assert.ok(points.length>=3,'The real posed material has interior triangles to sample');return {points,scalars};
}
function painted(proof: PaintProof,scalars: readonly number[],alpha: number): void {
  assert.ok(proof.interior>1000);assert.equal(proof.alphaErrors,0,'Native triangle partitions have neither translucent internal seams nor overpaint');
  // Low alpha makes unpremultiplied readback coarse; compare the observable
  // premultiplied color, as the zero-vector and varying-opacity checks do.
  proof.samples.forEach((rgba,index)=>{
    const detail=JSON.stringify({rgba,scalar:scalars[index],alpha}),t=scalars[index]!;
    assert.ok(Math.abs(rgba[3]!-alpha)<=3,detail);
    assert.ok(Math.abs(rgba[0]!*rgba[3]!/255-alpha*(1-t))<=2,detail);
    assert.ok(rgba[1]!*rgba[3]!/255<=2,detail);
    assert.ok(Math.abs(rgba[2]!*rgba[3]!/255-alpha*t)<=2,detail);
  });
}

test('combined curved gradient fill/stroke carries material colors under a bend, preserves translucent overlap, Animate transport and isolated instance IDs', { timeout: 45000 },async()=>{
  const server=await startEditorServer(0),browser=await chromium.launch();
  try {
    const page=await browser.newPage({viewport:{width:1680,height:1100}});page.setDefaultTimeout(5000);
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await page.goto(server.url);await installProbe(page);
    await page.locator('#svg-file').setInputFiles({name:'gradient-curved-stroke.svg',mimeType:'image/svg+xml',buffer:Buffer.from(synthetic)});
    await page.locator('#status').filter({hasText:/Imported|Placed/}).waitFor();
    await page.locator('#new-root-bone').click();await draw(page,{x:60,y:110},{x:180,y:110});
    await page.locator('#tool-bone').click();await draw(page,{x:180,y:110},{x:300,y:110});
    const bones=await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements=>elements.map(element=>element.getAttribute('data-bone-id')!));
    const id=await select(page,'material-arm');await field(page,'#weighted-spacing',4);await page.locator('#bind-weighted').click();
    await page.locator('#stage [data-material-triangle]').first().waitFor();
    const rest=await save(page),binding=rest.board.document.weightedBindings[0]!;
    assert.deepEqual(binding.parts.map(part=>part.layer),['fill','stroke']);assert.ok(binding.parts.every(part=>!!part.gradient));
    fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,360,260),synthetic),'combined translucent fill/stroke rest');
    const restSamples=paintSamples(binding,rest.board,0),fillAlpha=Math.round(255*.5*.6*.7*.8);
    painted(await page.evaluate(({id,points,alpha})=>window.WeightedPaintProbe.paint(id,'fill',360,260,alpha,points),{id,points:restSamples.points,alpha:fillAlpha}),restSamples.scalars,fillAlpha);
    await page.locator('#mode-pose').click();await page.locator('#skeleton-tree [data-bone-id="'+bones[1]+'"] > .tree-row').click();await field(page,'#bone-rotation',30);
    assert.equal(await page.locator('#stage [data-invalid-material]').count(),0);
    const bent=await save(page),samples=paintSamples(bent.board.document.weightedBindings[0]!,bent.board,0);
    painted(await page.evaluate(({id,points,alpha})=>window.WeightedPaintProbe.paint(id,'fill',360,260,alpha,points),{id,points:samples.points,alpha:fillAlpha}),samples.scalars,fillAlpha);
    const frame=evaluateWeighted(binding,bent.board.document.rig,'pose').parts[0]!;
    const original=binding.parts[0]!.contours.flat().map(sample=>sample.point),toMaterial=inverse(binding.parts[0]!.gradient!.transform),axis=binding.parts[0]!.gradient!;
    let moving=0;
    for(const patch of frame.gradient!.patches)for(const vertex of patch.indices) {
      const point=frame.contours.flat()[vertex]!,restPoint=original[vertex]!;
      if(Math.hypot(point.x-restPoint.x,point.y-restPoint.y)>8)moving++;
      const authored=transformPoint(toMaterial,restPoint),dx=axis.x2-axis.x1,dy=axis.y2-axis.y1;
      const expected=((authored.x-axis.x1)*dx+(authored.y-axis.y1)*dy)/(dx*dx+dy*dy);
      const actual=patch.constant??transformPoint(inverse(patch.transform),point).x;
      assert.ok(Math.abs(actual-expected)<1e-8,'Gradient scalar follows a moving material vertex, not the posed bbox: '+JSON.stringify({actual,expected,patch}));
    }
    assert.ok(moving>20);
    const strokeIndex=binding.parts.findIndex(part=>part.layer==='stroke'),stroke=paintSamples(bent.board.document.weightedBindings[0]!,bent.board,strokeIndex),strokeAlpha=Math.round(255*.5*.4*.7*.8);
    painted(await page.evaluate(({id,points,alpha})=>window.WeightedPaintProbe.paint(id,'stroke',360,260,alpha,points),{id,points:stroke.points,alpha:strokeAlpha}),stroke.scalars,strokeAlpha);
    await page.locator('#mode-animate').click();await page.locator('#timeline-clip-name').fill('Material bend');await page.locator('#timeline-create').click();
    await page.locator('#timeline-property').selectOption('rotation');await field(page,'#timeline-frame',0);await field(page,'#timeline-key-value',0);await page.locator('#timeline-insert-key').click();
    await field(page,'#timeline-frame',30);await field(page,'#timeline-key-value',30);await page.locator('#timeline-insert-key').click();
    await field(page,'#timeline-frame',15);assert.ok(await page.locator('#stage [data-material-triangle]').count()>10);assert.equal(await page.locator('#stage [data-invalid-material]').count(),0);
    const instances=await page.evaluate(board=>window.WeightedPaintProbe.instances(board),rest.board);
    assert.ok(instances.counts.every(count=>count>10));assert.equal(instances.unique,true);assert.equal(instances.resolved,true);assert.equal(instances.detached,0);assert.equal(instances.reset,0);assert.equal(instances.destroyed,0);
    assert.deepEqual(errors,[]);
  } finally {await browser.close();await server.close();}
});

test('zero-length gradients use the exact last native stop, keeping alpha and holes in fill/stroke layers', { timeout: 20000 },async()=>{
  const server=await startEditorServer(0),browser=await chromium.launch();
  try {
    const source='<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><defs><linearGradient id="zero" x1="20%" y1="35%" x2="20%" y2="35%"><stop stop-color="red" stop-opacity=".2"/><stop offset="1" stop-color="rgba(10,80,200,.6)" stop-opacity=".7"/></linearGradient></defs><g opacity=".8"><path id="holed" opacity=".6" fill="url(#zero)" fill-opacity=".5" stroke="url(#zero)" stroke-opacity=".4" stroke-width="8" stroke-linejoin="round" fill-rule="evenodd" d="M40 40 H260 V200 H40 Z M100 90 V150 H200 V90 Z"/></g></svg>';
    const page=await browser.newPage({viewport:{width:1600,height:1040}});page.setDefaultTimeout(5000);
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await page.goto(server.url);await installProbe(page);
    await page.locator('#svg-file').setInputFiles({name:'zero-gradient-hole.svg',mimeType:'image/svg+xml',buffer:Buffer.from(source)});
    await page.locator('#status').filter({hasText:/Imported|Placed/}).waitFor();
    await page.locator('#new-root-bone').click();await draw(page,{x:40,y:120},{x:260,y:120});
    const bone=(await page.locator('#skeleton-tree [data-bone-id]').first().getAttribute('data-bone-id'))!;
    const id=await select(page,'holed');await field(page,'#weighted-spacing',4);await page.locator('#bind-weighted').click();
    await page.locator('#stage [data-material-triangle]').first().waitFor();
    fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,320,240),source),'zero-vector native last stop and hole');
    const alpha=Math.round(255*.6*.7*.5*.6*.8);
    const proof=await page.evaluate(({id,alpha})=>window.WeightedPaintProbe.paint(id,'fill',320,240,alpha,[{x:150,y:120},{x:70,y:120}]),{id,alpha});
    assert.ok(proof.interior>1000);assert.equal(proof.alphaErrors,0);assert.equal(proof.samples[0]![3],0,'The authored fill hole is still transparent');
    const rgba=proof.samples[1]!;
    assert.ok(Math.abs(rgba[3]!-alpha)<=3,JSON.stringify(rgba));
    // At alpha ~25 a single premultiplied channel step spans ~10 unpremultiplied
    // RGB units. Compare the observable premultiplied color, as fidelity() does.
    [10,80,200].forEach((color,c)=>assert.ok(Math.abs(rgba[c]!*rgba[3]!/255-color*alpha/255)<=2,JSON.stringify(rgba)));
    await page.locator('#mode-pose').click();await page.locator('#skeleton-tree [data-bone-id="'+bone+'"] > .tree-row').click();await field(page,'#bone-rotation',25);
    assert.equal(await page.locator('#stage [data-invalid-material]').count(),0);
    await page.locator('#reset-pose').click();await page.locator('#mode-setup').click();
    fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,320,240),source),'zero-vector reset');
    assert.deepEqual(errors,[]);
  } finally {await browser.close();await server.close();}
});

test('varying stop opacity follows the bent material and retains native rest compositing', { timeout: 20000 },async()=>{
  const server=await startEditorServer(0),browser=await chromium.launch();
  try {
    const source=synthetic.replace('stop-color="#ff0000" stop-opacity=".5"','stop-color="#ff0000" stop-opacity=".2"')
      .replace('stop-color="#0000ff" stop-opacity=".5"','stop-color="#0000ff" stop-opacity=".9"');
    const page=await browser.newPage({viewport:{width:1680,height:1100}});page.setDefaultTimeout(5000);
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));await page.goto(server.url);await installProbe(page);
    await page.locator('#svg-file').setInputFiles({name:'varying-opacity.svg',mimeType:'image/svg+xml',buffer:Buffer.from(source)});
    await page.locator('#status').filter({hasText:/Imported|Placed/}).waitFor();
    await page.locator('#new-root-bone').click();await draw(page,{x:60,y:110},{x:180,y:110});
    await page.locator('#tool-bone').click();await draw(page,{x:180,y:110},{x:300,y:110});
    const bones=await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(elements=>elements.map(element=>element.getAttribute('data-bone-id')!));
    const id=await select(page,'material-arm');await field(page,'#weighted-spacing',4);await page.locator('#bind-weighted').click();
    await page.locator('#stage [data-material-triangle]').first().waitFor();
    fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,360,260),source),'varying-alpha native rest');
    await page.locator('#mode-pose').click();await page.locator('#skeleton-tree [data-bone-id="'+bones[1]+'"] > .tree-row').click();
    await field(page,'#bone-rotation',22);
    const bent=await save(page),samples=paintSamples(bent.board.document.weightedBindings[0]!,bent.board,0);
    const proof=await page.evaluate(({id,points})=>window.WeightedPaintProbe.paint(id,'fill',360,260,0,points),{id,points:samples.points});
    assert.ok(proof.interior>1000);
    proof.samples.forEach((rgba,index)=>{
      const t=samples.scalars[index]!,alpha=255*(.2+.7*t)*.6*.7*.8;
      assert.ok(Math.abs(rgba[3]!-alpha)<=3,JSON.stringify({rgba,t,alpha}));
      assert.ok(Math.abs(rgba[0]!*rgba[3]!/255-alpha*(1-t))<=2,JSON.stringify({rgba,t}));
      assert.ok(Math.abs(rgba[2]!*rgba[3]!/255-alpha*t)<=2,JSON.stringify({rgba,t}));
    });
    await page.locator('#reset-pose').click();await page.locator('#mode-setup').click();
    fidelity(await page.evaluate(source=>window.WeightedPaintProbe.compare(source,360,260),source),'varying-alpha reset');
    assert.deepEqual(errors,[]);
  } finally {await browser.close();await server.close();}
});
