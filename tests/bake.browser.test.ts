import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { armAssetJson, armProject } from '../scripts/arm-asset.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY } from '../src/math/affine.ts';
import { compileRuntimeAsset, decodeRuntimeAsset } from '../src/runtime/asset.ts';

const asset = decodeRuntimeAsset(armAssetJson());
const loop = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, idPrefix: 'loop' });
const once = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, loop: false, idPrefix: 'once' });
// Step 19: adaptive output (fewer samples) must stay visually equivalent between its sparser samples too.
const adaptive = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 60, tolerance: 0.1, idPrefix: 'adapt' });
const poster = (time: number) => bakePosterSvg(asset, { clip: 'Bend', time, idPrefix: 'poster' });
const SCALE = 2;

/** Renders `animated` paused at `time` and the exact poster frame at `reference`, both by the same SVG
 * renderer, and returns coverage-normalized alpha error and the share of common opaque pixels differing > 3 RGB levels. */
async function compare(page: Page, animated: string, time: number, reference: number): Promise<{ alpha: number; rgb: number }> {
  await page.evaluate(({ animated, still, time, scale }) => {
    const host = document.getElementById('host')!;
    host.innerHTML = '';
    for (const markup of [animated, still]) {
      const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement as unknown as SVGSVGElement;
      svg.setAttribute('width', String(320 * scale)); svg.setAttribute('height', String(240 * scale));
      host.append(document.importNode(svg, true));
    }
    const live = host.firstElementChild as SVGSVGElement;
    live.pauseAnimations();
    live.setCurrentTime(time);
  }, { animated, still: poster(reference), time, scale: SCALE });
  // Two frames so paused SMIL state is painted; the ES2023 lib target lacks Promise.withResolvers.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const [a, b] = await Promise.all([0, 1].map(i => page.locator('#host svg').nth(i).screenshot({ omitBackground: true })));
  if (!a || !b) throw new Error('Missing screenshot');
  return page.evaluate(async ([a, b]) => {
    const pixels = async (base64: string) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    };
    const [p, q] = [await pixels(a!), await pixels(b!)];
    let diff = 0, cover = 0, common = 0, off = 0;
    for (let i = 0; i < p.length; i += 4) {
      diff += Math.abs(p[i + 3]! - q[i + 3]!); cover += Math.max(p[i + 3]!, q[i + 3]!);
      if (p[i + 3] === 255 && q[i + 3] === 255) {
        common++;
        if (Math.max(Math.abs(p[i]! - q[i]!), Math.abs(p[i + 1]! - q[i + 1]!), Math.abs(p[i + 2]! - q[i + 2]!)) > 3) off++;
      }
    }
    return { alpha: diff / cover, rgb: off / common };
  }, [a.toString('base64'), b.toString('base64')]);
}

