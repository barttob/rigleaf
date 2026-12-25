import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, release, totalmem } from 'node:os';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { chromium, devices, firefox, webkit, type Browser, type BrowserType, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startPlayerServer } from '../scripts/player.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import type * as PlayerModule from '../src/player/index.ts';
import type { PathNode } from '../src/scene/types.ts';

// Step 21: measured first, budgets set afterwards from the recorded values (DEVELOPMENT.md, "Performance").
// Size budgets sit ~15–50% above the measured bytes; time budgets leave 3–5× headroom over the slowest reference engine
// so slower machines pass. They are regression alarms, not device promises. Frame cost is main-thread CPU time of evaluate + Canvas 2D draw calls (player.seek),
// excluding GPU rasterization.
const BUDGET = {
  playerGzip: 72 * 1024,
  armAssetGzip: 4 * 1024,
  armSvgGzip: 48 * 1024,
  loadMs: 100,
  armFrameMs: 1,
  crowdFrameMs: 8,
  throttledArmFrameMs: 3,
} as const;

/** 16 overlapping weighted arms on the arm rig: a heavier scene to show how frame cost scales with samples. */
function crowdAsset(): string {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const arm = doc.scene.root.children.find(node => node.id === 'node-1') as PathNode;
  const copies = Array.from({ length: 16 }, (_, i) => ({ ...arm, id: `node-${4 + i}`, name: `Arm ${i + 1}` }));
  return encodeRuntimeAsset(compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...doc,
    scene: { ...doc.scene, root: { ...doc.scene.root, children: [...doc.scene.root.children, ...copies] } },
    weightedBindings: [...doc.weightedBindings, ...copies.map(copy => createWeightedBinding(copy, arm.transform, doc.rig, 8))],
    ids: { ...doc.ids, nextNode: 20, usedNodeIds: [...doc.ids.usedNodeIds, ...copies.map(copy => copy.id)] },
  } }] }));
}

interface Timing { readonly loadMs: number; readonly frameMeanMs: number; readonly frameP95Ms: number }
/** Loads `json` with the built package into a fresh 640×480 canvas and times 240 seeks across the Bend clip. */
async function measure(page: Page, origin: string, json: string): Promise<Timing> {
  return page.evaluate(async ({ origin, json }) => {
    const { AnimationPlayer } = await import(`${origin}/packages/player/dist/index.js`) as typeof PlayerModule; // in-page import of the built package, not a Node module
    const canvas = Object.assign(document.createElement('canvas'), { style: 'width:640px;height:480px;display:block' });
    document.body.replaceChildren(canvas);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const start = performance.now();
    const player = await AnimationPlayer.load({ canvas, src: url, autoplay: false, clip: 'Bend' });
    const loadMs = performance.now() - start;
    URL.revokeObjectURL(url);
    for (let i = 0; i < 30; i++) player.seek(i / 15); // warm-up (JIT)
    const samples: number[] = [];
    for (let i = 0; i < 240; i++) {
      const t0 = performance.now();
      player.seek((i / 240) * 2);
      samples.push(performance.now() - t0);
    }
    canvas.getContext('2d')!.getImageData(0, 0, 1, 1); // flush before teardown
    player.destroy();
    samples.sort((a, b) => a - b);
    return { loadMs, frameMeanMs: samples.reduce((a, b) => a + b, 0) / samples.length, frameP95Ms: samples[Math.floor(samples.length * 0.95)]! };
  }, { origin, json });
}

test('measured player size, asset sizes, load time and frame cost stay within budgets', { timeout: 300000 }, async () => {
  const server = await startPlayerServer();
  const origin = server.url.replace('/player/', '');
  try {
    const armJson = await readFile('.proof/arm.rigleaf.json', 'utf8'), crowdJson = crowdAsset();
    const asset = decodeRuntimeAsset(armJson);
    const svg30 = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30 }), svgAdaptive = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 60, tolerance: 0.1 });
    const poster = bakePosterSvg(asset, { clip: 'Bend' });
    const size = (text: string) => ({ bytes: Buffer.byteLength(text), gzip: gzipSync(text).byteLength });
    const index = await readFile('packages/player/dist/index.js');
    const chunks = [...(index.toString().matchAll(/from"\.\/(chunks\/[^"]+\.js)"/g))].map(m => m[1]!);
    const playerCode = Buffer.concat([index, ...await Promise.all(chunks.map(chunk => readFile(`packages/player/dist/${chunk}`)))]);
    const sizes = {
      player: { bytes: playerCode.byteLength, gzip: gzipSync(playerCode).byteLength, files: ['index.js', ...chunks] },
      armAsset: size(armJson), crowdAsset: size(crowdJson), armSvg30: size(svg30), armSvgAdaptive: size(svgAdaptive), armPoster: size(poster),
    };
    assert.ok(sizes.player.gzip <= BUDGET.playerGzip, `player gzip ${sizes.player.gzip}`);
    assert.ok(sizes.armAsset.gzip <= BUDGET.armAssetGzip, `asset gzip ${sizes.armAsset.gzip}`);
    assert.ok(sizes.armSvg30.gzip <= BUDGET.armSvgGzip, `svg gzip ${sizes.armSvg30.gzip}`);

    const runs: Record<string, unknown> = {};
    const profiles: [string, BrowserType, Parameters<Browser['newContext']>[0], number][] = [
      ['chromium desktop', chromium, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }, 1],
      ['chromium desktop 2×', chromium, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }, 1],
      ['chromium Pixel 7 emulation, CPU 4× throttled', chromium, devices['Pixel 7'], 4],
      ['firefox desktop', firefox, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }, 1],
      ['webkit desktop', webkit, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }, 1],
      ['webkit iPhone 14 emulation', webkit, devices['iPhone 14'], 1],
    ];
    for (const [label, type, options, throttle] of profiles) {
      const browser = await type.launch();
      try {
        const context = await browser.newContext(options), page = await context.newPage();
        await page.goto(`${origin}/examples/svg/`);
        if (throttle > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
        const arm = await measure(page, origin, armJson), crowd = await measure(page, origin, crowdJson);
        runs[label] = { browser: `${type.name()} ${browser.version()}`, arm, crowd };
        if (throttle > 1) assert.ok(arm.frameMeanMs <= BUDGET.throttledArmFrameMs, `${label}: ${arm.frameMeanMs} ms`);
        else {
          assert.ok(arm.loadMs <= BUDGET.loadMs, `${label} load ${arm.loadMs} ms`);
          assert.ok(arm.frameMeanMs <= BUDGET.armFrameMs, `${label} arm frame ${arm.frameMeanMs} ms`);
          assert.ok(crowd.frameMeanMs <= BUDGET.crowdFrameMs, `${label} crowd frame ${crowd.frameMeanMs} ms`);
        }
      } finally { await browser.close(); }
    }
    const machine = { cpu: cpus()[0]?.model.trim(), threads: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), os: `${process.platform} ${release()}`, node: process.version };
    await mkdir('.proof', { recursive: true });
    await writeFile('.proof/performance.json', JSON.stringify({ machine, budget: BUDGET, sizes, runs }, null, 2) + '\n');
  } finally { await server.close(); }
});
