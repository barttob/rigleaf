import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright';
import { encodeProject } from '../src/project/codec.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY } from '../src/math/affine.ts';
import { createRigIk, setRigIk } from '../src/rig/authoring.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { PathNode, SceneClipPath } from '../src/scene/types.ts';
import { armProject } from '../scripts/arm-asset.ts';
import { startPlayerServer } from '../scripts/player.ts';
import type * as PlayerModule from '../src/player/index.ts';

type Pixel = [number, number, number, number];
// Artboard point → canvas pixel under the default centered contain fit (scene 320×240).
async function pixel(page: Page, x: number, y: number): Promise<Pixel> {
  return page.evaluate(({ x, y }) => {
    const canvas = document.getElementById('canvas') as HTMLCanvasElement;
    const s = Math.min(canvas.width / 320, canvas.height / 240);
    const px = Math.round((canvas.width - 320 * s) / 2 + x * s), py = Math.round((canvas.height - 240 * s) / 2 + y * s);
    return [...canvas.getContext('2d')!.getImageData(px, py, 1, 1).data] as Pixel;
  }, { x, y });
}
const call = (page: Page, script: string): Promise<unknown> => page.evaluate(`(() => { const p = rigleafPlayer(); ${script} })()`);

function compositingAsset(): string {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const [marker, arm] = doc.scene.root.children as readonly PathNode[];
  const weighted = { ...arm!, opacity: 0.5, paint: { ...arm!.paint, fill: '#f00', stroke: '#00f', strokeWidth: 8 } };
  const shape = (path: string, clipRule: 'evenodd' | 'nonzero' = 'evenodd') =>
    ({ commands: parsePath(path), transform: IDENTITY, clipRule, visible: true });
  const union: SceneClipPath = { id: 'clip-0', sourceId: 'union', display: true, units: 'userSpaceOnUse', transform: IDENTITY, shapes: [
    shape('M10 10H90V80H10Z M20 20H40V60H20Z'),
    shape('M50 10H130V80H50Z'),
    shape('M120 10V80H150V10Z', 'nonzero'),
  ] };
  const scene = { ...doc.scene, clipPaths: [union, { ...union, id: 'clip-1', sourceId: 'hidden', display: false }], root: {
    ...doc.scene.root, children: [
      { ...marker!, opacity: 1, clipPath: union.id, commands: parsePath('M0 0H180V85H0Z') },
      weighted,
      { ...marker!, id: 'node-2', opacity: 1, clipPath: 'clip-1', commands: parsePath('M-90 140H110V200H-90Z') },
    ],
  } };
  return encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: {
    ...doc, scene, clips: [], bindings: [], weightedBindings: [createWeightedBinding(weighted, IDENTITY, doc.rig, 4)],
  } }] }));
}

/** The bent arm alone, painted with a gradient of one alpha throughout. */
function gradientAsset(opacity: number): string {
  const project = armProject(), board = project.artboards[0]!, doc = board.document, source = doc.scene.root.children[1] as PathNode;
  const arm: PathNode = { ...source, paint: { ...source.paint, fill: 'url(#gradient-0)' } };
  const scene = { ...doc.scene, root: { ...doc.scene.root, children: [arm] },
    linearGradients: [{ ...doc.scene.linearGradients![0]!, stops: [{ offset: 0, color: '#ff0000', opacity }, { offset: 1, color: '#0000ff', opacity }] }] };
  const clips = doc.clips.map(clip => ({ ...clip, tracks: clip.tracks.filter(track => track.target === 'bone') }));
  return encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: {
    ...doc, scene, clips, bindings: [], weightedBindings: [createWeightedBinding(arm, IDENTITY, doc.rig, 4, scene)] } }] }));
}