test('baked SVG matches exact frames at and between samples, at the loop boundary and the play-once end', { timeout: 60000 }, async () => {
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
    await page.setContent('<!doctype html><body style="margin:0;background:transparent"><div id="host"></div></body>');
    const report: Record<string, { alpha: number; rgb: number }> = {};
    const cases: [string, string, number, number, number][] = [
      // label, document, animation time, reference clip time, max alpha error
      ['sample 1.0 s', loop, 1, 1, 0.005],
      ['between samples 0.5167 s', loop, 0.5 + 1 / 60, 0.5 + 1 / 60, 0.025],
      ['between samples 1.35 s', loop, 1.35, 1.35, 0.025],
      ['before loop end 1.99 s', loop, 1.99, 1.99, 0.025],
      ['loop boundary 2.0 s → 0', loop, 2, 0, 0.005],
      ['second iteration 2.5167 s', loop, 2.5 + 1 / 60, 0.5 + 1 / 60, 0.025],
      ['play-once 1.0167 s', once, 1 + 1 / 60, 1 + 1 / 60, 0.025],
      ['play-once final frame 3 s', once, 3, 2, 0.005],
      ['adaptive between samples 0.37 s', adaptive, 0.37, 0.37, 0.025],
      ['adaptive between samples 1.23 s', adaptive, 1.23, 1.23, 0.025],
      ['adaptive before loop end 1.99 s', adaptive, 1.99, 1.99, 0.025],
      ['adaptive loop boundary 2.0 s → 0', adaptive, 2, 0, 0.005],
    ];
    for (const [label, svg, time, reference, limit] of cases) {
      const result = await compare(page, svg, time, reference);
      report[label] = result;
      assert.ok(result.alpha <= limit, `${label}: alpha ${result.alpha}`);
      // Between samples, interpolated edges legitimately shift inside opaque overlaps (hand stroke over arm).
      assert.ok(result.rgb <= limit, `${label}: rgb ${result.rgb}`);
    }
    // Sanity: the metric does detect pose differences.
    assert.ok((await compare(page, loop, 1, 0)).alpha > 0.05);
    await mkdir('.proof', { recursive: true });
    await writeFile('.proof/bake-fidelity.json', JSON.stringify(report, null, 2) + '\n');

    // Two inline instances coexist: prefixed IDs never collide.
    await page.setContent(`<!doctype html><body>${loop}${once}</body>`);
    assert.equal(await page.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(e => e.id); return ids.length === new Set(ids).size; }), true);

    // Standalone file: valid XML, no active or external content, animates with JavaScript disabled.
    await writeFile('.proof/arm-bend.svg', loop);
    await writeFile('.proof/arm-poster.svg', poster(0));
    const svgPage = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 400, height: 300 } });
    await svgPage.route('http://rigleaf.test/arm.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: loop }));
    const requests: string[] = [];
    svgPage.on('request', request => requests.push(request.url()));
    await svgPage.goto('http://rigleaf.test/arm.svg');
    const structure = await page.evaluate(text => {
      const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
      return { errors: doc.querySelectorAll('parsererror').length, unsafe: doc.querySelectorAll('script,image,use,foreignObject,style,[href]').length };
    }, loop);
    assert.deepEqual(structure, { errors: 0, unsafe: 0 });
    const forearm = svgPage.locator('svg > g > g path').first();
    const first = await forearm.boundingBox();
    await svgPage.waitForTimeout(700);
    const later = await forearm.boundingBox();
    assert.notDeepEqual(first, later, 'native SMIL deforms the arm');
    assert.deepEqual(requests, ['http://rigleaf.test/arm.svg']);
    await svgPage.screenshot({ path: '.proof/bake-standalone.png' });
    console.log('Bake fidelity: ' + JSON.stringify(report));
  } finally {
    await browser?.close();
  }
});

test('native SVG honors off-grid stepped transforms and opacity, and disabled clipping stays disabled', async () => {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const root = { ...doc.scene.root, children: doc.scene.root.children.map(node => node.id === 'node-3' ? { ...node, clipPath: 'clip-0' } : node) };
  const source = compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...doc,
    scene: { ...doc.scene, root, clipPaths: [{
      id: 'clip-0', sourceId: 'disabled', display: false, units: 'userSpaceOnUse', transform: IDENTITY,
      shapes: [{ transform: IDENTITY, clipRule: 'nonzero', visible: true, commands: parsePath('M0 0H5V5H0Z') }],
    }] },
    ids: { ...doc.ids, usedNodeIds: [...doc.ids.usedNodeIds, 'clip-0'] },
    clips: [{ id: 'clip-1', name: 'Steps', duration: 1, tracks: [
      { target: 'artwork', id: 'node-3', property: 'x', keys: [{ time: 0, value: 0, easing: 'stepped' },
        { time: 0.503, value: 100, easing: 'stepped' }, { time: 1, value: 130 }] },
      { target: 'artwork', id: 'node-3', property: 'opacity', keys: [{ time: 0, value: 1, easing: 'stepped' }, { time: 0.503, value: 0.25 }] },
    ] }],
  } }] });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const poster = bakePosterSvg(source, { clip: 'Steps' });
    for (const sampling of [{}, { tolerance: 0.1 }]) {
      const svg = bakeAnimatedSvg(source, { ...sampling, clip: 'Steps', loop: false });
      await page.setContent(svg);
      const samples = await page.evaluate(() => {
        const svg = document.querySelector('svg')!;
        const marker = document.querySelector<SVGGraphicsElement>('path[fill="#3a9d5d"]')!;
        svg.pauseAnimations();
        return [0.502, 0.503, 0.504, 0.999, 1, 1.1].map(time => {
          svg.setCurrentTime(time);
          return [marker.getCTM()!.e, Number(getComputedStyle(marker).opacity)];
        });
      });
      assert.deepEqual(samples, [[0, 1], [100, 0.25], [100, 0.25], [100, 0.25], [130, 0.25], [130, 0.25]]);
      const alpha = await page.evaluate(async images => Promise.all(images.map(async text => {
        const image = new Image();
        const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
        try {
          image.src = url;
          await image.decode();
          const ctx = new OffscreenCanvas(320, 240).getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          return ctx.getImageData(30, 30, 1, 1).data[3];
        } finally { URL.revokeObjectURL(url); }
      })), [svg, poster]);
      assert.deepEqual(alpha, [255, 255]);
    }
  } finally { await browser.close(); }
});
