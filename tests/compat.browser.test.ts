import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, devices, firefox, webkit, type Browser, type BrowserType, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startPlayerServer } from '../scripts/player.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY } from '../src/math/affine.ts';
import { compileRuntimeAsset } from '../src/runtime/asset.ts';

// Step 20: the same checks in each Playwright engine. WebKit is Playwright's WebKit build, not Safari itself;
// mobile rows use Playwright device emulation (viewport, DPR, touch, user agent), not physical devices.
const ENGINES: readonly [string, BrowserType][] = [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]];
const ALPHA_LIMIT = 0.025, RGB_LIMIT = 0.025;

/** Weighted arm (weighted fill), rigid hand (objectBoundingBox linear gradient + stroke), translucent marker with an
 * animated opacity and a dashed stroke under a visible objectBoundingBox clip with an even-odd hole: every export feature advertised by the matrix. */
function matrixAsset() {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const root = { ...doc.scene.root, children: doc.scene.root.children.map(node => node.id === 'node-3'
    ? { ...node, clipPath: 'clip-0', paint: { ...node.paint, stroke: '#123456', strokeWidth: 3, dashArray: [4, 2], dashOffset: 1 } } : node) };
  return compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...doc,
    scene: { ...doc.scene, root, clipPaths: [{ id: 'clip-0', sourceId: 'marker-clip', display: true, units: 'objectBoundingBox', transform: IDENTITY,
      shapes: [{ transform: IDENTITY, clipRule: 'evenodd', visible: true, commands: parsePath('M-0.1 -0.1H0.7V1.1H-0.1Z M0.2 0.2H0.45V0.5H0.2Z') }] }] },
    ids: { ...doc.ids, usedNodeIds: [...doc.ids.usedNodeIds, 'clip-0'] },
  } }] });
}
const asset = matrixAsset();
const animated = (idPrefix: string) => bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, idPrefix });
const poster = (time: number, idPrefix = 'poster') => bakePosterSvg(asset, { clip: 'Bend', time, idPrefix });

const frames = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
/** A render captured over white and over black: Firefox's Playwright build lacks `omitBackground`, so alpha is
 * recovered as 255 − (white − black) and color is the over-white composite. */
interface Shot { readonly white: Buffer; readonly black: Buffer }
/** Coverage-normalized alpha error and share of common opaque pixels differing > 3 RGB levels, decoded in the page. */
function diff(page: Page, a: Shot, b: Shot): Promise<{ alpha: number; rgb: number }> {
  return page.evaluate(async shots => {
    const pixels = async (base64: string) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
      // DOM canvas: Playwright's Windows WebKit build has no OffscreenCanvas.
      const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    };
    const [pw, pk, qw, qk] = await Promise.all(shots.map(pixels));
    const alpha = (w: Uint8ClampedArray, k: Uint8ClampedArray, i: number) => 255 - (w[i]! - k[i]! + w[i + 1]! - k[i + 1]! + w[i + 2]! - k[i + 2]!) / 3;
    let d = 0, cover = 0, common = 0, off = 0;
    for (let i = 0; i < pw!.length; i += 4) {
      const a = alpha(pw!, pk!, i), b = alpha(qw!, qk!, i);
      d += Math.abs(a - b); cover += Math.max(a, b);
      if (a >= 254.5 && b >= 254.5) {
        common++;
        if (Math.max(Math.abs(pw![i]! - qw![i]!), Math.abs(pw![i + 1]! - qw![i + 1]!), Math.abs(pw![i + 2]! - qw![i + 2]!)) > 3) off++;
      }
    }
    return { alpha: cover ? d / cover : 0, rgb: common ? off / common : 0 };
  }, [a.white, a.black, b.white, b.black].map(buffer => buffer.toString('base64')));
}

/** Inline SVGs in one page, optionally all paused at `time`; returns one Shot per SVG. */
async function inline(page: Page, markups: readonly string[], time: number | null): Promise<Shot[]> {
  await page.setContent('<!doctype html><body style="margin:0;background:#fff"><div id="host"></div></body>');
  await page.evaluate(({ markups, time }) => {
    const host = document.getElementById('host')!;
    for (const markup of markups) {
      const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
      svg.setAttribute('width', '640'); svg.setAttribute('height', '480');
      host.append(document.importNode(svg, true));
    }
    if (time !== null) for (const svg of host.querySelectorAll('svg')) { svg.pauseAnimations(); svg.setCurrentTime(time); }
  }, { markups, time });
  await frames(page);
  // Clipped page screenshots: Firefox's Playwright build does not implement element screenshots of inline SVG.
  const boxes = await page.locator('#host > svg').evaluateAll(svgs => svgs.map(svg => { const r = svg.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }));
  const capture = async (background: string) => {
    await page.evaluate(background => { document.body.style.background = background; }, background);
    await frames(page);
    const shots: Buffer[] = [];
    for (const clip of boxes) shots.push(await page.screenshot({ clip }));
    return shots;
  };
  const white = await capture('#fff'), black = await capture('#000');
  return white.map((shot, i) => ({ white: shot, black: black[i]! }));
}