test('bent gradients have no seams or doubled overlaps in any engine', { timeout: 60000 }, async () => {
  const server = await startPlayerServer();
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
        await page.goto(server.url);
        for (const opacity of [1, 0.4]) {
          const results = await page.evaluate(async source => {
            const path = '/packages/player/dist/index.js';
            // Import the served bundle in the browser, not in the Node test process.
            const { AnimationPlayer } = await import(path) as typeof PlayerModule;
            const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:640px;height:480px'; document.body.prepend(canvas);
            const measured = [];
            for (const pixelRatio of [1, 1.5]) {
              const player = await AnimationPlayer.load({ canvas, source, clip: 'Bend', autoplay: false, pixelRatio });
              for (const time of [0, 1]) {
                player.seek(time);
                const s = canvas.width / 320, ctx = canvas.getContext('2d')!;
                // Inside the upper arm, clear of its antialiased outline in both poses.
                const { data, width } = ctx.getImageData(Math.round(66 * s), Math.round(100 * s), Math.round(56 * s), Math.round(20 * s));
                let low = 255, high = 0, jump = 0;
                for (let i = 0; i < data.length; i += 4) {
                  low = Math.min(low, data[i + 3]!); high = Math.max(high, data[i + 3]!);
                  if (i / 4 % width) jump = Math.max(jump, Math.abs(data[i]! - data[i - 4]!));
                }
                measured.push({ pixelRatio, time, low, high, jump });
              }
              player.destroy();
            }
            canvas.remove();
            return measured;
          }, gradientAsset(opacity));
          for (const result of results) {
            const label = `${engine.name()} ${JSON.stringify(result)}`, alpha = Math.round(255 * opacity);
            // Replacing translucent pixels rounds at 8 bits, and unpremultiplying magnifies it; a seam loses tens of levels.
            const rounding = opacity === 1 ? 1 : 5;
            assert.ok(Math.abs(result.low - alpha) <= rounding && Math.abs(result.high - alpha) <= rounding, label);
            assert.ok(result.jump <= (opacity === 1 ? 6 : 14), `smooth color: ${label}`);
          }
        }
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});

test('player overrides move an IK target and blend its limb back to rotations', async () => {
  const project = armProject(), board = project.artboards[0]!, rig = createRigIk(board.document.rig, 'bone-2', 'bone-3');
  const asset = (mix: number): string => encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document,
    rig: setRigIk(rig, 'bone-2', { targetId: 'bone-3', bend: 1, mix }) } }] }));
  const server = await startPlayerServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
    await page.goto(server.url);
    const result = await page.evaluate(async ([ik, rotations]) => {
      const path = '/packages/player/dist/index.js';
      const { AnimationPlayer } = await import(path) as typeof PlayerModule;
      const canvas = document.createElement('canvas'); canvas.style.cssText = 'width:640px;height:480px'; document.body.prepend(canvas);
      const shown = async (source: string, act: (player: PlayerModule.AnimationPlayer) => void): Promise<string> => {
        const player = await AnimationPlayer.load({ canvas, source, clip: 'Bend', autoplay: false, pixelRatio: 1 });
        player.seek(1); act(player);
        const image = canvas.toDataURL(); player.destroy(); return image;
      };
      const errors: string[] = [];
      const held = await shown(ik!, player => {
        for (const [bone, ikMix] of [['upper', 0], ['forearm', 2]] as const) {
          try { player.setBoneOverride(bone, { ikMix }); } catch (error) { errors.push((error as Error).message); }
        }
      });
      const reached = await shown(ik!, player => player.setBoneOverride('forearm target', { x: 150, y: 170 }));
      const released = await shown(ik!, player => player.setBoneOverride('forearm', { ikMix: 0 }));
      return { errors, reaches: reached !== held, releases: released !== held, matches: released === await shown(rotations!, () => {}) };
    }, [asset(1), asset(0)]);
    assert.deepEqual(result, { errors: ['Bone upper has no IK to blend', 'Bone override ikMix must be within 0–1'], reaches: true, releases: true, matches: true });
  } finally { try { await browser.close(); } finally { await server.close(); } }
});

