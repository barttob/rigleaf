import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { evaluateRig, setRigLocal } from '../src/rig/authoring.ts';
import { evaluateRigid } from '../src/rig/binding.ts';
import { inverse, multiply, transform, transformPoint } from '../src/math/affine.ts';
import { decodeProject } from '../src/project/codec.ts';
import type { ProjectFile } from '../src/project/types.ts';
import type { SceneNode } from '../src/scene/types.ts';

interface AssetGuide {
  character: string;
  notes: string;
  bones: { name: string; parent: string | null; start: [number, number]; end: [number, number]; target: string | null }[];
}
const assets = fileURLToPath(new URL('../test_assets/', import.meta.url));
function near(actual: readonly number[], expected: readonly number[]): void {
  // SVG screen matrices can round to float32 before conversion back to artboard space.
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-4, `${actual} != ${expected}`));
}
async function save(page: Page, path: string): Promise<ProjectFile> {
  const pending = page.waitForEvent('download'); await page.locator('#save-project').click();
  await (await pending).saveAs(path);
  return decodeProject(await readFile(path, 'utf8'));
}
async function joints(page: Page) {
  return page.evaluate(() => {
    const camera = document.getElementById('stage-camera') as unknown as SVGGraphicsElement;
    const inverse = camera.getScreenCTM()!.inverse();
    return [...document.querySelectorAll<HTMLElement>('#skeleton-tree [role="treeitem"]')].map(row => {
      const id = row.dataset.boneId!;
      const point = (part: string) => {
        const circle = document.querySelector<SVGGraphicsElement>(`#skeleton-overlay circle[data-bone-id="${id}"][data-bone-part="${part}"]`)!;
        const box = circle.getBBox();
        const p = new DOMPoint(box.x + box.width / 2, box.y + box.height / 2).matrixTransform(circle.getScreenCTM()!).matrixTransform(inverse);
        return [p.x, p.y];
      };
      return { id, name: row.getAttribute('aria-label')!, start: point('joint'), end: point('tip') };
    });
  });
}
function sameJoints(actual: Awaited<ReturnType<typeof joints>>, expected: Awaited<ReturnType<typeof joints>>): void {
  assert.deepEqual(actual.map(({id,name}) => ({id,name})), expected.map(({id,name}) => ({id,name})));
  actual.forEach((bone,index) => near([...bone.start,...bone.end], [...expected[index]!.start,...expected[index]!.end]));
}
async function artwork(page: Page) {
  return page.locator('#stage [data-node-id]').evaluateAll(elements => elements.map(element => ({
    id: element.getAttribute('data-node-id'),
    transform: element.getAttribute('transform')?.slice(7,-1).trim().split(/[ ,]+/).map(value => Math.round(Number(value)*1e9)/1e9 || 0) ?? null,
    paths: [...element.querySelectorAll('path')].map(path => path.getAttribute('d')),
  })));
}
function nodes(root: SceneNode): SceneNode[] {
  return root.kind === 'group' ? [root, ...root.children.flatMap(nodes)] : [root];
}

