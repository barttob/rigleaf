import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import { decodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';

// docs.md §16 release acceptance: a fresh user drives the whole workflow through real file inputs, mouse and keyboard.
const FIXTURE = 'fixtures/weighted-arm.svg';
const PROOF = '.proof/release';
const ELBOW = { x: 140, y: 110 }, WRIST = { x: 220, y: 110 };
const BEND = Math.PI / 3;

type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };
const results: Record<string, unknown> = { generated: new Date().toISOString(), fixture: FIXTURE };
async function writeResults(): Promise<void> {
  await mkdir('.proof', { recursive: true });
  await writeFile('.proof/release-results.json', JSON.stringify(results, null, 2) + '\n');
}

async function field(page: Page, id: string, value: string): Promise<void> {
  await page.locator('#' + id).fill(value); await page.locator('#' + id).press('Tab');
}
async function screen(page: Page, x: number, y: number): Promise<Point> {
  return page.locator('#stage-camera').evaluate((element, p) => {
    const v = new DOMPoint(p.x, p.y).matrixTransform((element as SVGGraphicsElement).getScreenCTM()!); return { x: v.x, y: v.y };
  }, { x, y });
}
async function drag(page: Page, from: Point, to: Point, steps = 6): Promise<void> {
  await page.mouse.move(from.x, from.y); await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps }); await page.mouse.up();
}
async function chooseFile(page: Page, trigger: string, file: string | { name: string; mimeType: string; buffer: Buffer }): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.locator(trigger).click();
  await (await chooser).setFiles(file);
}
async function download(page: Page, selector: string, path: string, name: RegExp): Promise<string> {
  const pending = page.waitForEvent('download');
  await page.locator(selector).click();
  const result = await pending;
  assert.match(result.suggestedFilename(), name);
  await result.saveAs(path);
  return readFile(path, 'utf8');
}
async function geometry(page: Page): Promise<string[]> {
  return page.locator('#stage [data-weighted] path').evaluateAll(elements => elements.map(e => e.getAttribute('d')!));
}
async function artwork(page: Page) {
  return page.locator('#stage [data-node-id]').evaluateAll(elements => elements.map(element => ({
    id: element.getAttribute('data-node-id'), transform: element.getAttribute('transform'), d: element.getAttribute('d'),
    parts: Array.from(element.querySelectorAll(':scope > path')).map(path => path.getAttribute('d')),
  })));
}
async function tip(page: Page, id: string): Promise<Point> {
  return page.locator(`#skeleton-overlay [data-bone-id="${id}"][data-bone-part="tip"]`).evaluate(element => ({
    x: Number(element.getAttribute('cx')), y: Number(element.getAttribute('cy')),
  }));
}
/** Artboard-space bounding box of a rendered artwork node. */
async function artBox(page: Page, nodeId: string): Promise<Box> {
  return page.locator(`#stage [data-node-id="${nodeId}"]`).evaluate(element => {
    const inverse = (document.getElementById('stage-camera') as unknown as SVGGraphicsElement).getScreenCTM()!.inverse();
    const r = element.getBoundingClientRect();
    const a = new DOMPoint(r.left, r.top).matrixTransform(inverse), b = new DOMPoint(r.right, r.bottom).matrixTransform(inverse);
    return { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y };
  });
}
function near(a: Point, b: Point, tolerance = 0.05): void {
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < tolerance, JSON.stringify({ a, b, tolerance }));
}
const center = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
/** Rotates an artboard point about the elbow by the bend angle (y-down, positive = clockwise on screen). */
function bent(point: Point, angle = BEND): Point {
  const dx = point.x - ELBOW.x, dy = point.y - ELBOW.y;
  return { x: ELBOW.x + dx * Math.cos(angle) - dy * Math.sin(angle), y: ELBOW.y + dx * Math.sin(angle) + dy * Math.cos(angle) };
}
function numbers(paths: readonly string[]): number[] {
  return paths.flatMap(d => (d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? []).map(Number));
}
function sameGeometry(a: readonly string[], b: readonly string[], tolerance = 1e-3): void {
  assert.equal(a.length, b.length);
  assert.deepEqual(a.map(d => d.replace(/[^A-Za-z]/g, '')), b.map(d => d.replace(/[^A-Za-z]/g, '')), 'same path topology');
  const x = numbers(a), y = numbers(b);
  assert.equal(x.length, y.length);
  const worst = x.reduce((max, value, index) => Math.max(max, Math.abs(value - y[index]!)), 0);
  assert.ok(worst <= tolerance, `geometry differs by ${worst}`);
}
interface VertexWeight { readonly key: string; readonly weight: number }
async function weights(page: Page): Promise<VertexWeight[]> {
  return page.locator('#mesh-overlay circle[data-weight-node]').evaluateAll(elements => elements.map(element => ({
    key: `${element.getAttribute('data-weight-part')}/${element.getAttribute('data-weight-contour')}/${element.getAttribute('data-weight-vertex')}`,
    weight: Number(element.getAttribute('data-weight')),
  })));
}
/** Every sampled vertex sums to one over both bones with at most four influences, read through the real bone selector. */
async function normalized(page: Page, bones: readonly string[]): Promise<number> {
  const sums = new Map<string, { sum: number; count: number }>();
  for (const id of bones) {
    await page.locator('#weight-bone').selectOption(id);
    for (const value of await weights(page)) {
      assert.ok(Number.isFinite(value.weight) && value.weight >= 0 && value.weight <= 1);
      const current = sums.get(value.key) ?? { sum: 0, count: 0 };
      current.sum += value.weight; if (value.weight > 0) current.count++;
      sums.set(value.key, current);
    }
  }
  assert.ok(sums.size > 30);
  for (const value of sums.values()) { assert.ok(Math.abs(value.sum - 1) < 1e-9); assert.ok(value.count <= 4); }
  return sums.size;
}
function active(project: ProjectFile): ProjectArtboard {
  const board = project.artboards.find(candidate => candidate.id === project.activeArtboardId);
  assert.ok(board); return board;
}
/** Editor flow shared by both tests after import: draw the two documented bones, bind the arm weighted and the hand rigidly. */
async function rigArm(page: Page): Promise<{ root: string; child: string; arm: string; hand: string }> {
  await page.locator('#new-root-bone').click();
  await drag(page, await screen(page, 60, 110), await screen(page, ELBOW.x, ELBOW.y), 4);
  await drag(page, await screen(page, ELBOW.x, ELBOW.y), await screen(page, WRIST.x, WRIST.y), 4);
  const bones = await page.locator('#skeleton-tree [data-bone-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-bone-id')!));
  assert.equal(bones.length, 2, 'two bones drawn');
  const root = bones[0]!, child = bones[1]!;
  near(await tip(page, root), ELBOW, 1); near(await tip(page, child), WRIST, 1);
  await page.locator('#tool-select').click();
  const armItem = page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true });
  const handItem = page.locator('#hierarchy').getByRole('treeitem', { name: 'Hand', exact: true });
  const arm = (await armItem.getAttribute('data-node-id'))!, hand = (await handItem.getAttribute('data-node-id'))!;
  await armItem.locator(':scope > .tree-row').click(); await page.locator('#bind-weighted').click();
  assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Bind with automatic weights');
  await handItem.locator(':scope > .tree-row').click();
  await page.locator('#binding-bone').selectOption(child); await page.locator('#bind-rigid').click();
  assert.equal(await page.locator('#binding-bone').inputValue(), child);
  return { root, child, arm, hand };
}
interface ControlName { readonly control: string; readonly role: string; readonly name: string }
/** Chromium's computed accessible name for every rendered, exposed control inside `scope` (hidden, collapsed and closed content is skipped). */
async function controlNames(page: Page, scope: string): Promise<ControlName[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Accessibility.enable');
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const selector = `${scope} :is(button,input,select,textarea,[role="button"],[role="slider"],[role="checkbox"],[role="switch"],[role="tab"])`;
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
    const names: ControlName[] = [];
    for (const nodeId of nodeIds) {
      try { await cdp.send('DOM.getBoxModel', { nodeId }); } catch { continue; }
      const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
      const node = nodes[0];
      if (!node || node.ignored) continue;
      const { node: described } = await cdp.send('DOM.describeNode', { nodeId });
      const list = described.attributes ?? [], attributes = new Map<string, string>();
      for (let index = 0; index + 1 < list.length; index += 2) attributes.set(list[index]!, list[index + 1]!);
      const control = described.localName + (attributes.has('id') ? '#' + attributes.get('id') : '')
        + ['type', 'name', 'value', 'class'].filter(key => attributes.has(key)).map(key => `[${key}="${attributes.get(key)}"]`).join('');
      names.push({ control, role: String(node.role?.value ?? ''), name: String(node.name?.value ?? '').trim() });
    }
    return names;
  } finally { await cdp.detach(); }
}
/** Presses `key` until the focused element has `id`; returns the visited focus path. */
async function tabTo(page: Page, id: string, key: 'Tab' | 'Shift+Tab', limit = 120): Promise<string[]> {
  const visited: string[] = [];
  for (let index = 0; index < limit; index++) {
    await page.keyboard.press(key);
    const current = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName.toLowerCase() || '');
    visited.push(current);
    if (current === id) return visited;
  }
  assert.fail(`${key} never reached #${id}: ${visited.join(' → ')}`);
}
async function focusedId(page: Page): Promise<string> {
  return page.evaluate(() => document.activeElement?.id ?? '');
}
async function blankCanvas(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const canvas = document.getElementById('canvas') as HTMLCanvasElement;
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 3; index < data.length; index += 4) if (data[index] !== 0) return false;
    return true;
  });
}

