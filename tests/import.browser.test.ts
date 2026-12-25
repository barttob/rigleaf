import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { SceneNode, SvgImportResult as ImportResult } from '../src/scene/types.ts';

type ReadyResult = Extract<ImportResult, {status:'ready'}>;
interface RasterComparison {
  coverageError: number;
  premultipliedColorError: number;
  opaqueColorErrors: number;
  opaquePixels: number;
  sourceCoverage: number;
}
interface IntrinsicLayout {
  width: number;
  height: number;
  transform: number[];
}
interface ImportHarness {
  importSvg(source: string): ImportResult;
  compareSource(source: string, scale: number): Promise<RasterComparison>;
  clippedPixels(source: string): Promise<number[][]>;
  intrinsicLayout(source: string): IntrinsicLayout;
}
declare global {
  interface Window {
    RigleafImport: ImportHarness;
    __importSentinel: number;
  }
}

// The adapter is deliberately test-only: recreate DOM from safe scene fields, never
// copy attributes, original markup, IDs, or source metadata into rendered elements.
const harnessSource = String.raw`
import { importSvg } from './src/import/svg.ts';
import { ArtworkDocument } from './src/editor/document.ts';
import { ArtworkWorkspace } from './src/editor/workspace.ts';
import { decodeProject, encodeProject } from './src/project/codec.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset, evaluateRuntimeClip } from './src/runtime/asset.ts';
import { bakePosterSvg } from './src/export/bake.ts';
import { CanvasRenderer } from './src/player/render.ts';
import { IDENTITY } from './src/math/affine.ts';
import { pathData } from './src/import/path.ts';
import type { SceneNode, SvgScene } from './src/scene/types.ts';
export { importSvg };
const namespace = 'http://www.w3.org/2000/svg';
function sceneSvg(scene: SvgScene): string {
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('xmlns', namespace);
  svg.setAttribute('width', String(scene.width));
  svg.setAttribute('height', String(scene.height));
  svg.setAttribute('viewBox', '0 0 ' + scene.width + ' ' + scene.height);
  const defs = document.createElementNS(namespace,'defs');
  const clips = new Map<string,string>();
  for (const [index,definition] of scene.clipPaths.entries()) {
    const clip = document.createElementNS(namespace,'clipPath');
    const id = 'test-clip-'+index; clips.set(definition.id,id);
    clip.setAttribute('id',id); clip.setAttribute('clipPathUnits',definition.units);
    clip.setAttribute('transform','matrix('+definition.transform.join(' ')+')');
    if (!definition.display) clip.setAttribute('display','none');
    for (const shape of definition.shapes) {
      const path = document.createElementNS(namespace,'path');
      path.setAttribute('d',pathData(shape.commands));
      path.setAttribute('transform','matrix('+shape.transform.join(' ')+')');
      path.setAttribute('clip-rule',shape.clipRule);
      if (!shape.visible) path.setAttribute('display','none');
      clip.append(path);
    }
    defs.append(clip);
  }
  const gradients = new Map<string,string>();
  for (const [index,definition] of (scene.linearGradients ?? []).entries()) {
    const gradient = document.createElementNS(namespace,'linearGradient');
    const id = 'test-gradient-'+index; gradients.set(definition.id,id);
    gradient.setAttribute('id',id); gradient.setAttribute('gradientUnits',definition.units);
    gradient.setAttribute('gradientTransform','matrix('+definition.transform.join(' ')+')');
    for (const name of ['x1','y1','x2','y2'] as const) {
      const coordinate = definition[name];
      gradient.setAttribute(name,String(coordinate.value)+(coordinate.unit === 'percent' ? '%' : ''));
    }
    for (const stop of definition.stops) {
      const element = document.createElementNS(namespace,'stop');
      element.setAttribute('offset',String(stop.offset)); element.setAttribute('stop-color',stop.color);
      element.setAttribute('stop-opacity',String(stop.opacity)); gradient.append(element);
    }
    defs.append(gradient);
  }
  svg.append(defs);
  function append(node: SceneNode, parent: Element): void {
    const element = document.createElementNS(namespace, node.kind === 'group' ? 'g' : 'path');
    element.setAttribute('transform', 'matrix(' + node.transform.join(' ') + ')');
    element.setAttribute('opacity', String(node.opacity));
    if (node.clipPath !== null) {
      const clip = clips.get(node.clipPath);
      if (!clip) throw new Error('Unresolved normalized clip reference');
      element.setAttribute('clip-path','url(#'+clip+')');
    }
    if (!node.visible) {
      if (node.kind === 'path' && node.keepBoundsWhenHidden) element.setAttribute('visibility', 'hidden');
      else element.setAttribute('display', 'none');
    }
    const paint = node.paint;
    const resolve = (value: string | null): string => {
      if (value === null) return 'none';
      if (!value.startsWith('url(')) return value;
      const id = gradients.get(value.slice(5,-1));
      if (!id) throw new Error('Unresolved normalized gradient reference');
      return 'url(#'+id+')';
    };
    for (const [name, value] of [
      ['fill', resolve(paint.fill)], ['stroke', resolve(paint.stroke)],
      ['fill-rule', paint.fillRule], ['fill-opacity', paint.fillOpacity],
      ['stroke-opacity', paint.strokeOpacity], ['stroke-width', paint.strokeWidth],
      ['stroke-linecap', paint.lineCap], ['stroke-linejoin', paint.lineJoin],
      ['stroke-miterlimit', paint.miterLimit],
      ['stroke-dasharray', paint.dashArray.length ? paint.dashArray.join(' ') : 'none'],
      ['stroke-dashoffset', paint.dashOffset],
    ]) element.setAttribute(String(name), String(value));
    if (node.kind === 'path') element.setAttribute('d', pathData(node.commands));
    else for (const child of node.children) append(child, element);
    parent.append(element);
  }
  append(scene.root, svg);
  return new XMLSerializer().serializeToString(svg);
}
async function raster(source: string, width: number, height: number, scale: number): Promise<Uint8ClampedArray> {
  const url = URL.createObjectURL(new Blob([source], {type:'image/svg+xml'}));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D unavailable');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height).data;
  } finally {
    URL.revokeObjectURL(url);
  }
}
export async function clippedPixels(source: string) {
  const result = importSvg(source);
  if (result.status !== 'ready') throw new Error(JSON.stringify(result.report));
  const workspace = new ArtworkWorkspace();
  workspace.add(new ArtworkDocument(result.scene), 'Clip', { filename: 'clip.svg', originalSource: source });
  const project = decodeProject(encodeProject(workspace.capture()));
  const asset = decodeRuntimeAsset(encodeRuntimeAsset(compileRuntimeAsset(project)));
  const board = asset.artboards[0];
  const { width, height } = board.scene;
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const renderer = new CanvasRenderer(canvas);
  renderer.render(board, evaluateRuntimeClip(asset, board.id, null, 0), IDENTITY, null);
  const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  renderer.dispose();
  const sample = data => [[44,5],[55,5],[10,15]].map(([x,y]) => data[(y * width + x) * 4 + 3]);
  return [sample(await raster(source, width, height, 1)), sample(pixels), sample(await raster(bakePosterSvg(asset), width, height, 1))];
}
export async function compareSource(source: string, scale: number) {
  const result = importSvg(source);
  if (result.status !== 'ready') throw new Error(JSON.stringify(result.report));
  const scene = result.scene;
  // Supply an explicit viewport for the older viewBox-only fixtures. This does
  // not replace their authored viewBox, transforms, paint, or path geometry.
  const reference = new DOMParser().parseFromString(source, 'image/svg+xml');
  reference.documentElement.setAttribute('width', String(scene.width));
  reference.documentElement.setAttribute('height', String(scene.height));
  const [a, b] = await Promise.all([
    raster(new XMLSerializer().serializeToString(reference), scene.width, scene.height, scale),
    raster(sceneSvg(scene), scene.width, scene.height, scale),
  ]);
  let error = 0, colorError = 0, union = 0, opaqueColorErrors = 0, opaquePixels = 0, sourceCoverage = 0;
  for (let i = 0; i < a.length; i += 4) {
    const aa = a[i + 3]!, ba = b[i + 3]!;
    error += Math.abs(aa - ba);
    union += Math.max(aa, ba);
    sourceCoverage += aa;
    for (let channel = 0; channel < 3; channel++) colorError += Math.abs(a[i+channel]!*aa-b[i+channel]!*ba);
    if (aa === 255 && ba === 255) {
      opaquePixels++;
      if (Math.max(Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!),
        Math.abs(a[i + 2]! - b[i + 2]!)) > 3) opaqueColorErrors++;
    }
  }
  return {coverageError: union ? error / union : 1, premultipliedColorError: union ? colorError/(3*255*union) : 1, opaqueColorErrors, opaquePixels, sourceCoverage};
}
// Browser-owned reference for viewport sizing: lay out the ORIGINAL source inline
// (no width/height override) and measure its CSS box plus the user-space CTM.
export function intrinsicLayout(source: string) {
  const parsed = new DOMParser().parseFromString(source, 'image/svg+xml');
  const svg = document.importNode(parsed.documentElement, true) as unknown as SVGSVGElement;
  svg.style.display = 'block';
  const probe = document.createElementNS(namespace, 'g');
  svg.prepend(probe);
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:0;top:0;margin:0;padding:0;border:0';
  host.append(svg);
  document.body.append(host);
  try {
    const box = svg.getBoundingClientRect();
    const matrix = probe.getScreenCTM();
    if (!matrix) throw new Error('Probe has no screen CTM');
    return {width:box.width, height:box.height,
      transform:[matrix.a, matrix.b, matrix.c, matrix.d, matrix.e - box.left, matrix.f - box.top]};
  } finally {
    host.remove();
  }
}
`;