test('standalone player plays, seeks, resizes, handles errors and cleans up', { timeout: 60000 }, async () => {
  const server = await startPlayerServer();
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 2 });
    const errors: string[] = [], requests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => requests.push(request.url()));
    await page.goto(server.url);
    await page.locator('#status').filter({ hasText: 'Weighted arm' }).waitFor();
    // No editor bundle, React or third-party requests.
    assert.ok(requests.every(url => url.startsWith(server.url.replace('/player/', '')) && !url.includes('editor')), requests.join('\n'));

    // Pixel ratio: backing store = CSS size × DPR.
    const size = () => page.evaluate(() => { const c = document.getElementById('canvas') as HTMLCanvasElement;
      const r = c.getBoundingClientRect(); return { w: c.width, h: c.height, cw: r.width, ch: r.height }; });
    let s = await size();
    assert.equal(s.w, Math.round(s.cw * 2)); assert.equal(s.h, Math.round(s.ch * 2));

    // Playback advances time.
    const t0 = Number(await call(page, 'return p.time;'));
    await page.waitForFunction(t => (globalThis as unknown as { rigleafPlayer(): { time: number } }).rigleafPlayer().time > t + 0.2, t0);
    assert.equal(await call(page, 'return p.playing;'), true);

    // Seeking reproduces the shared-evaluator pose: rest arm, then elbow bent −60° at t=1.
    await call(page, 'p.pause(); p.seek(0);');
    assert.deepEqual(await pixel(page, 2, 2), [0, 0, 0, 0], 'transparent background');
    assert.deepEqual(await pixel(page, 100, 110), [217, 130, 91, 255], 'weighted upper arm');
    assert.equal((await pixel(page, 200, 110))[3], 255, 'straight forearm');
    await call(page, 'p.seek(1);');
    assert.equal((await pixel(page, 200, 110))[3], 0, 'forearm left its rest position');
    // Forearm midpoint after rotating (180,110) by −60° about the elbow (140,110).
    assert.equal((await pixel(page, 140 + 40 * Math.cos(Math.PI / 3), 110 - 40 * Math.sin(Math.PI / 3)))[3], 255);
    // Rigid hand follows: its origin (220,110) maps to (180, 110 − 80 sin 60°); sample 12 units into the hand.
    const hx = 180 + 12 * Math.cos(Math.PI / 3), hy = 110 - 80 * Math.sin(Math.PI / 3) - 12 * Math.sin(Math.PI / 3);
    assert.equal((await pixel(page, hx, hy))[3], 255, 'rigid hand');
    const opaqueMarker = (await pixel(page, 30, 30))[3];
    await call(page, 'p.seek(0);');
    assert.ok((await pixel(page, 30, 30))[3] < opaqueMarker, 'animated opacity');

    // Loop wraps, play-once clamps and stops at the final frame.
    assert.equal(await call(page, 'p.seek(2.5); return p.time;'), 0.5);
    assert.equal(await call(page, 'p.setLoop(false); p.seek(5); return p.time;'), 2);
    await call(page, 'p.seek(1.9); p.setSpeed(2); p.play();');
    await page.waitForFunction(() => !(globalThis as unknown as { rigleafPlayer(): { playing: boolean } }).rigleafPlayer().playing);
    assert.equal(await call(page, 'return p.time;'), 2);

    // Resize: observed layout changes and explicit resize both rebuild the backing store.
    await page.setViewportSize({ width: 600, height: 500 });
    await page.waitForFunction(w => (document.getElementById('canvas') as HTMLCanvasElement).width < w, s.w);
    s = await size();
    assert.equal(s.w, Math.round(s.cw * 2));
    await call(page, 'p.resize(200, 150);');
    s = await size();
    assert.deepEqual([s.w, s.h], [400, 300]);
    await call(page, 'p.seek(0);');
    assert.deepEqual(await pixel(page, 100, 110), [217, 130, 91, 255], 'redrawn after resize');
    await page.screenshot({ path: '.proof/player.png' });

    // Cleanup: playback stops, canvas clears, the instance refuses reuse.
    await call(page, 'p.setLoop(true); p.play(); p.destroy(); p.destroy();');
    assert.equal(await call(page, 'return p.playing;'), false);
    const frozen = await call(page, 'return p.time;');
    await page.waitForTimeout(150);
    assert.equal(await call(page, 'return p.time;'), frozen);
    assert.deepEqual(await pixel(page, 100, 110), [0, 0, 0, 0]);
    assert.match(String(await call(page, 'try { p.seek(0); } catch (e) { return e.message; }')), /destroyed/);
    assert.deepEqual(errors, []);

    // Load errors are reported, not drawn.
    await page.goto(server.url + '?src=missing.json');
    await page.locator('#status[data-error]').filter({ hasText: /HTTP 404/ }).waitFor();
    await page.route('**/project.json', route => route.fulfill({ contentType: 'application/json', body: encodeProject(armProject()) }));
    await page.goto(server.url + '?src=project.json');
    await page.locator('#status[data-error]').filter({ hasText: 'Invalid animation asset: $.format' }).waitFor();
    assert.equal(await call(page, 'return p;'), null);
    assert.deepEqual(errors, []);

    const renderPage = await browser.newPage();
    const renderErrors: string[] = [];
    renderPage.on('pageerror', error => renderErrors.push(error.message));
    await renderPage.goto(new URL('/README.md', server.url).href);
    const rendering = await renderPage.evaluate(async source => {
      const path = '/packages/player/dist/index.js';
      // Import the served bundle in the browser, not in the Node test process.
      const { AnimationPlayer } = await import(path) as typeof PlayerModule;
      const canvas = document.createElement('canvas');
      canvas.style.cssText = 'display:block;width:480px;height:240px';
      document.body.prepend(canvas);
      const ctx = canvas.getContext('2d')!;
      const originalFill = ctx.fill;
      ctx.fill = () => { throw new Error('test paint failure'); };
      let rejected = '';
      try {
        await AnimationPlayer.load({ canvas, source, autoplay: false, background: '#fff' });
      } catch (error) { rejected = (error as Error).message; }
      ctx.fill = originalFill;
      const read = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];
      const failedAlpha = read(2, 2)[3];

      const player = await AnimationPlayer.load({ canvas, source, autoplay: false });
      const result = {
        rejected, failedAlpha,
        hole: read(110, 40)[3],
        union: [read(140, 40)[3], read(205, 40)[3]],
        weighted: read(180, 97),
        insideArtboard: read(85, 150)[3],
        letterbox: read(40, 150)[3],
      };
      player.destroy();
      return result;
    }, compositingAsset());
    assert.match(rendering.rejected, /Could not draw the initial animation frame.*test paint failure/);
    assert.equal(rendering.failedAlpha, 0, 'failed load clears even a partially painted background');
    assert.equal(rendering.hole, 0, 'each clip shape uses its own fill rule');
    assert.deepEqual(rendering.union, [255, 255], 'overlaps remain visible with either winding');
    assert.deepEqual(rendering.weighted, [0, 0, 255, 128], 'weighted fill and stroke composite before node opacity');
    assert.equal(rendering.insideArtboard, 255, 'hidden clip definition leaves artwork visible');
    assert.equal(rendering.letterbox, 0, 'artwork outside the artboard stays out of the letterbox');
    const project = armProject(), board = project.artboards[0]!, doc = board.document;
    const clips = doc.clips.map(clip => ({ ...clip, events: [{ time: 1, name: 'middle' }] }));
    const animated = encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...doc, clips } }] }));
    const playback = await renderPage.evaluateHandle(async source => {
      const path = '/packages/player/dist/index.js';
      // Import the served bundle in the browser, not in the Node test process.
      const { AnimationPlayer } = await import(path) as typeof PlayerModule;
      const parent = document.createElement('div'), canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 240;
      parent.hidden = true;
      parent.append(canvas);
      document.body.prepend(parent);
      const player = await AnimationPlayer.load({ canvas, source, autoplay: false, pixelRatio: 2 });
      parent.hidden = false;
      const events: string[] = [];
      for (const type of ['clipEvent', 'loop', 'crossFadeEnd', 'animationEnd', 'error'] as const) {
        player.on(type, event => events.push(event.type));
      }
      return { player, canvas, events };
    }, animated);
    await renderPage.waitForFunction(({ canvas }) => canvas.width === 640, playback, { timeout: 3000 });
    assert.deepEqual(await playback.evaluate(({ canvas }) => [
      canvas.clientWidth, canvas.clientHeight, canvas.width, canvas.height,
      canvas.getContext('2d')!.getImageData(200, 220, 1, 1).data[3],
    ]), [320, 240, 640, 480, 255], 'revealed canvas retains its intrinsic size and draws the paused pose at 2×');

    await playback.evaluate(({ player, canvas }) => {
      const ctx = canvas.getContext('2d')!;
      // The first nonzero step completes both the fade and at least one clip cycle.
      player.setSpeed(100000);
      const fill = ctx.fill;
      ctx.fill = (...args: unknown[]) => {
        if (!player.crossFading) throw new Error('playback paint failure');
        Reflect.apply(fill, ctx, args);
      };
    });
    for (const loop of [false, true]) {
      await playback.evaluate(({ player }, loop) => player.crossFade('Raise', { duration: player.duration, loop }), loop);
      await renderPage.waitForFunction(({ player }) => !player.playing, playback, { timeout: 3000 });
    }
    assert.deepEqual(await playback.evaluate(({ events }) => events), ['error', 'error'],
      'failed frames emit no markers, fade completion, end or loop');
    await playback.evaluate(({ player }) => player.destroy());
    await playback.dispose();
    assert.deepEqual(renderErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