test('release workflow: fresh user imports, rigs, corrects, animates, saves, reopens, exports, and both exports play outside the editor', { timeout: 180000 }, async () => {
  const editor = await startEditorServer();
  const temp = await mkdtemp(join(tmpdir(), 'rigleaf-release-'));
  let browser: Browser | undefined;
  const observed: Record<string, unknown> = {};
  results.workflow = observed;
  try {
    await mkdir(PROOF, { recursive: true });
    browser = await chromium.launch();
    observed.browser = `chromium ${browser.version()}`;
    // A brand-new context has an empty IndexedDB: nothing to recover.
    const authoring = await browser.newContext({ viewport: { width: 1680, height: 1100 } });
    const page = await authoring.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(editor.url);
    await page.locator('#autosave-status').filter({ hasText: 'No local autosave yet' }).waitFor();
    assert.equal(await page.locator('#status').textContent(), 'No SVG imported.');
    assert.equal(await page.locator('#save-project').isDisabled(), true);
    assert.equal(await page.locator('#export-open').isDisabled(), true);
    observed.freshProfile = { autosave: 'No local autosave yet', status: 'No SVG imported.', saveDisabled: true, exportDisabled: true };

    // 1–3. Import through the toolbar, draw bones, bind.
    await chooseFile(page, '#import-svg', FIXTURE);
    await page.locator('#status').filter({ hasText: 'Imported weighted-arm.svg' }).waitFor();
    const { root, child, arm, hand } = await rigArm(page);
    const restGeometry = await geometry(page), restHand = await artBox(page, hand), restArm = await artBox(page, arm);
    assert.equal(restGeometry.length, 1);
    assert.ok(restArm.height < 30, `straight arm is one stroke thick (${restArm.height})`);
    observed.rig = { bones: [root, child], rootTip: await tip(page, root), childTip: await tip(page, child), weightedArm: arm, rigidHand: hand };

    // 4. Pose the elbow with automatic weights.
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-pose').click();
    await page.locator('#bone-rotation').fill('60'); await page.locator('#bone-rotation').press('Enter');
    const posedTip = bent(WRIST);
    near(await tip(page, child), posedTip);
    const automatic = await geometry(page), automaticArm = await artBox(page, arm);
    assert.notDeepEqual(automatic, restGeometry);
    assert.ok(automaticArm.height > 60, `automatic weights bend the arm (${automaticArm.height})`);

    // Correct weights in Setup with a real brush stroke toward the forearm bone around the elbow.
    await page.locator('#mode-setup').click();
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true }).locator(':scope > .tree-row').click();
    await page.locator('#tool-weights').click();
    await page.locator('#weight-bone').selectOption(child);
    const before = await weights(page);
    await page.locator('#weight-operation').selectOption('add');
    await field(page, 'weight-radius', '18'); await field(page, 'weight-strength', '40');
    await drag(page, await screen(page, 138, 110), await screen(page, 152, 110), 8);
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Paint weights');
    const after = await weights(page);
    assert.deepEqual(after.map(value => value.key), before.map(value => value.key), 'painting keeps the sampled topology');
    const raised = after.filter((value, index) => value.weight > before[index]!.weight + 1e-9).length;
    const total = (list: readonly VertexWeight[]) => list.reduce((sum, value) => sum + value.weight, 0);
    const elbowWeight = (list: readonly VertexWeight[]) => list.find(value => value.key === '0/0/20')!.weight;
    assert.ok(raised > 0 && total(after) > total(before), 'the stroke raised forearm influence around the elbow');
    assert.ok(elbowWeight(after) > elbowWeight(before), 'the elbow vertex under the brush moved toward the forearm bone');
    const vertices = await normalized(page, [root, child]);
    await page.locator('#mode-pose').click();
    const corrected = await geometry(page), correctedArm = await artBox(page, arm), posedHand = await artBox(page, hand);
    assert.notDeepEqual(corrected, automatic, 'the correction changes the posed deformation');
    assert.equal(await page.locator('#deformation-warning').isHidden(), true, 'the corrected pose stays valid');
    assert.ok(correctedArm.height > 60, `corrected arm bends (${correctedArm.height})`);
    near(center(posedHand), bent(center(restHand)), 8);
    assert.ok(Math.abs(posedHand.width - restHand.width) > 1, 'the rigid hand rotated with the forearm');
    await page.screenshot({ path: `${PROOF}/01-posed-corrected.png` });
    observed.pose = { rotationDegrees: 60, childTip: await tip(page, child), automaticArmHeight: automaticArm.height,
      correctedArmHeight: correctedArm.height, raisedVertices: raised, sampledVertices: vertices, handRest: center(restHand), handPosed: center(posedHand) };

    // 5. Animate straight-to-bent.
    await page.locator('#tool-select').click();
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await page.locator('#mode-animate').click();
    await field(page, 'timeline-clip-name', 'Bend'); await page.locator('#timeline-create').click();
    await page.locator('#timeline-settings summary').click();
    await field(page, 'timeline-fps', '30');
    await page.locator('#timeline-settings summary').click();
    await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-frame', '0'); await field(page, 'timeline-key-value', '0'); await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '60'); await field(page, 'timeline-key-value', '60'); await page.locator('#timeline-insert-key').click();
    assert.equal(await page.locator('#timeline-tracks button[data-key-time]').count(), 2);
    const animatedEnd = await geometry(page);
    near(await tip(page, child), posedTip);
    sameGeometry(animatedEnd, corrected);
    await field(page, 'timeline-frame', '30');
    near(await tip(page, child), bent(WRIST, BEND / 2));
    const animatedMiddle = await geometry(page);
    await field(page, 'timeline-frame', '0');
    near(await tip(page, child), WRIST);
    const animatedStart = await geometry(page);
    sameGeometry(animatedStart, restGeometry);
    await field(page, 'timeline-frame', '60');
    await page.screenshot({ path: `${PROOF}/02-animated-bent.png` });
    const savedView = await artwork(page);
    observed.clip = { name: 'Bend', fps: 30, keys: [{ frame: 0, degrees: 0 }, { frame: 60, degrees: 60 }],
      startMatchesRest: true, endMatchesPose: true, middleTip: bent(WRIST, BEND / 2) };

    // 6. Save, then reopen in a fresh context (empty storage) through Open project.
    const authoredText = await download(page, '#save-project', join(temp, 'authored.rigleaf.json'), /^weighted-arm\.rigleaf\.json$/);
    const authored = JSON.parse(authoredText) as ProjectFile;
    const authoredBoard = active(authored);
    assert.equal(authored.format, 'rigleaf-project');
    assert.equal(authoredBoard.document.rig.bones.length, 2);
    assert.equal(authoredBoard.document.weightedBindings.length, 1);
    assert.equal(authoredBoard.document.bindings.length, 1);
    assert.ok((authoredBoard.document.weightedBindings[0]!.manual ?? []).length > 0, 'hand corrections are saved as manual keys');
    assert.deepEqual(authoredBoard.document.clips.map(clip => clip.name), ['Bend']);
    assert.equal(errors.join('\n'), '');
    await authoring.close();

    const reopenContext = await browser.newContext({ viewport: { width: 1680, height: 1100 } });
    const reopened = await reopenContext.newPage();
    reopened.setDefaultTimeout(8000);
    reopened.on('pageerror', error => errors.push(error.message));
    await reopened.goto(editor.url);
    await reopened.locator('#autosave-status').filter({ hasText: 'No local autosave yet' }).waitFor();
    await chooseFile(reopened, '#open-project', join(temp, 'authored.rigleaf.json'));
    await reopened.locator('#status').filter({ hasText: 'Project restored' }).waitFor();
    assert.deepEqual(await artwork(reopened), savedView, 'reopened stage matches the saved bent frame');
    assert.equal(await reopened.locator('#timeline-frame').inputValue(), '60');
    assert.deepEqual(await reopened.locator('#timeline-clip option').allTextContents(), ['Bend']);
    assert.equal(await reopened.locator('#timeline-tracks button[data-key-time]').count(), 2);
    assert.deepEqual(await geometry(reopened), animatedEnd);
    await field(reopened, 'timeline-frame', '30'); assert.deepEqual(await geometry(reopened), animatedMiddle);
    await field(reopened, 'timeline-frame', '0'); assert.deepEqual(await geometry(reopened), animatedStart);
    await field(reopened, 'timeline-frame', '60');
    await reopened.locator('#mode-pose').click();
    assert.deepEqual(await geometry(reopened), corrected, 'the manual Pose survives too');
    await reopened.locator('#mode-animate').click();
    await reopened.screenshot({ path: `${PROOF}/03-reopened.png` });
    const reopenedText = await download(reopened, '#save-project', `${PROOF}/weighted-arm.rigleaf-project.json`, /^weighted-arm\.rigleaf\.json$/);
    const reopenedProject = JSON.parse(reopenedText) as ProjectFile;
    assert.deepEqual(active(reopenedProject).document, authoredBoard.document, 'geometry, rig, weights and clip survive the round trip');
    observed.reopen = { freshContext: true, stageMatches: true, framesCompared: [0, 30, 60], documentEqual: true,
      saved: `${PROOF}/weighted-arm.rigleaf-project.json`, bytes: reopenedText.length };

    // 7. Export JSON, animated SVG and poster from the Export window.
    await reopened.locator('#export-open').click();
    await reopened.locator('#export-dialog[open]').waitFor();
    await reopened.locator('#export-summary dd').filter({ hasText: /gzip/ }).waitFor();
    const json = await download(reopened, '#export-download', `${PROOF}/weighted-arm.rigleaf.json`, /^weighted-arm\.rigleaf-runtime\.json$/);
    const asset = decodeRuntimeAsset(json);
    const board = asset.artboards[0]!;
    assert.deepEqual(board.clips.map(clip => clip.name), ['Bend']);
    assert.equal(board.rig.bones.length, 2);
    assert.equal(board.weightedBindings.length, 1); assert.equal(board.bindings.length, 1);
    assert.doesNotMatch(json, /originalSource|"editor"/);
    await reopened.locator('input[name="export-format"][value="svg"]').check();
    await field(reopened, 'export-poster-time', '1');
    await reopened.locator('#export-summary dd').filter({ hasText: /61 at 30\/s/ }).waitFor();
    const summary = await reopened.locator('#export-summary').textContent() ?? '';
    const deviation = Number(/([\d.]+) artboard units/.exec(summary)![1]);
    assert.ok(deviation >= 0 && deviation < 0.1, `fidelity ${deviation}`);
    await reopened.locator('#export-dialog').screenshot({ path: `${PROOF}/04-export-dialog.png` });
    const svg = await download(reopened, '#export-download', `${PROOF}/weighted-arm.svg`, /^weighted-arm-Bend\.svg$/);
    const poster = await download(reopened, '#export-poster', `${PROOF}/weighted-arm-poster.svg`, /^weighted-arm-Bend-poster\.svg$/);
    await reopened.locator('#close-export').click();
    assert.equal(await download(reopened, '#save-project', join(temp, 'after-export.rigleaf.json'), /\.rigleaf\.json$/), reopenedText, 'exporting never changes the project');
    for (const text of [svg, poster]) {
      assert.match(text, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      assert.doesNotMatch(text, /<script|<foreignObject|\son[a-z]+=|(?:href|src)="(?!#)|url\((?!#)/i, 'no scripts, handlers or external references');
    }
    assert.match(svg, /<animate attributeName="d"/);
    assert.doesNotMatch(poster, /<animate|<set\b/);
    assert.equal(errors.join('\n'), '');
    observed.exports = {
      json: { file: `${PROOF}/weighted-arm.rigleaf.json`, version: asset.version, name: asset.name, clips: board.clips.map(clip => clip.name), bytes: json.length },
      svg: { file: `${PROOF}/weighted-arm.svg`, bytes: svg.length, samples: 61, deviation },
      poster: { file: `${PROOF}/weighted-arm-poster.svg`, bytes: poster.length, time: 1 },
    };
    await reopenContext.close();

    // 8a. The JSON plays in the standalone player page, opened through its file input.
    const player = await startPlayerServer();
    try {
      const playerPage = await browser.newPage({ viewport: { width: 900, height: 700 } });
      const playerErrors: string[] = [], playerRequests: string[] = [];
      playerPage.on('pageerror', error => playerErrors.push(error.message));
      playerPage.on('request', request => playerRequests.push(request.url()));
      await playerPage.goto(player.url);
      await playerPage.locator('#status').filter({ hasText: 'Bend, Raise' }).waitFor();
      await playerPage.locator('#file').setInputFiles(`${PROOF}/weighted-arm.rigleaf.json`);
      await playerPage.locator('#status').filter({ hasText: `${asset.name} — Bend` }).waitFor();
      const time = () => playerPage.evaluate(() => (globalThis as unknown as { rigleafPlayer(): { time: number } }).rigleafPlayer().time);
      const t0 = await time();
      await playerPage.waitForFunction(t => (globalThis as unknown as { rigleafPlayer(): { time: number } }).rigleafPlayer().time > t + 0.2, t0);
      const moved = await time();
      // Pause, disable looping and scrub through the page's own controls.
      await playerPage.locator('#play').click();
      await playerPage.locator('#play').filter({ hasText: 'Play' }).waitFor();
      await playerPage.locator('#loop').uncheck();
      const frame = async (seconds: string) => {
        await playerPage.locator('#seek').fill(seconds);
        await playerPage.locator('#time').filter({ hasText: `${Number(seconds).toFixed(2)} s` }).waitFor();
        return playerPage.evaluate(({ width, height }) => {
          const canvas = document.getElementById('canvas') as HTMLCanvasElement, ctx = canvas.getContext('2d')!;
          const s = Math.min(canvas.width / width, canvas.height / height), ox = (canvas.width - width * s) / 2, oy = (canvas.height - height * s) / 2;
          const alpha = (x: number, y: number) => ctx.getImageData(Math.round(ox + x * s), Math.round(oy + y * s), 1, 1).data[3]!;
          return { pixels: Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data), alpha: {
            restForearm: alpha(200, 120), restHand: alpha(232, 110), shoulder: alpha(80, 120),
            bentForearm: alpha(160, 110 + 40 * Math.sin(Math.PI / 3) + 6), bentHand: alpha(180 + 12 * Math.cos(Math.PI / 3), 110 + 92 * Math.sin(Math.PI / 3)),
          } };
        }, { width: board.scene.width, height: board.scene.height });
      };
      const rest = await frame('0');
      await playerPage.screenshot({ path: `${PROOF}/05-player-rest.png` });
      const end = await frame('2');
      await playerPage.screenshot({ path: `${PROOF}/06-player-bent.png` });
      assert.equal(rest.alpha.restForearm, 255); assert.equal(rest.alpha.restHand, 255);
      assert.equal(rest.alpha.bentForearm, 0); assert.equal(rest.alpha.bentHand, 0);
      assert.equal(end.alpha.restForearm, 0, 'the forearm left its rest position'); assert.equal(end.alpha.restHand, 0, 'the hand left its rest position');
      assert.equal(end.alpha.bentForearm, 255, 'the forearm is drawn at the bent position'); assert.equal(end.alpha.bentHand, 255, 'the rigid hand follows');
      assert.equal(end.alpha.shoulder, 255);
      let changed = 0;
      for (let index = 3; index < rest.pixels.length; index += 4) if (rest.pixels[index] !== end.pixels[index]) changed++;
      assert.ok(changed > 1000, `bent frame differs from rest (${changed} pixels)`);
      const origin = new URL(player.url).origin;
      assert.ok(playerRequests.every(url => url.startsWith(origin)), playerRequests.join('\n'));
      assert.deepEqual(playerErrors, []);
      observed.player = { status: `${asset.name} — Bend`, advancedSeconds: { from: t0, to: moved }, rest: rest.alpha, bent: end.alpha, changedPixels: changed,
        requestsSameOrigin: true };
    } finally { await player.close(); }

    // 8b. The animated SVG plays natively with JavaScript disabled and fetches nothing else; the poster is static.
    const noScript = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 700, height: 520 } });
    const svgPage = await noScript.newPage();
    const requests: string[] = []; svgPage.on('request', request => requests.push(request.url()));
    await svgPage.route('http://rigleaf.test/*', route => route.fulfill({ contentType: 'image/svg+xml',
      body: route.request().url().endsWith('poster.svg') ? poster : svg }));
    const boxes = async () => Promise.all((await svgPage.locator('svg path').all()).map(path => path.boundingBox()));
    await svgPage.goto('http://rigleaf.test/weighted-arm.svg');
    const start = await boxes();
    await svgPage.waitForTimeout(700);
    const later = await boxes();
    await svgPage.screenshot({ path: `${PROOF}/07-svg-no-js.png` });
    assert.notDeepEqual(later, start, 'baked SVG animates without JavaScript');
    await svgPage.goto('http://rigleaf.test/weighted-arm-poster.svg');
    const still = await boxes();
    await svgPage.waitForTimeout(500);
    assert.deepEqual(await boxes(), still, 'poster is static');
    await svgPage.screenshot({ path: `${PROOF}/08-poster.png` });
    const posterHeight = Math.max(...still.map(box => box?.height ?? 0));
    assert.ok(posterHeight > 40, `poster shows the arm bent at 1 s (${posterHeight}px)`);
    assert.deepEqual(requests, ['http://rigleaf.test/weighted-arm.svg', 'http://rigleaf.test/weighted-arm-poster.svg']);
    await noScript.close();
    observed.svg = { javaScriptEnabled: false, animated: true, requests, posterStatic: true, posterTallestPathPx: posterHeight };
    observed.passed = true;
  } finally {
    await writeResults();
    await browser?.close();
    await editor.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test('accessibility and error handling: named controls, keyboard Import/Save/Export, blocked import, corrupt project and broken player asset', { timeout: 120000 }, async () => {
  const editor = await startEditorServer();
  const temp = await mkdtemp(join(tmpdir(), 'rigleaf-release-a11y-'));
  let browser: Browser | undefined;
  const accessibility: { state: string; checked: number; unnamed: ControlName[] }[] = [];
  const keyboard: Record<string, unknown> = {}, failures: Record<string, unknown> = {}, keyboardFailures: string[] = [];
  const accessibilityResult: Record<string, unknown> = { states: accessibility, keyboard };
  results.accessibility = accessibilityResult;
  results.errorHandling = failures;
  const probe = async (page: Page, state: string, scope: string) => {
    const names = await controlNames(page, scope);
    assert.ok(names.length > 0, `${state}: found controls to check`);
    accessibility.push({ state, checked: names.length, unnamed: names.filter(entry => !entry.name) });
  };
  try {
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1680, height: 1100 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(editor.url);
    await page.locator('#autosave-status').filter({ hasText: 'No local autosave yet' }).waitFor();
    const editorLang = await page.locator('html').getAttribute('lang');
    assert.ok(editorLang?.trim(), 'editor document declares lang');
    keyboard.editorLang = editorLang;
    const workspace = 'body > :is(header, main, footer)';
    await probe(page, 'editor: empty workspace', workspace);

    // Keyboard: Tab from the top of the document reaches Import SVG; Enter opens the file chooser.
    // Keep interception on from the start: enabling it is asynchronous and could lose a chooser opened right after.
    page.on('filechooser', () => {});
    keyboard.tabToImport = await tabTo(page, 'import-svg', 'Tab');
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press('Enter');
    await (await chooser).setFiles(FIXTURE);
    await page.locator('#status').filter({ hasText: 'Imported weighted-arm.svg' }).waitFor();
    await probe(page, 'editor: imported, nothing selected', workspace);

    // Tab from the document heading reaches Save (Enter downloads) and then Export (Enter opens the Export window).
    await page.locator('#document-name').click();
    keyboard.tabToSave = await tabTo(page, 'save-project', 'Tab', 20);
    const saved = page.waitForEvent('download');
    await page.keyboard.press('Enter');
    assert.equal((await saved).suggestedFilename(), 'weighted-arm.rigleaf.json', 'Enter on Save downloads the project');
    await page.keyboard.press('Tab');
    assert.equal(await focusedId(page), 'export-open', 'Export follows Save in tab order');
    await page.keyboard.press('Enter');
    await page.locator('#export-dialog[open]').waitFor();
    await page.locator('#export-summary dd').filter({ hasText: /gzip/ }).waitFor();
    const exportOpen = () => page.locator('#export-dialog').evaluate(dialog => (dialog as HTMLDialogElement).open);
    const initialFocus = await focusedId(page);
    await page.keyboard.press('Escape');
    const closedFromInitialFocus = !await exportOpen();
    keyboard.escapeFromInitialFocus = { focus: initialFocus, closed: closedFromInitialFocus, focusAfter: await focusedId(page) };
    if (!closedFromInitialFocus) {
      keyboardFailures.push(`Escape with focus on #${initialFocus} (the Export window's initial focus) leaves the Export window open`);
      await page.locator('#close-export').click();
    }

    // Inspector states while authoring.
    const { child } = await rigArm(page);
    await probe(page, 'editor: rigid Hand selected (artwork + binding inspector)', workspace);
    await page.locator('#hierarchy').getByRole('treeitem', { name: 'Continuous arm', exact: true }).locator(':scope > .tree-row').click();
    await probe(page, 'editor: weighted arm selected', workspace);
    await page.locator('#tool-weights').click(); await page.locator('#weight-bone').selectOption(child);
    await probe(page, 'editor: Weights tool, Setup', workspace);
    await page.locator('#tool-select').click();
    await page.locator(`#skeleton-tree [data-bone-id="${child}"] > .tree-row`).click();
    await probe(page, 'editor: bone selected, Setup', workspace);
    await page.locator('#mode-pose').click();
    await probe(page, 'editor: bone selected, Pose', workspace);
    await page.locator('#mode-animate').click();
    await field(page, 'timeline-clip-name', 'Bend'); await page.locator('#timeline-create').click();
    await page.locator('#timeline-property').selectOption('rotation');
    await field(page, 'timeline-frame', '0'); await page.locator('#timeline-insert-key').click();
    await field(page, 'timeline-frame', '48'); await field(page, 'timeline-key-value', '60'); await page.locator('#timeline-insert-key').click();
    await page.locator('#timeline-settings summary').click();
    await page.locator('#timeline-events summary').click(); await page.locator('.timeline-help summary').click();
    await page.locator('#timeline-tracks button[data-key-time]').first().click();
    await probe(page, 'editor: Animate with clip, keys, events and tips open', workspace);

    // Export window in both formats; Escape from a form field closes it too.
    await page.locator('#export-open').click();
    await page.locator('#export-dialog[open]').waitFor();
    await page.locator('#export-summary dd').filter({ hasText: /gzip/ }).waitFor();
    await probe(page, 'export: Interactive JSON', '#export-dialog');
    await page.locator('input[name="export-format"][value="svg"]').check();
    await page.locator('#export-summary dd').filter({ hasText: /at 30\/s/ }).waitFor();
    await page.locator('.export-embed summary').click();
    await probe(page, 'export: Animated SVG with embedding open', '#export-dialog');
    await page.locator('#export-width').focus();
    await page.keyboard.press('Escape');
    const closedFromField = !await exportOpen();
    keyboard.escapeFromField = { focus: 'export-width', closed: closedFromField, focusAfter: await focusedId(page) };
    if (!closedFromField) {
      keyboardFailures.push('Escape with focus on #export-width leaves the Export window open');
      await page.locator('#close-export').click();
    }
    assert.equal(errors.join('\n'), '');

    // Blocked SVG import: actionable report, nothing executed, previous document kept.
    const view = await artwork(page);
    const before = await download(page, '#save-project', join(temp, 'before.rigleaf.json'), /\.rigleaf\.json$/);
    await chooseFile(page, '#import-svg', { name: 'scripted.svg', mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>window.__releaseScriptRan = true</script><rect width="40" height="40" fill="#f00"/></svg>') });
    await page.locator('#import-report[open]').waitFor();
    assert.equal(await page.locator('#report-title').textContent(), 'Import blocked');
    assert.match(await page.locator('#report-summary').textContent() ?? '', /^scripted\.svg · \d+ reported items?$/);
    const issues = await page.locator('#report-list > li').evaluateAll(items => items.map(item => ({
      message: item.querySelector('h3')?.textContent ?? '', where: item.querySelector('code')?.textContent ?? '', fix: item.querySelector('p')?.textContent ?? '',
    })));
    assert.ok(issues.length > 0 && issues.every(issue => issue.message && issue.where && issue.fix), 'every issue has a message, location and suggestion');
    assert.ok(issues.some(issue => /script/i.test(issue.message + issue.where)), JSON.stringify(issues));
    assert.equal(await page.locator('#status').textContent(), 'Import blocked · Previous artwork preserved.');
    assert.equal(await page.evaluate(() => '__releaseScriptRan' in window), false, 'the blocked script never ran');
    await probe(page, 'dialog: import report', '#import-report');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#import-report').evaluate(dialog => (dialog as HTMLDialogElement).open), false, 'Escape closes the import report');
    assert.deepEqual(await artwork(page), view, 'blocked import keeps the current document');
    failures.blockedImport = { title: 'Import blocked', status: 'Import blocked · Previous artwork preserved.', issues, scriptRan: false, documentKept: true, escapeCloses: true };

    // Corrupt project files: an error dialog explains, the document stays.
    const corrupt: { file: string; message: string }[] = [];
    for (const [name, text] of [['truncated.rigleaf.json', '{"format":"rigleaf-project","version":2,'],
      ['wrong-shape.rigleaf.json', '{"format":"rigleaf-project","version":2,"name":"Broken","artboards":[]}']] as const) {
      await chooseFile(page, '#open-project', { name, mimeType: 'application/json', buffer: Buffer.from(text) });
      await page.locator('#project-error[open]').waitFor();
      const message = (await page.locator('#project-error-message').textContent() ?? '').trim();
      assert.ok(message.length > 0, `${name}: the error explains what failed`);
      assert.equal(await page.locator('#status').textContent(), 'Project operation failed · Previous document preserved.');
      assert.deepEqual(await artwork(page), view, `${name}: the document is kept`);
      if (corrupt.length === 0) await probe(page, 'dialog: project error', '#project-error');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#project-error').evaluate(dialog => (dialog as HTMLDialogElement).open), false, 'Escape closes the project error');
      corrupt.push({ file: name, message });
    }
    assert.equal(await download(page, '#save-project', join(temp, 'after.rigleaf.json'), /\.rigleaf\.json$/), before, 'failed operations never touched the project');
    failures.corruptProjects = { cases: corrupt, documentKept: true, saveUnchanged: true };
    assert.deepEqual(errors, []);
    await context.close();

    // Player page: named controls, then broken assets report data-error and draw nothing.
    const player = await startPlayerServer();
    try {
      const playerPage = await browser.newPage({ viewport: { width: 900, height: 700 } });
      const playerErrors: string[] = []; playerPage.on('pageerror', error => playerErrors.push(error.message));
      await playerPage.goto(player.url);
      await playerPage.locator('#status').filter({ hasText: 'Bend, Raise' }).waitFor();
      const playerLang = await playerPage.locator('html').getAttribute('lang');
      assert.ok(playerLang?.trim(), 'player document declares lang');
      keyboard.playerLang = playerLang;
      await probe(playerPage, 'player: loaded', 'body');
      // A broken file while an animation plays: error status, previous animation kept.
      await playerPage.locator('#file').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('not json') });
      await playerPage.locator('#status[data-error]').waitFor();
      const keptMessage = await playerPage.locator('#status').textContent();
      assert.equal(await playerPage.evaluate(() => (globalThis as unknown as { rigleafPlayer(): { playing: boolean } | null }).rigleafPlayer()?.playing), true,
        'the previous animation keeps playing');
      const broken: { src: string; status: string; blank: boolean }[] = [];
      await playerPage.route(url => url.pathname.startsWith('/release-broken/'), route => route.fulfill({ contentType: 'application/json',
        body: route.request().url().endsWith('not-json.json') ? '<html>not an asset</html>'
          : '{"format":"rigleaf-runtime","version":2,"name":"Broken","artboards":[{"id":"a"}]}' }));
      for (const [src, pattern] of [['/release-broken/not-json.json', /JSON|Unexpected token/i], ['/release-broken/invalid.json', /Invalid animation asset/],
        ['/missing-release-asset.json', /HTTP 404/]] as const) {
        await playerPage.goto(`${player.url}?src=${src}`);
        await playerPage.locator('#status[data-error]').waitFor();
        const status = (await playerPage.locator('#status').textContent() ?? '').trim();
        assert.match(status, pattern, src);
        assert.equal(await playerPage.evaluate(() => (globalThis as unknown as { rigleafPlayer(): unknown }).rigleafPlayer()), null, `${src}: no player was created`);
        const blank = await blankCanvas(playerPage);
        assert.equal(blank, true, `${src}: nothing partial was drawn`);
        broken.push({ src, status, blank });
      }
      assert.deepEqual(playerErrors, []);
      failures.player = { brokenFileWhilePlaying: { status: keptMessage, previousKeptPlaying: true }, brokenSources: broken };
    } finally { await player.close(); }

    // Accessible names: report every unnamed control across all states, then require none.
    const unnamed = accessibility.flatMap(entry => entry.unnamed.map(control => `${entry.state}: ${control.control} (${control.role})`));
    accessibilityResult.unnamed = unnamed;
    keyboard.failures = keyboardFailures;
    assert.deepEqual(unnamed, [], 'every visible control has an accessible name');
    assert.deepEqual(keyboardFailures, [], 'Escape closes the Export window from any focus');
    failures.passed = true;
  } finally {
    await writeResults();
    await browser?.close();
    await editor.close();
    await rm(temp, { recursive: true, force: true });
  }
});