function ready(result: ImportResult): ReadyResult {
  assert.equal(result.status, 'ready', JSON.stringify(result.report));
  if (result.status !== 'ready') throw new Error('Expected ready scene');
  assert.ok(result.report.every(issue => issue.severity !== 'error'));
  return result;
}

function preorder(node: SceneNode): SceneNode[] {
  return [node, ...(node.kind === 'group' ? node.children.flatMap(preorder) : [])];
}

function nodeWithId(result: ReadyResult, sourceId: string): SceneNode {
  const node = preorder(result.scene.root).find(node => node.sourceId === sourceId);
  assert.ok(node, 'Missing source node ' + sourceId);
  return node;
}

function assertFinite(value: unknown): void {
  if (typeof value === 'number') assert.ok(Number.isFinite(value));
  else if (Array.isArray(value)) value.forEach(assertFinite);
  else if (value && typeof value === 'object') Object.values(value).forEach(assertFinite);
}

const svg = (body: string, attributes = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" ${attributes}>${body}</svg>`;
const rect = '<rect x="10" y="10" width="40" height="30"/>';
const sentinel = 'globalThis.__importSentinel=99';
const remote = 'https://svg-import.invalid/resource';

// One in-memory module and browser, no server, application UI, or persistent bundle.
test('safe SVG import preserves geometry and blocks unsupported or active content', {timeout:30000}, async t => {
  const fixture = await readFile(new URL('../fixtures/import-primitives.svg', import.meta.url), 'utf8');
  const nested = await readFile(new URL('../fixtures/nested-hole.svg', import.meta.url), 'utf8');
  const stroked = await readFile(new URL('../fixtures/stroked-arm.svg', import.meta.url), 'utf8');
  const layered = await readFile(new URL('../examples/kitchen/art/teapot.svg',import.meta.url),'utf8');
  const bundle = await build({
    stdin: {contents:harnessSource, resolveDir:fileURLToPath(new URL('../', import.meta.url)), sourcefile:'import-browser-harness.ts', loader:'ts'},
    bundle:true, write:false, format:'iife', globalName:'RigleafImport', platform:'browser', target:'es2023',
  });
  const output = bundle.outputFiles[0];
  assert.ok(output);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({viewport:{width:800,height:600}, deviceScaleFactor:1});
    const requests: string[] = [];
    await context.route('**/*', async route => {
      requests.push(route.request().url());
      await route.abort();
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addScriptTag({content:output.text});
    await page.evaluate(() => { window.__importSentinel = 0; });
    const importSource = (source: string) => page.evaluate(
      source => window.RigleafImport.importSvg(source), source,
    );

    await t.test('preserves source, hierarchy, duplicate source IDs, and local effective styles', async () => {
      const first = ready(await importSource(fixture));
      assert.equal(first.originalSource, fixture);
      assert.deepEqual(await importSource(fixture), first);
      assert.equal(first.scene.width, 420);
      assert.equal(first.scene.height, 320);
      assert.deepEqual(first.scene.viewBox, {minX:-10,minY:-20,width:280,height:200});
      assert.equal(first.scene.preserveAspectRatio, 'xMidYMid meet');
      assert.equal(first.scene.title, 'Safe imported primitives and local compositing');
      assert.match(first.scene.description, /All supported shapes/);
      assert.deepEqual(first.scene.root.transform, [1.5,0,0,1.5,17,43]);
      const nodes = preorder(first.scene.root);
      assert.equal(new Set(nodes.map(node => node.id)).size, nodes.length);
      assert.ok(nodes.every(node => typeof node.id === 'string' && node.id.length > 0));
      assert.ok(nodes.every(node => typeof node.name === 'string'));
      const duplicates = nodes.filter(node => node.sourceId === 'duplicate');
      assert.equal(duplicates.length, 2);
      assert.notEqual(duplicates[0]!.id, duplicates[1]!.id);
      const paths = nodes.filter(node => node.kind === 'path');
      assert.deepEqual(paths.slice(0,8).map(node => node.sourceKind),
        ['rect','circle','ellipse','line','polyline','polygon','path','path']);
      assert.ok(paths.every(node => node.commands.length > 0));
      assertFinite(first.scene);
      assert.deepEqual(nodeWithId(first, 'paint-layer').transform, [1,0,0,1,8,5]);
      assert.equal(nodeWithId(first, 'paint-layer').paint.strokeWidth, 2);
      assert.equal(duplicates[1]!.paint.strokeWidth, 3);
      assert.equal(duplicates[1]!.paint.fillOpacity, 0.8);
      assert.equal(duplicates[1]!.paint.lineCap, 'round');
      assert.equal(nodeWithId(first, 'line').paint.lineCap, 'square');
      assert.equal(nodeWithId(first, 'polyline').paint.lineJoin, 'miter');
      assert.equal(nodeWithId(first, 'polyline').paint.miterLimit, 6);
      assert.deepEqual(nodeWithId(first, 'polyline').paint.dashArray, [7,3,2,3]);
      assert.equal(nodeWithId(first, 'polyline').paint.dashOffset, 2);
      assert.equal(nodeWithId(first, 'polygon').paint.strokeOpacity, 0.6);
      assert.equal(nodeWithId(first, 'hole').paint.fillRule, 'evenodd');
      assert.equal(nodeWithId(first, 'composite').opacity, 0.65);
      assert.equal(nodeWithId(first, 'nested-opacity').opacity, 0.5);
      assert.equal(nodeWithId(first, 'inherited-style').opacity, 1);
      assert.equal(nodeWithId(first, 'inherited-style').paint.fillOpacity, 0.75);
      assert.equal(nodeWithId(first, 'inherited-style').paint.stroke, null);
      assert.equal(nodeWithId(first, 'not-visible').visible, false);
      const colors = await page.evaluate(({actual,expected}) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        return [actual,expected].map(color => {
          context.clearRect(0,0,1,1);
          context.fillStyle = color!;
          context.fillRect(0,0,1,1);
          return [...context.getImageData(0,0,1,1).data];
        });
      }, {actual:duplicates[1]!.paint.fill,expected:'#8e44ad'});
      assert.deepEqual(colors[0], colors[1], 'inline style overrides the fill attribute');
    });

    await t.test('inline priority, currentColor, visibility overrides, winding, and source limits remain explicit', async () => {
      const source = svg('<g visibility="hidden" color="rebeccapurple"><rect id="shown" visibility="visible" width="40" height="30" fill="green" style="fill: red !important; fill: blue; stroke: currentColor"/><rect id="hidden" width="10" height="10"/></g>');
      const result = ready(await importSource(source));
      const shown = nodeWithId(result,'shown');
      assert.equal(shown.visible,true);
      assert.equal(nodeWithId(result,'hidden').visible,false);
      assert.equal(shown.paint.fill,'red');
      assert.equal(shown.paint.stroke,'rebeccapurple');
      const comparison = await page.evaluate(source =>
        window.RigleafImport.compareSource(source,2),source);
      assert.ok(comparison.coverageError <= 0.01,JSON.stringify(comparison));
      assert.equal(comparison.opaqueColorErrors,0);
      const winding = svg('<path fill-rule="nonzero" d="M5 5H70V60H5Z M20 20V40H50V20Z"/>');
      const hole = await page.evaluate(source =>
        window.RigleafImport.compareSource(source,2),winding);
      assert.ok(hole.coverageError <= 0.01,JSON.stringify(hole));
      for (const oversized of [' '.repeat(2_000_001),svg('<g>'.repeat(65)+rect+'</g>'.repeat(65)),svg('<g/>'.repeat(10_001))]) {
        const blocked = await importSource(oversized);
        assert.equal(blocked.status,'blocked');
        assert.ok(blocked.report.some(issue => issue.code === 'resource-limit'));
      }
    });

    await t.test('inherited currentColor resolves against each element color, not the declaring ancestor', async () => {
      const source = svg('<g fill="currentColor" stroke="currentColor" stroke-width="4" color="red">'
        +'<rect id="own-color" x="6" y="10" width="18" height="20" color="blue"/>'
        +'<rect id="ancestor-color" x="34" y="10" width="18" height="20"/>'
        +'<rect id="explicit" x="62" y="10" width="18" height="20" color="blue" fill="lime" stroke="black"/>'
        +'<g color="navy"><rect id="inherit-keyword" x="90" y="10" width="18" height="20" fill="inherit" stroke="inherit"/></g>'
        +'<g fill="orange" color="purple"><rect id="reset" x="6" y="45" width="18" height="20"/></g>'
        +'</g>');
      const result = ready(await importSource(source));
      const paints = Object.fromEntries(['own-color','ancestor-color','explicit','inherit-keyword','reset']
        .map(id => [id,{fill:nodeWithId(result,id).paint.fill,stroke:nodeWithId(result,id).paint.stroke}]));
      assert.deepEqual(paints,{
        'own-color':{fill:'blue',stroke:'blue'},
        'ancestor-color':{fill:'red',stroke:'red'},
        explicit:{fill:'lime',stroke:'black'},
        'inherit-keyword':{fill:'navy',stroke:'navy'},
        reset:{fill:'orange',stroke:'purple'},
      });
      for (const scale of [1,2]) {
        const comparison = await page.evaluate(({source,scale}) =>
          window.RigleafImport.compareSource(source,scale),{source,scale});
        const detail = JSON.stringify({scale,...comparison});
        assert.ok(comparison.opaquePixels > 100,detail);
        assert.ok(comparison.coverageError <= 0.01,detail);
        assert.equal(comparison.opaqueColorErrors,0,detail);
      }
    });

    await t.test('viewport sizing matches the browser intrinsic layout of the original source', async () => {
      const open = (attributes: string) =>
        `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}><rect x="10" y="10" width="40" height="30"/></svg>`;
      const cases = [
        ['width only + viewBox',open('width="200" viewBox="0 0 100 50"'),200,100],
        ['width only + offset viewBox',open('width="250" viewBox="-20 10 100 50"'),250,125],
        ['height only + viewBox',open('height="90" viewBox="0 0 120 60"'),180,90],
        ['both + viewBox',open('width="200" height="100" viewBox="10 5 100 100" preserveAspectRatio="xMaxYMin meet"'),200,100],
        ['width only',open('width="200"'),200,150],
        ['height only',open('height="90"'),300,90],
        ['neither',open(''),300,150],
      ] as const;
      for (const [label,source,width,height] of cases) {
        const result = ready(await importSource(source));
        const layout = await page.evaluate(source => window.RigleafImport.intrinsicLayout(source),source);
        const detail = JSON.stringify({label,scene:{width:result.scene.width,height:result.scene.height,
          transform:result.scene.root.transform},layout});
        assert.ok(Math.abs(layout.width - width) < 1e-3 && Math.abs(layout.height - height) < 1e-3,
          'browser reference: '+detail);
        assert.ok(Math.abs(result.scene.width - layout.width) < 1e-3,detail);
        assert.ok(Math.abs(result.scene.height - layout.height) < 1e-3,detail);
        result.scene.root.transform.forEach((value,index) =>
          assert.ok(Math.abs(value - layout.transform[index]!) < 1e-3,detail));
      }
      // With only a viewBox the browser has an aspect ratio but no intrinsic size (it collapses
      // inline in a shrink-to-fit container). The editor's documented convention uses the
      // viewBox dimensions at scale 1, which preserves that ratio.
      const ratioOnly = ready(await importSource(open('viewBox="0 0 140 70"')));
      const layout = await page.evaluate(source => window.RigleafImport.intrinsicLayout(source),open('viewBox="0 0 140 70"'));
      assert.deepEqual({width:layout.width,height:layout.height},{width:0,height:0},'viewBox-only SVG has no intrinsic browser size');
      assert.deepEqual([ratioOnly.scene.width,ratioOnly.scene.height],[140,70]);
      assert.deepEqual([...ratioOnly.scene.root.transform],[1,0,0,1,0,0]);
    });

    await t.test('defaults and absolute units retain user-space stroke metrics', async () => {
      const basic = ready(await importSource(svg(rect)));
      const shape = basic.scene.root.children[0]!;
      assert.equal(shape.paint.stroke, null);
      assert.equal(shape.paint.fillRule, 'nonzero');
      assert.equal(shape.opacity, 1);
      assert.equal(shape.visible, true);
      assert.deepEqual(shape.transform, [1,0,0,1,0,0]);
      const units = ready(await importSource('<svg xmlns="http://www.w3.org/2000/svg" width="2in" height="25.4mm" viewBox="0 0 96 48"><path d="M0 10 H90" fill="none" stroke="black" stroke-width="3"/></svg>'));
      assert.ok(Math.abs(units.scene.width - 192) < 1e-8);
      assert.ok(Math.abs(units.scene.height - 96) < 1e-8);
      assert.deepEqual(units.scene.root.transform, [2,0,0,2,0,0]);
      assert.equal(units.scene.root.children[0]!.paint.strokeWidth, 3);
      for (const [unit, width] of [['px',96],['pt',72],['pc',6],['cm',2.54]] as const) {
        const result = ready(await importSource(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}${unit}" height="1in">${rect}</svg>`));
        assert.ok(Math.abs(result.scene.width - 96) < 1e-8, unit);
        assert.equal(result.scene.height, 96);
      }
    });

    await t.test('browser raster reference agrees on primitives, holes, strokes, transforms, and compositing', async () => {
      // Alpha error is normalized by painted coverage, not the mostly-empty canvas.
      // Opaque RGB uses a 3-channel-level tolerance; edge AA may differ slightly.
      const tolerances = {coverage:0.01, opaqueColorFraction:0.005};
      const sources = [
        ['primitives-meet',fixture],
        ['primitives-none',fixture.replace('xMidYMid meet','none')],
        ['primitives-aligned-meet',fixture.replace('width="420" height="320"','width="500" height="320"').replace('xMidYMid meet','xMaxYMin meet')],
        ['primitives-slice',fixture.replace('xMidYMid meet','xMidYMax slice')],
        ['nested-hole',nested],
        ['stroked-arm',stroked],
      ] as const;
      for (const [label,source] of sources) {
        for (const scale of [1,2]) {
          const comparison = await page.evaluate(({source,scale}) =>
            window.RigleafImport.compareSource(source, scale), {source,scale});
          const detail = JSON.stringify({label,scale,tolerances,...comparison});
          assert.ok(comparison.sourceCoverage > 255 * 100, detail);
          assert.ok(comparison.opaquePixels > 100, detail);
          assert.ok(comparison.coverageError <= tolerances.coverage, detail);
          assert.ok(comparison.opaqueColorErrors / comparison.opaquePixels <= tolerances.opaqueColorFraction, detail);
        }
      }
    });

    await t.test('layered SVG imports with local eye and tongue clipping',async () => {
      const result = ready(await importSource(layered));
      assert.equal(result.originalSource,layered);
      assert.equal(result.report.length,0);
      assert.equal(result.scene.clipPaths.length,3);
      for (const [nodeId,clipId] of [['Left_Eye_Clip','Left_Eye_Shape'],['Right_Eye_Clip','Right_Eye_Shape'],['Tongue_Clip','Mouth_Shape']]) {
        const node = nodeWithId(result,nodeId!);
        const definition = result.scene.clipPaths.find(clip => clip.sourceId === clipId);
        assert.ok(definition);
        assert.equal(node.clipPath,definition.id);
        assert.equal(definition.units,'userSpaceOnUse');
      }
      const duplicate = ready(await importSource(layered));
      assert.deepEqual(duplicate.scene,result.scene);
      const measurements = [];
      for (const scale of [0.5,1]) {
        const comparison = await page.evaluate(({source,scale}) => window.RigleafImport.compareSource(source,scale),{source:layered,scale});
        assert.ok(comparison.coverageError <= 0.01,JSON.stringify(comparison));
        assert.ok(comparison.opaquePixels > 1000);
        assert.ok(comparison.opaqueColorErrors/comparison.opaquePixels <= 0.005,JSON.stringify(comparison));
        measurements.push({scale,...comparison});
      }
      console.log('Layered SVG fidelity: '+JSON.stringify(measurements));
    });

    await t.test('hidden geometry sizes group clips without painting after project and runtime round trips', async () => {
      const source = `<svg xmlns="http://www.w3.org/2000/svg" width="140" height="20">
        <defs><clipPath id="half" clipPathUnits="objectBoundingBox"><rect width=".5" height="1"/></clipPath></defs>
        <g clip-path="url(#half)" visibility="hidden">
          <rect width="70" height="10" visibility="visible"/>
          <rect width="100" height="20"/>
          <rect width="140" height="20" display="none"/>
        </g></svg>`;
      // Clip ends at x=50, not 35 (missing hidden geometry) or 70 (including display:none).
      const samples = await page.evaluate(source => window.RigleafImport.clippedPixels(source), source);
      for (const [i, label] of ['native SVG','canvas player','baked poster'].entries()) {
        assert.deepEqual(samples[i], [255,0,0], label);
      }
    });

    await t.test('local clip units, transforms, clip-rule, inline styles, and namespaced labels preserve appearance',async () => {
      const sources = [
        svg('<defs><clipPath id="window" transform="translate(2 3)" clip-rule="evenodd"><path fill="none" d="M0 0H60V50H0Z M15 10V30H35V10Z"/><rect width="90" height="70" display="none"/></clipPath></defs><g transform="translate(5 4)" clip-path="url(&quot;#window&quot;)" app:label="Friendly layer" app:groupmode="layer"><rect id="paint" width="100" height="70" fill="red"/></g>',
          'xmlns:app="http://www.inkscape.org/namespaces/inkscape"'),
        svg(`<defs><clipPath id="window" clipPathUnits="objectBoundingBox" transform="translate(.1 .05)"><rect width=".5" height=".8" transform="translate(.05 0)"/></clipPath></defs><rect id="paint" x="10" y="10" width="90" height="60" style="fill: red; clip-path: url('#window')"/>`),
        svg('<defs><clipPath id="one"><circle cx="25" cy="25" r="20"/></clipPath></defs><g clip-path="url(#one)"><rect width="100" height="60" fill="blue"/></g>'),
        svg('<defs><clipPath id="one" display="none"><circle cx="25" cy="25" r="20"/></clipPath></defs><rect width="100" height="60" fill="blue" clip-path="url(#one)"/>'),
      ];
      for (const source of sources) {
        const result = ready(await importSource(source));
        assert.equal(result.scene.clipPaths.length,1);
        const comparison = await page.evaluate(source => window.RigleafImport.compareSource(source,2),source);
        assert.ok(comparison.coverageError <= 0.01,JSON.stringify(comparison));
        assert.ok(comparison.opaqueColorErrors/comparison.opaquePixels <= 0.005,JSON.stringify(comparison));
      }
      const label = ready(await importSource(sources[0]!));
      assert.equal(label.scene.root.children[0]!.name,'Friendly layer');
      assert.equal(label.scene.clipPaths[0]!.shapes[0]!.clipRule,'evenodd');
      assert.equal(label.scene.clipPaths[0]!.shapes[1]!.visible,false);
    });

    await t.test('static local linear gradients preserve stops, opacity, coordinates, units and transforms',async () => {
      const definitions = [
        '<linearGradient id="gradient" x1="0%" y1="0%" x2="100%" y2="100%" gradientTransform="translate(.1 0) rotate(5)"><stop offset="0" stop-color="red" stop-opacity=".2"/><stop offset="50%" style="stop-color: blue !important; stop-color: red; stop-opacity: 75%"/><stop offset="1" stop-color="#ffe080"/></linearGradient>',
        '<linearGradient id="gradient" gradientUnits="userSpaceOnUse" x1="10" y1="5" x2="100" y2="70" gradientTransform="translate(2 3)"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>',
        '<linearGradient id="gradient" gradientUnits="userSpaceOnUse" color="rebeccapurple" stop-opacity=".7"><stop offset="-.5" stop-color="currentColor"/><stop offset=".8" stop-color="white" stop-opacity="inherit"/><stop offset=".2" stop-color="blue"/><stop offset="200%" stop-color="black"/></linearGradient>',
      ];
      for (const definition of definitions) {
        const source = svg('<defs>'+definition+'</defs><g opacity=".8"><rect id="paint" x="10" y="5" width="100" height="70" fill="url(&quot;#gradient&quot;)" stroke="url(#gradient)" stroke-width="2"/></g>');
        const result = ready(await importSource(source));
        assert.equal(result.scene.linearGradients?.length,1);
        assert.equal(nodeWithId(result,'paint').paint.fill,'url(#gradient-0)');
        for (const scale of [1,2]) {
          const comparison = await page.evaluate(({source,scale}) => window.RigleafImport.compareSource(source,scale),{source,scale});
          assert.ok(comparison.coverageError <= .01,JSON.stringify(comparison));
          assert.ok(comparison.premultipliedColorError <= .01,JSON.stringify(comparison));
          assert.ok(comparison.opaquePixels === 0 || comparison.opaqueColorErrors/comparison.opaquePixels <= .005,JSON.stringify(comparison));
        }
      }
      const source = svg('<defs>'+definitions[1]!.replace('x1="10" y1="5" x2="100" y2="70"','x1="0%" y1="0%" x2="100%" y2="100%"')+'</defs><rect x="-20" y="-10" width="60" height="40" fill="url(#gradient)"/>','viewBox="-20 -10 60 40"');
      const comparison = await page.evaluate(source => window.RigleafImport.compareSource(source,2),source);
      assert.ok(comparison.coverageError <= .01,JSON.stringify(comparison));
      assert.ok(comparison.premultipliedColorError <= .01,JSON.stringify(comparison));
      assert.ok(comparison.opaqueColorErrors/comparison.opaquePixels <= .005,JSON.stringify(comparison));
    });

    await t.test('native Inkscape and Affinity files and page-relative sizes import', async () => {
      const inkscape = '<?xml version="1.0" encoding="UTF-8" standalone="no"?><svg width="210mm" height="297mm" viewBox="0 0 210 297" version="1.1" id="svg1" inkscape:version="1.3.2" sodipodi:docname="a.svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" xmlns="http://www.w3.org/2000/svg" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'+
        '<sodipodi:namedview id="nv" pagecolor="#fff" inkscape:zoom="0.75"><inkscape:grid type="xygrid"/><inkscape:rect width="50" height="50"/></sodipodi:namedview><metadata><rdf:RDF><rdf:li>x</rdf:li></rdf:RDF></metadata><defs><inkscape:path-effect effect="spiro" id="pe"/></defs>'+
        '<g inkscape:label="Layer 1" inkscape:groupmode="layer" id="layer1" font-family="Arial"><path style="fill:#f00;stroke-width:0.26;-inkscape-stroke:none;paint-order:normal;font-variant-ligatures:normal;mix-blend-mode:normal;marker:none" d="m 40,40 h 60 v 50 h -60 z" id="path1" sodipodi:nodetypes="ccccc" inkscape:path-effect="#pe"/></g></svg>';
      const result = ready(await importSource(inkscape));
      assert.equal(result.scene.root.children.length,1); assert.equal(result.scene.root.children[0]!.name,'Layer 1');
      const affinity = '<svg width="100%" height="100%" viewBox="0 0 300 200" xmlns="http://www.w3.org/2000/svg" xml:space="preserve" xmlns:serif="http://www.serif.com/" style="fill-rule:evenodd;clip-rule:evenodd;stroke-linejoin:round;stroke-miterlimit:2;"><g id="Body" serif:id="Body 1"><rect x="10" y="10" width="80" height="60" style="fill:rgb(235,87,87);"/></g></svg>';
      const sized = ready(await importSource(affinity)); assert.deepEqual([sized.scene.width,sized.scene.height],[300,200]);
      const icon = ready(await importSource('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12" width="1em" height="48"><path d="M0 0H9V9Z"/></svg>'));
      assert.deepEqual([icon.scene.width,icon.scene.height],[96,48]);
      for (const unsafe of [inkscape.replace('<inkscape:grid','<inkscape:grid onload="x()"'),inkscape.replace('<rdf:li>x</rdf:li>','<script>x()</script>'),
        inkscape.replace('marker:none','marker:url(#m)'),inkscape.replace('mix-blend-mode:normal','mix-blend-mode:multiply'),affinity.replace('viewBox="0 0 300 200"','')]) {
        assert.equal((await importSource(unsafe)).status,'blocked');
      }
    });

    await t.test('the header Illustrator writes imports without errors', async () => {
      const source = '<?xml version="1.0" encoding="utf-8"?>\n<!-- Generator: Adobe Illustrator 28.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->\n'+
        '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n'+
        '<svg version="1.1" id="Layer_1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px" viewBox="0 0 120 80" style="enable-background:new 0 0 120 80;" xml:space="preserve">'+
        '<style type="text/css">.st0{fill:#3B7DD8;}</style><rect x="10" y="10" class="st0" width="40" height="30"/></svg>';
      const result = ready(await importSource(source));
      assert.equal(result.originalSource,source); assert.deepEqual(result.report,[]);
      for (const unsafe of [source.replace('.dtd">','.dtd" [<!ENTITY x "y">]>'),source.replace('www.w3.org/Graphics','svg-import.invalid')]) {
        assert.equal((await importSource(unsafe)).status,'blocked');
      }
    });

    await t.test('stylesheet classes and local use references match browser rendering', async () => {
      const sources = [
        // Illustrator's default export: internal CSS plus a clip that reuses a shape.
        svg('<defs><style type="text/css"><![CDATA[ /* base */ .st0{clip-path:url(#cut);} .st1,.st2{fill:#F15A24;} .st2{stroke:#000;stroke-miterlimit:10;stroke-width:3px;opacity:.6;font-family:Arial} ]]></style>'+
          '<rect id="area" x="10" y="8" width="70" height="50"/></defs><clipPath id="cut"><use xlink:href="#area" transform="translate(2 1)" x="3" style="overflow:visible;"/></clipPath>'+
          '<g class="st0"><circle class="st1" cx="30" cy="30" r="25"/><rect class="st2" x="45" y="20" width="60" height="40"/></g>','xmlns:xlink="http://www.w3.org/1999/xlink"'),
        // Cascade: attribute < tag < class < id < inline, with !important, and stops styled by class.
        svg('<style>*{stroke:#0a0} rect{fill:blue} .a{fill:red} #x{fill:purple} .b{fill:orange!important} .s{stop-color:teal}</style>'+
          '<defs><linearGradient id="g"><stop offset="0" class="s"/><stop offset="1" stop-color="gold"/></linearGradient></defs>'+
          '<rect width="20" height="20" fill="gray"/><rect class="a" x="22" width="20" height="20"/><rect id="x" class="a" x="44" width="20" height="20"/>'+
          '<rect class="b" id="y" x="66" width="20" height="20" style="fill:black"/><rect class="a" x="88" width="20" height="20" style="fill:url(#g)"/>'),
        // Nested reuse inherits paint from each <use>, never from the original's parent.
        svg('<defs><g id="pair" fill-opacity=".8"><circle id="dot" r="9"/><use href="#dot" x="22" fill="green"/></g></defs>'+
          '<use href="#pair" x="20" y="20" fill="red"/><use href="#pair" transform="rotate(20) scale(1.2)" x="30" y="40" opacity=".5"/>'),
      ];
      for (const source of sources) {
        ready(await importSource(source));
        const comparison = await page.evaluate(source => window.RigleafImport.compareSource(source,2),source);
        assert.ok(comparison.coverageError <= .01,JSON.stringify(comparison));
        assert.ok(comparison.premultipliedColorError <= .01,JSON.stringify(comparison));
      }
      const radial = await importSource(svg('<defs><radialGradient id="g" cx="50%"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#00f"/></radialGradient></defs><circle r="40" fill="url(#g)"/>'));
      assert.equal(radial.status,'blocked');
      assert.equal(radial.report.length,1,'one unsupported gradient is one reported item');
    });

    await t.test('unsafe or unsupported SVG blocks the complete scene without active content or requests', async () => {
      const payloads: [string,string][] = [
        ['script',svg(`<script>${sentinel}</script>${rect}`)],
        ['event attribute',svg(`<rect width="40" height="30" onload="${sentinel}"/>`)],
        ['root event',svg(rect, `onload="${sentinel}"`)],
        ['foreignObject',svg(`<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml"><img src="${remote}" onerror="${sentinel}"/></div></foreignObject>`)],
        ['stylesheet element',svg(`<style>@import url(${remote}); rect { fill: red; }</style>${rect}`)],
        ['stylesheet URL',svg(`<style>.a{fill:url(${remote})}</style><rect class="a" width="40" height="30"/>`)],
        ['stylesheet escape',svg(String.raw`<style>.a{fill:u\72l(${remote})}</style><rect class="a" width="40" height="30"/>`)],
        ['stylesheet descendant selector',svg(`<style>g rect{fill:red}</style>${rect}`)],
        ['stylesheet pseudo selector',svg(`<style>rect:hover{fill:red}</style>${rect}`)],
        ['stylesheet unsupported property',svg(`<style>rect{mix-blend-mode:multiply}</style>${rect}`)],
        ['stylesheet media',svg(`<style media="print">rect{fill:red}</style>${rect}`)],
        ['malformed stylesheet',svg(`<style>rect{fill:red</style>${rect}`)],
        ['self-referencing use',svg('<g id="shape"><use href="#shape"/></g>')],
        ['mutually recursive use',svg('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>')],
        ['use of a definition',svg('<defs><clipPath id="shape"><rect width="4" height="4"/></clipPath></defs><use href="#shape"/>')],
        ['ambiguous use',svg('<rect id="shape" width="4" height="4"/><circle id="shape" r="4"/><use href="#shape"/>')],
        ['use expansion limit',svg('<defs><rect id="l0" width="1" height="1"/>'+Array.from({length:14},(_,i) => `<g id="l${i+1}"><use href="#l${i}"/><use href="#l${i}"/></g>`).join('')+'</defs><use href="#l14"/>')],
        ['stylesheet processing instruction',`<?xml-stylesheet type="text/css" href="${remote}"?>${svg(rect)}`],
        ['DTD',`<!DOCTYPE svg SYSTEM "${remote}">${svg(rect)}`],
        ['internal entity',`<!DOCTYPE svg [<!ENTITY size "40">]>${svg('<rect width="&size;" height="20"/>')}`],
        ['external entity',`<!DOCTYPE svg [<!ENTITY injected SYSTEM "${remote}">]>${svg('<title>&injected;</title>')}`],
        ['external href',svg(`<path d="M0 0L10 10" href="${remote}"/>`)],
        ['data href',svg('<path d="M0 0L10 10" href="data:image/svg+xml,%3Csvg/%3E"/>')],
        ['external base',svg(rect, `xml:base="${remote}"`)],
        ['paint URL',svg(`<rect width="40" height="30" fill="url(${remote})"/>`)],
        ['missing local paint target',svg('<rect width="40" height="30" style="fill: url(#gradient)"/>')],
        ['data paint',svg('<rect width="40" height="30" fill="url(data:image/svg+xml,%3Csvg/%3E)"/>')],
        ['XML-encoded paint URL',svg(`<rect width="40" height="30" fill="u&#114;l(${remote})"/>`)],
        ['escaped CSS URL',svg(String.raw`<rect width="40" height="30" style="fill: u\72l(https://svg-import.invalid/resource)"/>`)],
        ['escaped CSS property',svg(String.raw`<rect width="40" height="30" style="f\69ll: red"/>`)],
        ['escaped CSS color',svg(String.raw`<rect width="40" height="30" style="fill: \72 ed"/>`)],
        ['comment-obfuscated CSS',svg('<rect width="40" height="30" style="fill: u/**/rl(https://svg-import.invalid/resource)"/>')],
        ['unknown inline property',svg('<rect width="40" height="30" style="position: absolute; fill: red"/>')],
        ['unknown attribute',svg('<rect width="40" height="30" unexpected="ignored"/>')],
        ['unknown element',svg(`<widget/>${rect}`)],
        ['prototype name constructor',svg('<constructor/>')],
        ['prototype name toString',svg('<toString/>')],
        ['prototype name __proto__',svg('<__proto__/>')],
        ['foreign namespace',svg('<custom:rect xmlns:custom="urn:untrusted" width="40" height="30"/>')],
        ['gradient href chain',svg('<defs><linearGradient id="gradient" href="#other"><stop offset="0" stop-color="red"/></linearGradient></defs>'+rect)],
        ['external gradient href',svg(`<defs><linearGradient id="gradient" href="${remote}"><stop offset="0" stop-color="red"/></linearGradient></defs>${rect}`)],
        ['cross-document paint',svg('<rect width="40" height="30" fill="url(other.svg#gradient)"/>')],
        ['gradient paint fallback',svg('<rect width="40" height="30" fill="url(#gradient) red"/>')],
        ['gradient unsafe ID',svg('<defs><linearGradient id="bad)"><stop offset="0" stop-color="red"/></linearGradient></defs>'+rect)],
        ['gradient prototype ID',svg('<defs><linearGradient id="constructor"><stop offset="0" stop-color="red"/></linearGradient></defs>'+rect)],
        ['ambiguous gradient',svg('<defs><linearGradient id="gradient"><stop offset="0" stop-color="red"/></linearGradient><linearGradient id="gradient"><stop offset="0" stop-color="blue"/></linearGradient></defs><rect width="40" height="30" fill="url(#gradient)"/>')],
        ['gradient wrong target',svg('<path id="gradient" d="M0 0H10V10Z"/><rect width="40" height="30" fill="url(#gradient)"/>')],
        ['gradient resource stop',svg(`<defs><linearGradient id="gradient"><stop offset="0" stop-color="url(${remote})"/></linearGradient></defs>${rect}`)],
        ['gradient spread method',svg('<defs><linearGradient id="gradient" spreadMethod="reflect"><stop offset="0" stop-color="red"/></linearGradient></defs>'+rect)],
        ['gradient nested stop',svg('<defs><linearGradient id="gradient"><g><stop offset="0" stop-color="red"/></g></linearGradient></defs>'+rect)],
        ['gradient animation',svg('<defs><linearGradient id="gradient"><stop offset="0" stop-color="red"><animate attributeName="stop-color" values="red;blue"/></stop></linearGradient></defs>'+rect)],
        ['gradient invalid offset',svg('<defs><linearGradient id="gradient"><stop offset="NaN" stop-color="red"/></linearGradient></defs>'+rect)],
        ['radial gradient',svg('<radialGradient id="gradient"/>'+rect)],
        ['missing clip reference',svg('<rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['external clip URL',svg('<rect width="40" height="30" clip-path="url(https://svg-import.invalid/clip.svg#cut)"/>')],
        ['data clip URL',svg('<rect width="40" height="30" style="clip-path: url(data:image/svg+xml,%3Csvg/%3E)"/>')],
        ['cross-document clip reference',svg('<rect width="40" height="30" clip-path="url(other.svg#clip)"/>')],
        ['wrong target type',svg('<path id="clip" d="M0 0H10V10Z"/><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['ambiguous clip target',svg('<defs><clipPath id="clip"><rect width="20" height="20"/></clipPath><clipPath id="clip"><circle r="10"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['clip target collides with artwork',svg('<defs><clipPath id="clip"><rect width="20" height="20"/></clipPath></defs><path id="clip" d="M0 0H10V10Z"/><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['self clipping',svg('<defs><clipPath id="clip" clip-path="url(#clip)"><rect width="20" height="20"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['cyclic clip references',svg('<defs><clipPath id="a" clip-path="url(#b)"><rect width="20" height="20"/></clipPath><clipPath id="b" clip-path="url(#a)"><circle r="10"/></clipPath></defs><rect width="40" height="30" clip-path="url(#a)"/>')],
        ['clip child chaining',svg('<defs><clipPath id="clip"><rect width="20" height="20" clip-path="url(#clip)"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['unsupported clip units',svg('<defs><clipPath id="clip" clipPathUnits="viewport"><rect width="20" height="20"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['unsupported clip children',svg('<defs><clipPath id="clip"><g><rect width="20" height="20"/></g></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['active clip content',svg('<defs><clipPath id="clip"><script>'+sentinel+'</script><rect width="20" height="20" onload="'+sentinel+'"/></clipPath></defs><rect width="40" height="30" clip-path="url(#clip)"/>')],
        ['spoofed label namespace',svg('<g xmlns:inkscape="urn:untrusted" inkscape:label="Fake">'+rect+'</g>')],
        ['mask',svg('<mask id="mask"><rect width="20" height="20"/></mask>'+rect)],
        ['mask property',svg('<rect width="40" height="30" style="mask: url(#mask)"/>')],
        ['filter',svg('<filter id="filter"><feGaussianBlur stdDeviation="2"/></filter>'+rect)],
        ['filter property',svg('<rect width="40" height="30" filter="url(#filter)"/>')],
        ['text',svg('<text x="5" y="30">Unsupported text</text>')],
        ['external image',svg(`<image width="40" height="30" href="${remote}"/>`)],
        ['data image',svg('<image width="40" height="30" href="data:image/svg+xml,%3Csvg/%3E"/>')],
        ['pattern',svg('<pattern id="tile" width="10" height="10">'+rect+'</pattern>')],
        ['use',svg(`<use href="${remote}#shape"/>`)],
        ['local use',svg('<use href="#shape"/>')],
        ['xlink use',svg(`<use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="${remote}#shape"/>`)],
        ['animate',svg('<rect width="40" height="30"><animate attributeName="x" values="0;10" dur="1s"/></rect>')],
        ['animateTransform',svg('<g><animateTransform attributeName="transform" type="rotate" values="0;90" dur="1s"/>'+rect+'</g>')],
        ['set',svg('<rect width="40" height="30"><set attributeName="fill" to="red"/></rect>')],
        ['animateMotion',svg('<rect width="40" height="30"><animateMotion path="M0 0L10 10" dur="1s"/></rect>')],
      ];
      for (const [label,source] of payloads) {
        const result = await importSource(source);
        assert.equal(result.status, 'blocked', label);
        assert.equal(result.scene, null, label);
        assert.equal(result.originalSource, source, label);
        assert.ok(result.report.some(issue => issue.severity === 'error'), label);
        for (const issue of result.report) {
          for (const field of ['code','location','message','suggestion'] as const) {
            assert.ok(issue[field].trim().length > 0, label + ': empty ' + field);
          }
        }
      }
      assert.equal(await page.evaluate(() => window.__importSentinel), 0);
      assert.deepEqual(requests, [], 'inert import must not issue resource requests');
    });

    await t.test('invalid XML, geometry, transforms, viewports, and percent units are actionable blockers', async () => {
      const invalid = [
        '', '<svg', '<svg><g></svg>', '<html/>',
        '<svg xmlns="urn:not-svg" width="120" height="80"/>',
        svg('<rect width="-1" height="20"/>'),
        svg('<circle r="-2"/>'),
        svg('<ellipse rx="3" ry="-2"/>'),
        svg('<path d="M0 0 L 10"/>'),
        svg('<path d="M0 0 X 10 20"/>'),
        svg('<path d="M0 0 A 3 3 0 2 0 10 10"/>'),
        svg('<polygon points="0 0 20 0 10"/>'),
        svg('<line x1="NaN" x2="20"/>'),
        svg('<rect width="1e999" height="20"/>'),
        svg(rect, 'viewBox="0 0 0 80"'),
        svg(rect, 'viewBox="0 0 -120 80"'),
        svg(rect, 'viewBox="0 0 120"'),
        svg(rect, 'viewBox="0 0 120 Infinity"'),
        svg(rect, 'preserveAspectRatio="not-an-alignment"'),
        svg(rect, 'transform="matrix(1 0 0 1 4)"'),
        svg(rect, 'transform="rotate(not-a-number)"'),
        svg(rect, 'transform="translate(1 2) garbage"'),
        svg('<rect width="40" height="30" transform="scale(1e999)"/>'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="80"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="-1" height="80"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="80"/>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="50%"/>',
        svg('<rect width="50%" height="20"/>'),
        svg('<circle cx="50%" r="10"/>'),
        svg('<path d="M0 0L20 20" stroke="red" stroke-width="10%"/>'),
        svg('<path d="M0 0L20 20" stroke="red" stroke-dasharray="10% 2"/>'),
        svg('<rect width="40" height="30" fill="not-a-color"/>'),
        svg('<path d="M0 0L20 20" stroke="red" stroke-width="-2"/>'),
      ];
      for (const source of invalid) {
        const result = await importSource(source);
        assert.equal(result.status, 'blocked', source);
        assert.equal(result.scene, null, source);
        assert.equal(result.originalSource, source);
        assert.ok(result.report.some(issue => issue.severity === 'error'), source);
        for (const issue of result.report) {
          assert.ok(issue.code.trim() && issue.location.trim() && issue.message.trim() && issue.suggestion.trim(), source);
        }
      }
    });
    assert.equal(await page.evaluate(() => window.__importSentinel), 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
