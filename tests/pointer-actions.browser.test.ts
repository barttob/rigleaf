import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import type { PointerAction, StateMachine } from '../src/animation/state-machine.ts';
import { IDENTITY, transform } from '../src/math/affine.ts';
import type * as PlayerModule from '../src/player/index.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { GroupNode, SceneNode } from '../src/scene/types.ts';
import { placed, shape, wheel } from './component-fixture.ts';

/** Every layer reports each pointer event by firing a trigger with that name. Beside the arm and its marker: a ring in
 * a group, a line, a cover over half the marker, a fully faded layer on the arm, and a placed artboard. */
function interactive(): ProjectFile {
  const file = armProject(), arm = file.artboards[0]!, { scene } = arm.document;
  const line = shape('line', 'M20 200 L80 200'), group: GroupNode = { ...placed('group', IDENTITY, { artboardId: 'x' }), children: [shape('ring', 'M100 20 H140 V60 H100 Z M110 30 H130 V50 H110 Z')] };
  const { component: _, ...ringGroup } = { ...group, children: group.children.map(node => ({ ...node, paint: { ...node.paint, fillRule: 'evenodd' as const } })) };
  const children: SceneNode[] = [...scene.root.children, { ...line, paint: { ...line.paint, fill: null, stroke: '#000', strokeWidth: 10 } }, ringGroup,
    shape('cover', 'M30 10 H50 V50 H30 Z'), { ...shape('faded', 'M60 90 H220 V130 H60 Z'), opacity: 0 }, placed('wheel', transform(200, 140), { artboardId: 'artboard-9' })];
  const watched: readonly (readonly [string, string | null])[] = [['marker', 'node-3'], ['arm', 'node-1'], ['group', 'group'], ['line', 'line'], ['wheel', 'wheel'], ['board', null]];
  const pointers = watched.flatMap(([name, node]) => (['enter', 'leave', 'press', 'release', 'click'] as const).map((on): PointerAction => ({ node, on, send: { kind: 'trigger', input: `${name} ${on}` } })));
  const stateMachine: StateMachine = { initial: 'Off', states: [{ name: 'Off', clip: null, loop: true }, { name: 'On', clip: null, loop: true }],
    inputs: [...pointers.map(({ send }) => ({ name: send.input, kind: 'trigger' as const })), { name: 'lit', kind: 'toggle', value: false }],
    transitions: [{ from: 'Off', to: 'On', when: { kind: 'toggle', input: 'lit', value: true }, duration: 0 }, { from: 'On', to: 'Off', when: { kind: 'toggle', input: 'lit', value: false }, duration: 0 }],
    pointers: [...pointers, { node: 'node-1', on: 'click', send: { kind: 'toggle', input: 'lit', value: 'flip' } }] };
  return { ...file, nextArtboard: 20, artboards: [{ ...arm, document: { ...arm.document, stateMachine, scene: { ...scene, root: { ...scene.root, children } },
    ids: { ...arm.document.ids, usedNodeIds: [...arm.document.ids.usedNodeIds, 'line', 'group', 'ring', 'cover', 'faded', 'wheel'] } } }, { ...wheel(), id: 'artboard-9' }] };
}
interface Shared { player: PlayerModule.AnimationPlayer; log: string[] }
/** The canvas is wider than the artboard, which leaves 40 empty pixels on either side. */
async function load(page: Page, source: string): Promise<void> {
  await page.evaluate(async source => {
    const path = '/packages/player/dist/index.js';
    // The served bundle only exists in the browser, so it cannot be a static import here.
    const { AnimationPlayer } = await import(path) as typeof PlayerModule;
    const canvas = document.createElement('canvas'); canvas.id = 'pointer'; canvas.style.cssText = 'position:fixed;left:30px;top:20px;width:400px;height:240px;cursor:help'; document.body.append(canvas);
    const player = await AnimationPlayer.load({ canvas, source, artboard: 'artboard-1', pixelRatio: 2, reducedMotion: 'ignore' }), log: string[] = [];
    player.on('input', event => log.push(event.value === null ? event.input : `${event.input}=${event.value}`));
    player.on('stateChange', event => log.push(`>${event.state}`));
    Object.assign(window, { player, log });
  }, source);
}
const log = (page: Page) => page.evaluate(() => (window as unknown as Shared).log.splice(0));
const cursor = (page: Page) => page.evaluate(() => document.getElementById('pointer')!.style.cursor);
const at = (x: number, y: number): [number, number] => [70 + x, 20 + y];