const harness = `import { importSvg } from './src/import/svg.ts'; export { importSvg };`;
const SUPPORTED_SOURCE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">
  <defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>
  <clipPath id="c" clipPathUnits="objectBoundingBox"><rect width="0.5" height="1"/></clipPath></defs>
  <rect width="80" height="40" fill="url(#g)" clip-path="url(#c)"/><path d="M10 60 Q50 100 90 60 Z" fill="#333" stroke="#000"/></svg>`;
const UNSUPPORTED: Readonly<Record<string, string>> = {
  radialGradient: '<defs><radialGradient id="r"><stop offset="0" stop-color="#f00"/></radialGradient></defs><rect width="10" height="10" fill="url(#r)"/>',
  mask: '<defs><mask id="m"><rect width="5" height="5" fill="#fff"/></mask></defs><rect width="10" height="10" mask="url(#m)"/>',
  filter: '<defs><filter id="f"><feGaussianBlur stdDeviation="2"/></filter></defs><rect width="10" height="10" filter="url(#f)"/>',
  text: '<text x="0" y="10">Hi</text>',
  image: '<image href="https://example.com/a.png" width="10" height="10"/>',
  script: '<script>window.__x = 1</script><rect width="10" height="10"/>',
};

test('compatibility matrix: inline/image SVG, duplicates, reduced motion, JSON desktop/mobile and import per engine', { timeout: 300000 }, async () => {
  const bundle = await build({ stdin: { contents: harness, resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'compat-harness.ts', loader: 'ts' },
    bundle: true, write: false, format: 'iife', globalName: 'RigleafImport', platform: 'browser', target: 'es2023' });
  const importer = bundle.outputFiles[0]!.text;
  const server = await startPlayerServer();
  const origin = server.url.replace('/player/', '');
  const results: Record<string, Record<string, unknown>> = {};
  try {
    for (const [name, type] of ENGINES) {
      let browser: Browser | undefined;
      const row: Record<string, unknown> = {};
      results[name] = row;
      try {
        browser = await type.launch();
        row.version = browser.version();
        const page = await browser.newPage({ viewport: { width: 1400, height: 1100 }, deviceScaleFactor: 1 });

        // Inline SVG: paused SMIL frames versus exact posters at, between and across loop samples.
        const inlineFidelity: Record<string, { alpha: number; rgb: number }> = {};
        for (const [label, time, reference] of [['sample 1.0 s', 1, 1], ['between 0.5167 s', 0.5 + 1 / 60, 0.5 + 1 / 60],
          ['between 1.35 s', 1.35, 1.35], ['loop boundary 2.0 s → 0', 2, 0]] as const) {
          const [live] = await inline(page, [animated('live')], time);
          const [still] = await inline(page, [poster(reference)], null);
          const result = await diff(page, live!, still!);
          inlineFidelity[label] = result;
          assert.ok(result.alpha <= ALPHA_LIMIT && result.rgb <= RGB_LIMIT, `${name} inline ${label}: ${JSON.stringify(result)}`);
        }
        const [bent] = await inline(page, [animated('live')], 1), [rest] = await inline(page, [poster(0)], null);
        assert.ok((await diff(page, bent!, rest!)).alpha > 0.05, `${name}: the metric detects pose differences`);
        row.inline = inlineFidelity;

        // Duplicate inline instances: distinct prefixes keep IDs unique and both copies render the same frame,
        // including the clip and gradient references.
        const pair = await inline(page, [animated('first'), animated('second')], 1);
        const unique = await page.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(e => e.id); return ids.length === new Set(ids).size; });
        const duplicate = await diff(page, pair[0]!, pair[1]!);
        assert.ok(unique && duplicate.alpha <= 0.01 && duplicate.rgb <= 0.01, `${name} duplicates: ${JSON.stringify(duplicate)}`);
        const versusPoster = await diff(page, pair[1]!, (await inline(page, [poster(1)], null))[0]!);
        assert.ok(versusPoster.alpha <= ALPHA_LIMIT, `${name} second instance: ${JSON.stringify(versusPoster)}`);
        row.duplicates = { uniqueIds: unique, firstVsSecond: duplicate, secondVsPoster: versusPoster };

        // Image SVG: an <img> keeps animating on its own document timeline.
        await page.setContent('<!doctype html><body style="margin:0"><img id="img" width="640" height="480"></body>');
        await page.evaluate(svg => new Promise<void>((resolve, reject) => {
          const img = document.getElementById('img') as HTMLImageElement;
          img.onload = () => resolve(); img.onerror = () => reject(new Error('image failed'));
          img.src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        }), animated('img'));
        const shots: Shot[] = [];
        const img = await page.locator('#img').evaluate(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
        // Over an opaque white page, each capture is its own white and black reference (alpha 255 everywhere).
        for (let i = 0; i < 3; i++) { await page.waitForTimeout(350); const shot = await page.screenshot({ clip: img }); shots.push({ white: shot, black: shot }); }
        const imageMotion = Math.max((await diff(page, shots[0]!, shots[1]!)).rgb, (await diff(page, shots[1]!, shots[2]!)).rgb);
        assert.ok(imageMotion > 0.001, `${name}: SVG in <img> animates`);
        row.image = { animates: true, maxFrameChange: imageMotion };

        // Reduced motion: the no-JavaScript <picture> example selects the poster; the JSON player does not autoplay.
        const picture = async (reducedMotion: 'reduce' | 'no-preference') => {
          const context = await browser!.newContext({ reducedMotion, javaScriptEnabled: false });
          try {
            const p = await context.newPage();
            await p.goto(`${origin}/examples/svg/`);
            return await p.locator('#arm').evaluate(img => new URL((img as HTMLImageElement).currentSrc).pathname);
          } finally { await context.close(); }
        };
        const reduced = await picture('reduce'), normal = await picture('no-preference');
        assert.equal(reduced, '/.proof/arm-poster.svg', `${name} reduced motion`);
        assert.equal(normal, '/.proof/arm-bend.svg', `${name} normal motion`);
        row.reducedMotion = { svgPicture: { reduce: reduced, normal } };

        // JSON player: desktop for every engine, plus device emulation where Playwright supports it (not Firefox).
        const profiles: [string, Parameters<Browser['newContext']>[0]][] = [['desktop', { viewport: { width: 900, height: 700 }, deviceScaleFactor: 2 }]];
        if (name === 'chromium') profiles.push(['Pixel 7 (emulated)', devices['Pixel 7']]);
        if (name === 'webkit') profiles.push(['iPhone 14 (emulated)', devices['iPhone 14']]);
        profiles.push(['reduced motion', { reducedMotion: 'reduce' }]);
        const json: Record<string, unknown> = {};
        for (const [label, options] of profiles) {
          const context = await browser.newContext(options);
          try {
            const p = await context.newPage();
            const errors: string[] = [];
            p.on('pageerror', error => errors.push(error.message));
            await p.goto(server.url);
            await p.locator('#status').filter({ hasText: 'Weighted arm' }).waitFor();
            const state = () => p.evaluate(() => {
              const player = (globalThis as unknown as { rigleafPlayer(): { time: number; playing: boolean } }).rigleafPlayer();
              const canvas = document.getElementById('canvas') as HTMLCanvasElement;
              return { time: player.time, playing: player.playing, width: canvas.width, dpr: devicePixelRatio, image: canvas.toDataURL() };
            });
            const a = await state();
            await p.waitForTimeout(400);
            const b = await state();
            if (label === 'reduced motion') {
              assert.ok(!b.playing && a.image === b.image, `${name} JSON reduced motion stays paused`);
            } else {
              assert.ok(b.playing && b.time !== a.time && a.image !== b.image, `${name} ${label} JSON playback advances`);
            }
            // Seek is deterministic: bent frame differs from rest.
            const seekImage = (t: number) => p.evaluate(t => {
              const player = (globalThis as unknown as { rigleafPlayer(): { pause(): void; seek(t: number): void } }).rigleafPlayer();
              player.pause(); player.seek(t);
              return (document.getElementById('canvas') as HTMLCanvasElement).toDataURL();
            }, t);
            assert.notEqual(await seekImage(1), await seekImage(0), `${name} ${label} seek`);
            assert.deepEqual(errors, []);
            json[label] = { playing: b.playing, advanced: b.time - a.time, canvasWidth: b.width, devicePixelRatio: b.dpr };
          } finally { await context.close(); }
        }
        row.json = json;

        // Import in this engine's XML parser: supported gradient/clip normalize; unsupported content blocks with a report.
        await page.setContent('<!doctype html><body></body>');
        await page.addScriptTag({ content: importer });
        const imported = await page.evaluate(({ supported, unsupported }) => {
          const { importSvg } = (globalThis as unknown as { RigleafImport: { importSvg(s: string): { status: string; scene: { clipPaths: unknown[]; linearGradients: unknown[] } | null; report: { code: string; severity: string }[] } } }).RigleafImport;
          const ok = importSvg(supported);
          const blocked = Object.fromEntries(Object.entries(unsupported).map(([key, body]) => {
            const result = importSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`);
            return [key, { status: result.status, codes: result.report.filter(i => i.severity === 'error').map(i => i.code) }];
          }));
          return { supported: { status: ok.status, clips: ok.scene?.clipPaths.length, gradients: ok.scene?.linearGradients.length }, blocked,
            executed: (globalThis as unknown as { __x?: number }).__x ?? 0 };
        }, { supported: SUPPORTED_SOURCE, unsupported: UNSUPPORTED });
        assert.deepEqual(imported.supported, { status: 'ready', clips: 1, gradients: 1 }, `${name} supported import`);
        for (const [key, result] of Object.entries(imported.blocked)) {
          assert.ok(result.status === 'blocked' && result.codes.length > 0, `${name} ${key}: ${JSON.stringify(result)}`);
        }
        assert.equal(imported.executed, 0);
        row.import = imported;
      } catch (error) {
        row.failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        await browser?.close();
        await mkdir('.proof', { recursive: true });
        await writeFile('.proof/compat-results.json', JSON.stringify(results, null, 2) + '\n');
      }
    }
  } finally { await server.close(); }
});