test('all twelve real SVG guides import through empty artboards, preserve absolute joints, rigidly pose, undo/redo and reopen', { timeout: 90000 }, async () => {
  const server = await startEditorServer();
  let browser: Browser | undefined;
  const directory = await mkdtemp(join(tmpdir(), 'rigleaf-guides-'));
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } }); page.setDefaultTimeout(5000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    const files = (await readdir(join(assets, 'rig-guides'))).filter(file => file.endsWith('.json')).sort();
    assert.equal(files.length, 12);
    const guides: AssetGuide[] = [];
    for (const file of files) {
      const guide = JSON.parse(await readFile(join(assets, 'rig-guides', file), 'utf8')) as AssetGuide;
      guides.push(guide);
      await page.locator('#add-artboard').click();
      await page.locator('#svg-file').setInputFiles(join(assets, 'characters', guide.character + '.svg'));
      await page.locator('#status').filter({ hasText: 'Placed ' + guide.character }).waitFor();
      assert.equal(await page.locator('#import-rig-guide').isEnabled(), true);
      const chooser = page.waitForEvent('filechooser'); await page.locator('#import-rig-guide').click();
      await (await chooser).setFiles(join(assets, 'rig-guides', file));
      await page.locator('#status').filter({ hasText: 'Imported rig guide' }).waitFor();
      assert.match(await page.locator('#status').innerText(), new RegExp(`${guide.bones.length} bones`));
      const rigid = guide.bones.filter(bone => bone.target !== null).length;
      assert.match(await page.locator('#status').innerText(), new RegExp(`${rigid} rigid targets`));
      assert.match(await page.locator('#status').innerText(), /skeleton-only \(unbound\).*No weights generated/);
      assert.equal(await page.locator('#rig-guide-notes').textContent(), guide.notes);
      const actual = await joints(page);
      for (const input of guide.bones) {
        const bone = actual.find(bone => bone.name === input.name)!;
        const offset = guide.character.startsWith('11-') ? 240 : 0;
        near(bone.start, input.start.map(value => value + offset));
        near(bone.end, input.end.map(value => value + offset));
      }
      const restArt = await artwork(page);
      await page.locator('#undo').click();
      assert.equal(await page.locator('#skeleton-count').innerText(), '0');
      assert.deepEqual(await artwork(page), restArt);
      await page.locator('#redo').click(); sameJoints(await joints(page), actual);
      const driver = actual.find(bone => bone.name === (guide.bones.find(bone => bone.target !== null)?.name ?? guide.bones[0]!.name))!;
      await page.locator(`#skeleton-tree [data-bone-id="${driver.id}"] > .tree-row`).click();
      await page.locator('#mode-pose').click();
      assert.equal(await page.locator('#import-rig-guide').isDisabled(), true);
      const angle = Number(await page.locator('#bone-rotation').inputValue());
      await page.locator('#bone-rotation').fill(String(angle + 25)); await page.locator('#bone-rotation').press('Enter');
      const posedArt = await artwork(page);
      assert.deepEqual(posedArt.map(node => node.paths), restArt.map(node => node.paths), 'posing never rewrites SVG geometry');
      if (rigid) assert.notDeepEqual(posedArt, restArt, guide.character + ' rigid target must move');
      else assert.deepEqual(posedArt, restArt, 'skeleton-only guide must not deform artwork');
      await page.locator('#undo').click(); await page.locator('#mode-setup').click();
    }
    const path = join(directory, 'all-guides.rigleaf.json'), saved = await save(page, path);
    assert.equal(saved.artboards.length, 12);
    for (let index = 0; index < guides.length; index++) {
      const guide = guides[index]!, board = saved.artboards[index]!, state = board.document;
      assert.equal(state.rig.bones.length, guide.bones.length);
      assert.equal(state.bindings.length, guide.bones.filter(bone => bone.target !== null).length);
      assert.equal(state.weightedBindings.length, 0);
      const setup = evaluateRig(state.rig, 'setup'), evaluation = evaluateRigid(state.scene, state.rig,
        new Map(state.bindings.map(binding => [binding.nodeId, binding])), 'setup');
      const sceneNodes = nodes(state.scene.root);
      for (const input of guide.bones) {
        const bone = setup.find(bone => bone.name === input.name)!;
        const start = transformPoint(state.scene.root.transform, { x: input.start[0], y: input.start[1] });
        const end = transformPoint(state.scene.root.transform, { x: input.end[0], y: input.end[1] });
        near([bone.start.x, bone.start.y, bone.end.x, bone.end.y], [start.x, start.y, end.x, end.y]);
        if (input.target !== null) {
          const node = sceneNodes.find(node => node.sourceId === input.target)!;
          const binding = state.bindings.find(binding => binding.nodeId === node.id)!;
          assert.equal(binding.boneId, bone.id);
          near(evaluation.world(node.id), multiply(multiply(bone.world, binding.inverseBind), binding.bindWorld));
        }
      }
      if (guide.character.startsWith('03-') || guide.character.startsWith('12-')) {
        const drivers = guide.character.startsWith('03-')
          ? [{ bone: 'left-upper', decorations: ['left-elbow'], independent: ['left-lower', 'left-claw'] },
            { bone: 'right-upper', decorations: ['right-elbow'], independent: ['right-lower', 'right-claw'] },
            { bone: 'left-thigh', decorations: ['left-knee'], independent: ['left-shin', 'left-foot'] },
            { bone: 'right-thigh', decorations: ['right-knee'], independent: ['right-shin', 'right-foot'] }]
          : [{ bone: 'root', decorations: ['face', 'mantle-spot-1', 'tentacle-1'], independent: [] }];
        const bindings = new Map(state.bindings.map(binding => [binding.nodeId, binding]));
        for (const driver of drivers) {
          const restBone = state.rig.bones.find(bone => bone.name === driver.bone)!;
          const posedRig = setRigLocal(state.rig, restBone.id, multiply(restBone.restLocal, transform(0, 0, 0.4)), 'pose');
          const posedBones = evaluateRig(posedRig, 'pose'), posedBone = posedBones.find(bone => bone.id === restBone.id)!;
          const delta = multiply(posedBone.world, inverse(setup.find(bone => bone.id === restBone.id)!.world));
          const posed = evaluateRigid(state.scene, posedRig, bindings, 'pose');
          for (const sourceId of driver.decorations) {
            const node = sceneNodes.find(node => node.sourceId === sourceId)!;
            assert.ok(node, sourceId);
            near(posed.world(node.id), multiply(delta, evaluation.world(node.id)));
            assert.notDeepEqual(posed.world(node.id), evaluation.world(node.id), sourceId + ' must follow its rigid group');
          }
          for (const sourceId of driver.independent) {
            const node = sceneNodes.find(node => node.sourceId === sourceId)!;
            const binding = bindings.get(node.id)!, bone = posedBones.find(bone => bone.id === binding.boneId)!;
            near(posed.world(node.id), multiply(multiply(bone.world, binding.inverseBind), binding.bindWorld));
          }
        }
      }
    }
    await page.locator('#project-file').setInputFiles(path);
    await page.locator('#status').filter({ hasText: 'Opened ' }).waitFor();
    const reopened = await save(page, join(directory, 'reopened.rigleaf.json'));
    assert.deepEqual(reopened.artboards.map(board => board.document), saved.artboards.map(board => board.document));
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('guide import failures are visible and non-destructive; raw notes remain text and completed import autosaves', { timeout: 30000 }, async () => {
  const server = await startEditorServer(); let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1600, height: 1040 } }); page.setDefaultTimeout(5000);
    await page.goto(server.url);
    const filename = '01-milo-paper-puppet.rig-guide.json';
    const guide = JSON.parse(await readFile(join(assets, 'rig-guides', filename), 'utf8')) as AssetGuide;
    await page.locator('#svg-file').setInputFiles(join(assets, 'characters', guide.character + '.svg'));
    await page.locator('#status').filter({ hasText: 'Imported ' }).waitFor();
    const before = await artwork(page);
    const upload = (value: unknown) => page.locator('#rig-guide-file').setInputFiles({ name: 'guide.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
    await upload({ ...guide, character: 'other' });
    await page.locator('#status').filter({ hasText: 'Rig guide import failed' }).waitFor();
    assert.equal(await page.locator('#skeleton-count').innerText(), '0'); assert.deepEqual(await artwork(page), before);
    const notes = '<img src=x onerror="window.__guideExecuted=true"> & __proto__';
    await upload({ ...guide, notes });
    await page.locator('#status').filter({ hasText: 'Imported rig guide' }).waitFor();
    assert.equal(await page.locator('#rig-guide-notes').textContent(), notes);
    assert.equal(await page.locator('#rig-guide-notes img').count(), 0);
    assert.equal(await page.evaluate(() => Object.hasOwn(window, '__guideExecuted')), false);
    const imported = await joints(page);
    await upload(guide);
    await page.locator('#status').filter({ hasText: 'already has a binding' }).waitFor();
    sameJoints(await joints(page), imported); assert.deepEqual(await artwork(page), before);
    await page.waitForFunction(() => document.getElementById('autosave-status')?.dataset.state === 'saved');
    await page.reload();
    await page.locator('#status').filter({ hasText: 'Recovered local autosave' }).waitFor();
    sameJoints(await joints(page), imported);
  } finally { await browser?.close(); await server.close(); }
});