test('layers react to the mouse in every engine', { timeout: 90000 }, async () => {
  const server = await startPlayerServer(), source = encodeRuntimeAsset(compileRuntimeAsset(interactive()));
  try {
    for (const engine of [chromium, firefox, webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 700, height: 600 } }), { mouse } = page, name = engine.name();
        await page.goto(server.url);
        await load(page, source);
        await mouse.move(...at(-20, 30));
        assert.deepEqual([await log(page), await cursor(page)], [[], 'help'], `${name}: beside the artboard`);
        await mouse.move(...at(25, 30));
        assert.deepEqual([await log(page), await cursor(page)], [['marker enter', 'board enter'], 'pointer'], name);
        await mouse.move(...at(35, 30));
        assert.deepEqual(await log(page), ['marker leave'], `${name}: the covered half`);
        await mouse.move(...at(105, 40));
        assert.deepEqual(await log(page), ['group enter'], name);
        await mouse.move(...at(120, 40));
        assert.deepEqual(await log(page), ['group leave'], `${name}: the ring's hole`);
        await mouse.move(...at(50, 204));
        assert.deepEqual(await log(page), ['line enter'], `${name}: a stroke`);
        await mouse.move(...at(50, 208));
        await mouse.move(...at(210, 150));
        assert.deepEqual(await log(page), ['line leave', 'wheel enter'], `${name}: inside a placed artboard`);
        await mouse.move(...at(270, 160));
        assert.deepEqual(await log(page), ['wheel leave'], `${name}: its empty part`);

        // Bent artwork, under a layer that has faded out completely.
        await mouse.move(...at(100, 110)); await mouse.down(); await mouse.up();
        assert.deepEqual(await log(page), ['arm enter', 'arm press', 'board press', 'arm release', 'board release', 'arm click', 'board click', 'lit=true', '>On'], name);
        await mouse.down(); await mouse.up();
        assert.deepEqual((await log(page)).slice(-2), ['lit=false', '>Off'], name);
        // Letting go elsewhere releases without a click, even outside the canvas.
        await mouse.down(); await mouse.move(500, 400); await mouse.up();
        assert.deepEqual(await log(page), ['arm press', 'board press', 'arm leave', 'board leave', 'arm release', 'board release'], name);
        await mouse.move(...at(100, 110)); await log(page);
        await mouse.down({ button: 'right' }); await mouse.up({ button: 'right' });
        assert.deepEqual(await log(page), [], `${name}: other buttons`);

        // A page that takes over is left alone until the state machine starts again.
        await page.evaluate(() => (window as unknown as Shared).player.play('Bend'));
        await mouse.move(...at(105, 111)); await mouse.down(); await mouse.up();
        assert.deepEqual([await log(page), await cursor(page)], [[], 'help'], name);
        await page.evaluate(() => { const { player } = window as unknown as Shared; player.pause(); player.resetStateMachine(); });
        await mouse.move(...at(100, 110));
        assert.deepEqual(await log(page), ['arm enter', 'board enter'], name);
        await mouse.down(); await mouse.up();
        assert.deepEqual((await log(page)).slice(-2), ['lit=true', '>On'], `${name}: while paused`);
        await page.evaluate(() => (window as unknown as Shared).player.destroy());
        await mouse.move(...at(25, 30)); await mouse.down(); await mouse.up();
        assert.deepEqual([await log(page), await cursor(page)], [[], 'help'], `${name}: destroyed`);
      } finally { await browser.close(); }
    }
    // A finger only points while it touches.
    const browser = await chromium.launch();
    try {
      const page = await (await browser.newContext({ viewport: { width: 700, height: 600 }, hasTouch: true })).newPage();
      await page.goto(server.url);
      await load(page, source);
      await page.touchscreen.tap(...at(25, 30));
      assert.deepEqual(await log(page), ['marker enter', 'board enter', 'marker press', 'board press', 'marker release', 'board release', 'marker click', 'board click', 'marker leave', 'board leave']);
    } finally { await browser.close(); }
  } finally { await server.close(); }
});

test('pointer actions are added, tried and saved in the state machine window', { timeout: 60000 }, async () => {
  const server = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await page.locator('#project-file').setInputFiles({ name: 'arm.rigleaf.json', mimeType: 'application/json', buffer: Buffer.from(encodeProject(armProject())) });
    await page.waitForFunction(() => document.querySelector('#stage [data-node-id="node-3"]'));
    const field = (name: string) => page.locator(`#states-editor [data-field="${name}"]`);
    const current = (text: string) => page.waitForFunction(text => (document.getElementById('states-current') as HTMLOutputElement).value === text, text);
    const shown = (name: string) => field(name).evaluate((item: HTMLSelectElement) => item.selectedOptions[0]!.text.trim());
    const clickPreview = async (x: number, y: number) => {
      const box = (await page.locator('#states-canvas').boundingBox())!;
      await page.mouse.click(box.x + x / 320 * box.width, box.y + y / 240 * box.height);
    };
    await page.locator('#hierarchy [role="treeitem"][aria-label="Marker"] > .tree-row').click();
    await page.locator('#timeline-states').click();
    await field('create').click();
    await current('Bend');
    // The first action uses the selected layer and brings its own trigger.
    await field('add-pointer').click();
    assert.deepEqual([await shown('pointer-0-on'), await shown('pointer-0-node'), await shown('pointer-0-send')], ['clicks', 'Marker', 'fire click']);
    await field('add-transition').click();
    await current('Bend');
    await page.waitForFunction(() => document.querySelector('#states-inputs [data-input="click"]'));
    await clickPreview(30, 200);
    await clickPreview(30, 30);
    await current('Raise');

    await field('add-toggle').click();
    await field('input-1-name').fill('lit'); await field('input-1-name').press('Tab');
    await field('pointer-0-send').selectOption({ label: 'switch lit' });
    await field('pointer-0-node').selectOption({ label: 'the artboard' });
    await field('input-1-name').fill('glow'); await field('input-1-name').press('Tab');
    assert.equal(await shown('pointer-0-send'), 'switch glow', 'renaming an input keeps the action');
    await page.waitForFunction(() => document.querySelector('#states-inputs [data-input="glow"]'));
    await clickPreview(30, 200);
    await page.waitForFunction(() => document.querySelector('#states-inputs [data-input="glow"]')!.getAttribute('aria-pressed') === 'true');
    await page.screenshot({ path: fileURLToPath(new URL('../.proof/editor-pointer-actions.png', import.meta.url)) });
    await field('add-pointer').click();
    await field('input-0-delete').click();
    assert.equal(await field('pointer-1-on').count(), 0, 'deleting an input deletes its actions');
    await page.locator('#states-close').click();

    const download = page.waitForEvent('download');
    await page.locator('#save-project').click();
    const chunks: Buffer[] = []; for await (const chunk of await (await download).createReadStream()) chunks.push(chunk as Buffer);
    assert.deepEqual(decodeProject(Buffer.concat(chunks).toString()).artboards[0]!.document.stateMachine!.pointers, [{ node: null, on: 'click', send: { kind: 'toggle', input: 'glow', value: 'flip' } }]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); }
});
