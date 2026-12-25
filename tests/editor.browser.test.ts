import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Browser, Locator, Page } from 'playwright';
import { startEditorServer } from '../scripts/editor.ts';
import type { ArtworkStage as Stage } from '../src/editor/stage.ts';
import type { SvgScene } from '../src/scene/types.ts';

async function selectAndInspect(page: Page, row: Locator, name: string): Promise<void> {
  await row.click();
  await selected(page, row, name);
}

async function selected(page: Page, row: Locator, name: string): Promise<void> {
  const id = await row.getAttribute('data-node-id');
  assert.ok(id, 'Tree rows identify normalized scene nodes');
  await page.waitForFunction(({id, name}) =>
    document.querySelector(`[role="treeitem"][data-node-id="${id}"]`)?.getAttribute('aria-selected') === 'true' &&
    document.getElementById('selection-name')?.textContent?.trim() === name, {id, name});
  assert.equal(await page.locator('#hierarchy [role="treeitem"][aria-selected="true"]').count(), 1, 'Selection is single-node, including while a report makes the workspace inert');
}

async function expandHierarchy(page: Page): Promise<void> {
  const expand = page.locator('#hierarchy').getByRole('button', {name: /^Expand /});
  for (let depth = 0; await expand.count(); depth++) {
    assert.ok(depth < 40, 'Expansion must reach a finite normalized hierarchy');
    await expand.first().click();
  }
}

async function focused(page: Page, row: Locator): Promise<void> {
  const id = await row.getAttribute('data-node-id');
  assert.ok(id);
  await page.waitForFunction(id => document.activeElement?.getAttribute('data-node-id') === id, id);
}

async function box(locator: Locator): Promise<{x: number; y: number; width: number; height: number}> {
  const bounds = await locator.boundingBox();
  assert.ok(bounds && bounds.width > 0 && bounds.height > 0, 'Expected visible nonzero bounds');
  return bounds;
}

async function cameraPoint(page: Page, x: number, y: number): Promise<{x: number; y: number}> {
  return page.locator('#stage-camera').evaluate((element, point) => {
    const matrix = (element as SVGGraphicsElement).getScreenCTM();
    if (!matrix) throw new Error('Camera has no screen transform');
    const local = new DOMPoint(point.x, point.y).matrixTransform(matrix.inverse());
    return {x: local.x, y: local.y};
  }, {x, y});
}

async function resizePanel(page: Page, panelId: string, separatorId: string, pointerDelta: number): Promise<void> {
  const panel = page.locator('#' + panelId);
  const separator = page.locator('#' + separatorId);
  assert.equal(await separator.getAttribute('role'), 'separator');
  assert.equal(await separator.getAttribute('aria-orientation'), 'vertical');
  assert.ok(await separator.getAttribute('aria-label') || await separator.getAttribute('aria-labelledby'), 'Separator has an accessible name');
  const original = await box(panel);
  await separator.focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(({id, width}) =>
    Math.abs(document.getElementById(id)!.getBoundingClientRect().width - width) > 1, {id: panelId, width: original.width});
  const keyboardWidth = (await box(panel)).width;
  const handle = await box(separator);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + pointerDelta, handle.y + handle.height / 2, {steps: 4});
  await page.mouse.up();
  await page.waitForFunction(({id, width}) =>
    Math.abs(document.getElementById(id)!.getBoundingClientRect().width - width) > 1, {id: panelId, width: keyboardWidth});
  assert.ok((await box(panel)).width >= 160, 'Resized panels remain readable');
}

async function compareStageRaster(page: Page, source: string): Promise<number> {
  const comparison = await page.locator('#stage').evaluate(async (element, originalSource) => {
    const stage = element as SVGSVGElement;
    const camera = stage.querySelector('#stage-camera')!;
    const artboard = camera.querySelector<SVGRectElement>(':scope > rect[data-node-id]')!;
    const width = artboard.width.baseVal.value;
    const height = artboard.height.baseVal.value;
    const artwork = camera.querySelector(':scope > g[clip-path]')!;
    const preview = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    preview.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    preview.setAttribute('width', String(width));
    preview.setAttribute('height', String(height));
    preview.setAttribute('viewBox', `0 0 ${width} ${height}`);
    for (const definitions of stage.querySelectorAll(':scope > defs')) preview.append(definitions.cloneNode(true));
    preview.append(artwork.cloneNode(true));
    const rasterWidth = Math.max(1, Math.round(384 * Math.min(1, width / height)));
    const rasterHeight = Math.max(1, Math.round(384 * Math.min(1, height / width)));
    const raster = async (svg: string): Promise<Uint8ClampedArray> => {
      const url = URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'}));
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = rasterWidth;
        canvas.height = rasterHeight;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0, rasterWidth, rasterHeight);
        return context.getImageData(0, 0, rasterWidth, rasterHeight).data;
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    const serialize = new XMLSerializer();
    // Only this test renders the known-safe original; the application renders normalized paths.
    const reference = await raster(originalSource);
    const actual = await raster(serialize.serializeToString(preview));
    for (const node of preview.querySelectorAll('[data-node-id][clip-path]')) node.removeAttribute('clip-path');
    const unclipped = await raster(serialize.serializeToString(preview));
    let mismatched = 0, covered = 0, clippingChanged = 0;
    for (let i = 0; i < actual.length; i += 4) {
      if (reference[i + 3]! > 8) covered++;
      const alphaError = Math.abs(actual[i + 3]! - reference[i + 3]!);
      // Ignore RGB on transparent pixels and compare premultiplied color at antialiased edges.
      const colorError = Math.max(...[0, 1, 2].map(channel =>
        Math.abs(actual[i + channel]! * actual[i + 3]! / 255 -
          reference[i + channel]! * reference[i + 3]! / 255)));
      if (alphaError > 8 || colorError > 8) mismatched++;
      if (Math.abs(actual[i + 3]! - unclipped[i + 3]!) > 8 ||
        [0, 1, 2].some(channel => Math.abs(actual[i + channel]! * actual[i + 3]! / 255 -
          unclipped[i + channel]! * unclipped[i + 3]! / 255) > 8)) clippingChanged++;
    }
    return {mismatched, covered, clippingChanged, pixels: actual.length / 4};
  }, source);
  assert.ok(comparison.covered > comparison.pixels * 0.01, 'The image comparison includes meaningful painted artwork');
  assert.ok(comparison.mismatched <= comparison.pixels * 0.01,
    `Normalized clipping matches the original within alpha/premultiplied-RGB tolerance 8 on 99% of pixels: ${JSON.stringify(comparison)}`);
  return comparison.clippingChanged;
}

// Exercise the actual editor DOM and native file boundary, not a test adapter or app hooks.
test('workspace imports safely, selects artwork, navigates the tree, and controls its viewport', {timeout: 45000}, async () => {
  const server = await startEditorServer(0);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
    const page = await browser.newPage({viewport: {width: 1440, height: 960}, deviceScaleFactor: 1});
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    const remoteRequests: string[] = [];
    const origin = new URL(server.url).origin;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const url = new URL(request.url());
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin) remoteRequests.push(url.href);
    });
    // Record accidental source fetches without letting a compromised import contact the network.
    await page.route('https://editor-import.invalid/**', route => route.abort());
    await page.goto(new URL('/editor/', server.url).href);
    await page.getByRole('button', {name: 'Import SVG', exact: true}).waitFor();
    assert.equal(await page.locator('#import-svg').getAttribute('id'), 'import-svg');
    assert.equal(await page.locator('#svg-file').getAttribute('type'), 'file');
    assert.match(await page.locator('#svg-file').getAttribute('accept') ?? '', /\.svg|image\/svg\+xml/);
    assert.equal(await page.locator('#hierarchy').getAttribute('role'), 'tree');
    assert.equal(await page.locator('#status').getAttribute('role'), 'status');
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');

    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/import-primitives.svg', import.meta.url)));
    const tree = page.locator('#hierarchy');
    await tree.getByRole('treeitem', {name: 'Safe imported primitives and local compositing', exact: true}).waitFor();
    await expandHierarchy(page);
    const ellipse = tree.getByRole('treeitem', {name: 'ellipse', exact: true});
    await ellipse.waitFor();
    assert.equal(await tree.getByRole('treeitem', {name: 'duplicate', exact: true}).count(), 2);
    const ids = await tree.getByRole('treeitem').evaluateAll(rows => rows.map(row => row.getAttribute('data-node-id')));
    assert.ok(ids.every(id => id && /^node-\d+$/.test(id)), 'Original source IDs never become scene identifiers');
    assert.equal(new Set(ids).size, ids.length, 'Duplicate source IDs remain independently selectable');
    await selectAndInspect(page, ellipse, 'ellipse');
    const inspectorText = await page.locator('#inspector-panel').innerText();
    assert.match(inspectorText, /fill/i);
    assert.match(inspectorText, /stroke/i);
    assert.match(inspectorText, /transform/i);
    assert.equal(await page.locator('#inspector-panel .paint-swatch').first().evaluate(element => getComputedStyle(element).backgroundColor),
      'rgb(90, 180, 172)', 'Inspector swatch reflects the selected fill');

    const ellipseId = await ellipse.getAttribute('data-node-id');
    const ellipsePath = page.locator(`#stage path[data-node-id="${ellipseId}"]`);
    const shapeBounds = await box(ellipsePath);
    const outlineBounds = await box(page.locator('#selection-outline'));
    const tolerance = Math.max(6, shapeBounds.width * 0.15);
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      assert.ok(Math.abs(shapeBounds[key] - outlineBounds[key]) <= tolerance, `Selection outline tracks the selected ${key}`);
    }
    const polygon = tree.getByRole('treeitem', {name: 'polygon', exact: true});
    await polygon.click({modifiers: ['Control']});
    await page.waitForFunction(() =>
      document.querySelectorAll('#hierarchy [role="treeitem"][aria-selected="true"]').length === 2 &&
      document.getElementById('selection-name')?.textContent?.trim() === '2 layers selected');
    assert.equal(await ellipse.getAttribute('aria-selected'), 'true');
    assert.equal(await polygon.getAttribute('aria-selected'), 'true');
    await polygon.click();
    await selected(page, polygon, 'polygon');

    // Keyboard focus follows visible tree rows; left/right collapse and expand groups.
    const layer = tree.getByRole('treeitem', {name: 'paint-layer', exact: true});
    await layer.focus();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('[role="treeitem"][aria-label="paint-layer"]')?.getAttribute('aria-expanded') === 'false');
    assert.equal(await ellipse.isVisible(), false);
    await page.keyboard.press('ArrowRight');
    await ellipse.waitFor();
    await page.waitForFunction(() => document.querySelector('[role="treeitem"][aria-label="paint-layer"]')?.getAttribute('aria-expanded') === 'true');
    await page.keyboard.press('ArrowRight');
    await focused(page, tree.getByRole('treeitem', {name: 'duplicate', exact: true}).first());
    await page.keyboard.press('Home');
    const first = tree.getByRole('treeitem').first();
    await focused(page, first);
    await page.keyboard.press('End');
    await focused(page, tree.getByRole('treeitem').last());
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await focused(page, layer);
    await page.keyboard.press('Enter');
    await selected(page, layer, 'paint-layer');

    // Stage picking must reopen collapsed ancestors, without a test-only selection API.
    await expandHierarchy(page);
    const overlap = tree.getByRole('treeitem', {name: 'overlap-left', exact: true});
    const overlapId = await overlap.getAttribute('data-node-id');
    assert.ok(overlapId);
    await tree.getByRole('button', {name: 'Collapse composite', exact: true}).click();
    assert.equal(await overlap.isVisible(), false);
    const overlapPath = page.locator(`#stage path[data-node-id="${overlapId}"]`);
    const overlapBounds = await box(overlapPath);
    await overlapPath.click({position: {x: overlapBounds.width * 0.15, y: overlapBounds.height * 0.2}});
    await selected(page, overlap, 'overlap-left');
    await overlap.waitFor();
    await tree.getByRole('button', {name: 'Collapse composite', exact: true}).waitFor();
    await box(page.locator('#selection-outline'));

    const artboard = tree.getByRole('treeitem').first();
    const artboardName = await artboard.getAttribute('aria-label');
    assert.ok(artboardName);
    await page.locator('#artboard-context').click();
    await selected(page, artboard, artboardName);
    assert.match(await page.locator('#inspector-panel').innerText(), /artboard/i);
    await box(page.locator('#selection-outline'));
    await selectAndInspect(page, overlap, 'overlap-left');

    await page.locator('#zoom-fit').click();
    const fittedCamera = await page.locator('#stage-camera').getAttribute('transform');
    const fittedZoom = Number.parseFloat(await page.locator('#zoom-value').innerText());
    assert.ok(fittedZoom > 0);
    const stage = await box(page.locator('#stage'));
    const anchor = {x: stage.x + stage.width * 0.61, y: stage.y + stage.height * 0.43};
    const beforeWheel = await cameraPoint(page, anchor.x, anchor.y);
    await page.mouse.move(anchor.x, anchor.y);
    await page.mouse.wheel(0, -180);
    await page.waitForFunction(previous => document.getElementById('stage-camera')?.getAttribute('transform') !== previous, fittedCamera);
    await page.waitForFunction(zoom => Number.parseFloat(document.getElementById('zoom-value')!.textContent!) > zoom, fittedZoom);
    const afterWheel = await cameraPoint(page, anchor.x, anchor.y);
    assert.ok(Math.abs(beforeWheel.x - afterWheel.x) < 1 && Math.abs(beforeWheel.y - afterWheel.y) < 1, 'Wheel zoom is anchored under the pointer');
    const wheelZoom = Number.parseFloat(await page.locator('#zoom-value').innerText());
    await page.locator('#zoom-in').click();
    await page.waitForFunction(zoom => Number.parseFloat(document.getElementById('zoom-value')!.textContent!) > zoom, wheelZoom);
    const zoomedIn = Number.parseFloat(await page.locator('#zoom-value').innerText());
    await page.locator('#zoom-out').click();
    await page.waitForFunction(zoom => Number.parseFloat(document.getElementById('zoom-value')!.textContent!) < zoom, zoomedIn);
    await page.locator('#zoom-fit').click();
    await page.waitForFunction(camera => document.getElementById('stage-camera')?.getAttribute('transform') === camera, fittedCamera);

    // The Hand tool really pans when dragging across a different painted path.
    await page.locator('#tool-pan').click();
    assert.equal(await page.locator('#tool-pan').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'false');
    const panStart = await box(ellipsePath);
    await page.mouse.move(panStart.x + panStart.width / 2, panStart.y + panStart.height / 2);
    await page.mouse.down();
    await page.mouse.move(panStart.x + panStart.width / 2 + 65, panStart.y + panStart.height / 2 + 35, {steps: 4});
    await page.mouse.up();
    await page.waitForFunction(previous => document.getElementById('stage-camera')?.getAttribute('transform') !== previous, fittedCamera);
    await selected(page, overlap, 'overlap-left');
    assert.equal(Number.parseFloat(await page.locator('#zoom-value').innerText()), fittedZoom, 'Panning does not zoom');
    await page.locator('#zoom-fit').click();
    await page.waitForFunction(camera => document.getElementById('stage-camera')?.getAttribute('transform') === camera, fittedCamera);
    await page.locator('#tool-select').click();
    assert.equal(await page.locator('#tool-select').getAttribute('aria-pressed'), 'true');

    await resizePanel(page, 'layers-panel', 'layers-separator', 36);
    await resizePanel(page, 'inspector-panel', 'inspector-separator', -36);
    const resizedStage = await box(page.locator('#stage'));
    assert.ok(resizedStage.width >= 400 && resizedStage.height >= 300, 'Panel resizing preserves a useful viewport');
    assert.ok(resizedStage.x >= (await box(page.locator('#layers-panel'))).x + (await box(page.locator('#layers-panel'))).width);
    assert.ok(resizedStage.x + resizedStage.width <= (await box(page.locator('#inspector-panel'))).x + 1);
    await page.locator('#zoom-fit').click();

    const retainedCamera = await page.locator('#stage-camera').getAttribute('transform');
    const retainedArtwork = await page.locator('#stage-camera').innerHTML();
    await page.locator('#svg-file').setInputFiles({
      name: 'hostile.svg', mimeType: 'image/svg+xml',
      buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" onload="globalThis.__editorSentinel = 1">
        <script>globalThis.__editorSentinel = 2</script>
        <image id="import-sentinel" href="https://editor-import.invalid/art.png" width="100" height="100"/>
        <foreignObject id="malicious-marker" width="100" height="100"><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://editor-import.invalid/frame"/></foreignObject>
      </svg>`),
    });
    await page.locator('#import-report[open]').waitFor();
    assert.equal(await page.locator('#import-report').evaluate(element => element.tagName), 'DIALOG');
    const report = await page.locator('#report-list').innerText();
    assert.match(report, /script|event|onload/i);
    assert.match(report, /remove|replace|convert/i, 'Blocked reports provide an actionable source correction');
    assert.ok(report.length > 80, 'Import issues are readable, not just status codes');
    assert.equal(await page.locator('#stage-camera').innerHTML(), retainedArtwork, 'A blocked source cannot replace existing artwork');
    assert.equal(await page.locator('#stage-camera').getAttribute('transform'), retainedCamera, 'A blocked source cannot reset the camera');
    await selected(page, overlap, 'overlap-left');
    assert.equal(await page.locator('#import-sentinel, #malicious-marker, #stage script, #stage image, #stage foreignObject, #stage iframe, [onload*="__editorSentinel"]').count(), 0, 'Original source markup is never mounted');
    assert.equal(await page.evaluate(() => Reflect.get(globalThis, '__editorSentinel')), undefined, 'Source scripts never execute');
    assert.deepEqual(remoteRequests, [], 'Importing artwork never fetches external resources');
    await page.locator('#close-report').click();
    await page.locator('#import-report').waitFor({state: 'hidden'});

    // A report does not poison later imports; success replaces the single scene.
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/nested-hole.svg', import.meta.url)));
    await tree.getByRole('treeitem', {name: 'Filled contour with a hole under nested transforms', exact: true}).waitFor();
    await expandHierarchy(page);
    assert.equal(await tree.getByRole('treeitem', {name: 'ellipse', exact: true}).count(), 0);
    assert.equal(await page.locator('#stage path[data-node-id]').count(), 1);
    await selectAndInspect(page, tree.getByRole('treeitem', {name: 'path', exact: true}), 'path');
    await box(page.locator('#selection-outline'));
    await page.locator('#svg-file').setInputFiles(fileURLToPath(new URL('../fixtures/stroked-arm.svg', import.meta.url)));
    await tree.getByRole('treeitem', {name: 'Rest arm with two connected bones', exact: true}).waitFor();
    await expandHierarchy(page);
    await selectAndInspect(page,tree.getByRole('treeitem',{name:'upper-arm',exact:true}),'upper-arm');
    await box(page.locator('#selection-outline')); // A horizontal stroked path still needs a visible selection outline.
    assert.equal(await page.locator('#import-report').isVisible(), false);
    for (const role of ['button', 'link'] as const) {
      assert.equal(await page.getByRole(role, {name: /^(?:Timeline|Play|Pause|Add keyframe)\b/i}).count(), 0, 'Later roadmap controls are not exposed as working features');
    }
    assert.deepEqual(errors, [], 'The real UI has no uncaught browser errors');
    assert.deepEqual(remoteRequests, []);
  } finally {
    try {
      await browser?.close();
    } finally {
      await server.close();
    }
  }
});

test('layered teapot imports with native clipping, safe definitions, and clipped hit testing', {timeout: 30000}, async () => {
  const server = await startEditorServer(0);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
    const page = await browser.newPage({viewport: {width: 1440, height: 960}, deviceScaleFactor: 1});
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/editor/', server.url).href);
    // Labels as Inkscape saves them, different from the IDs so that each name can only come from its label.
    const original = (await readFile(new URL('../examples/kitchen/art/teapot.svg', import.meta.url), 'utf8'))
      .replace('<svg ', '<svg xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" ')
      .replace(/<g id="(\w+)"/g, (tag, id: string) => `${tag} inkscape:groupmode="layer" inkscape:label="${id.replaceAll('_', ' ')} layer"`);
    const layerLabels = await page.evaluate(source => {
      const document = new DOMParser().parseFromString(source, 'image/svg+xml');
      const namespace = 'http://www.inkscape.org/namespaces/inkscape';
      return [...document.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'g')]
        .filter(group => group.hasAttributeNS(namespace, 'label'))
        .map(group => group.getAttributeNS(namespace, 'label'))
        .filter((name): name is string => !!name);
    }, original);
    assert.ok(layerLabels.length > 0, 'The drawing includes actual namespaced layer labels');
    await page.locator('#svg-file').setInputFiles({ name: 'teapot.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(original) });
    await page.locator('#stage path[data-node-id]').first().waitFor();
    assert.equal(await page.locator('#import-report').isVisible(), false, 'The original layered SVG imports without a blocking report');
    await expandHierarchy(page);
    const tree = page.locator('#hierarchy');
    for (const name of layerLabels) {
      assert.ok(await tree.getByRole('treeitem', {name, exact: true}).count(), `Layer label "${name}" names its scene node`);
    }
    const clipIds = await page.locator('#stage > defs clipPath').evaluateAll(elements => elements.map(element => element.id));
    assert.equal(clipIds.length, 4, 'Three local definitions remain separate from the artboard clip');
    assert.equal(new Set(clipIds).size, clipIds.length);
    assert.equal(await page.locator('#stage > defs clipPath path').count(), 3);
    const references = await page.locator('#stage [data-node-id][clip-path]').evaluateAll(elements =>
      elements.map(element => element.getAttribute('clip-path')));
    assert.equal(references.length, 3);
    for (const reference of references) {
      assert.ok(clipIds.some(id => reference === `url(#${id})`), 'Every node reference uses a stage-owned definition ID');
    }
    const originalIds = await page.evaluate(source => [...new DOMParser().parseFromString(source, 'image/svg+xml')
      .querySelectorAll('[id]')].map(element => element.id), original);
    const mountedIds = await page.locator('#stage [id]').evaluateAll(elements => elements.map(element => element.id));
    assert.ok(mountedIds.every(id => !originalIds.includes(id)), 'Original source IDs and markup never enter the stage DOM');
    assert.equal(await page.locator('#stage ellipse, #stage [*|label], #stage [*|groupmode]').count(), 0,
      'The original primitives and authoring metadata are not mounted; the preview uses normalized paths');
    await compareStageRaster(page, original);

    // Isolate native hit exclusion, evenodd holes, transforms, objectBoundingBox units,
    // and clip geometry whose fill/stroke/opacity must not influence clipping alpha.
    const synthetic = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100">
      <title>Native clipped pupil</title>
      <defs>
        <clipPath id="eye" clip-rule="evenodd" transform="translate(5 0)">
          <path transform="translate(10 10)" d="M0 0H50V80H0Z M15 25H35V55H15Z"
            fill="none" stroke="red" opacity="0" visibility="visible"/>
        </clipPath>
        <clipPath id="fraction" clipPathUnits="objectBoundingBox" transform="translate(.1 0)">
          <rect width=".4" height="1" transform="matrix(1 0 0 .5 0 .25)"/>
          <rect width="1" height="1" visibility="hidden"/>
        </clipPath>
      </defs>
      <g transform="translate(40 0)" clip-path="url(#eye)">
        <rect id="pupil" width="120" height="100" fill="#121212"/>
      </g>
      <g clip-path="url(#fraction)" visibility="hidden">
        <rect id="fractional" x="200" width="80" height="100" fill="#2468ac" visibility="visible"/>
        <rect x="150" width="130" height="100"/>
        <rect width="300" height="100" display="none"/>
      </g>
    </svg>`;
    await page.locator('#svg-file').setInputFiles({
      name: 'native-clipped-pupil.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(synthetic),
    });
    await tree.getByRole('treeitem', {name: 'Native clipped pupil', exact: true}).waitFor();
    await expandHierarchy(page);
    assert.equal(await page.locator('#import-report').isVisible(), false);
    assert.equal(await page.locator('#stage > defs clipPath').count(), 3, 'Scene replacement removes all three old local definitions');
    assert.equal(await page.locator('#stage > defs clipPath[clipPathUnits="objectBoundingBox"]').count(), 1);
    assert.ok(await compareStageRaster(page, synthetic) > 16,
      'Removing clips changes the deliberately overflowing synthetic geometry');
    const pupil = tree.getByRole('treeitem', {name: 'pupil', exact: true});
    const pupilId = await pupil.getAttribute('data-node-id');
    const screenPoint = async (x: number, y: number) => page.locator('#stage-camera').evaluate((element, point) => {
      const matrix = (element as SVGGraphicsElement).getScreenCTM();
      if (!matrix) throw new Error('Camera has no screen transform');
      const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
      return {x: screen.x, y: screen.y};
    }, {x, y});
    const inside = await screenPoint(60, 50);
    assert.equal(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.getAttribute('data-node-id'), inside), pupilId);
    await page.mouse.click(inside.x, inside.y);
    await selected(page, pupil, 'pupil');
    await box(page.locator('#selection-outline'));
    for (const [x, y] of [[80, 50], [130, 50]]) {
      const excluded = await screenPoint(x!, y!);
      assert.notEqual(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.getAttribute('data-node-id'), excluded),
        pupilId, 'The evenodd hole and clipped-away pupil cannot be native stage hits');
      await page.mouse.click(excluded.x, excluded.y);
      await selected(page, tree.getByRole('treeitem', {name: 'Native clipped pupil', exact: true}), 'Native clipped pupil');
    }
    // A separate browser document exercises the public stage contract without app hooks.
    const stageBundle = await build({
      entryPoints: [fileURLToPath(new URL('../src/editor/stage.ts', import.meta.url))],
      bundle: true, format: 'esm', write: false, logLevel: 'silent',
    });
    const contractPage = await browser.newPage();
    try {
      const contract = await contractPage.evaluate(async source => {
        const url = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
        try {
          // The module URL is created at runtime to load the stage into this isolated document.
          const {ArtworkStage} = await import(url) as {ArtworkStage: typeof Stage};
          const scene = {
            width: 100, height: 100, viewBox: {minX: 0, minY: 0, width: 100, height: 100},
            preserveAspectRatio: 'xMidYMid meet', title: '', description: '',
            clipPaths: [{
              id: 'clip-0', sourceId: 'original-clip-id', units: 'userSpaceOnUse',
              display: true, transform: [1, 0, 0, 1, 0, 0], shapes: [],
            }],
            root: {
              id: 'node-0', sourceId: null, name: 'Root', kind: 'group', children: [],
              transform: [1, 0, 0, 1, 0, 0], opacity: 1, visible: true, locked: false, clipPath: 'clip-0',
              paint: {
                fill: '#000000', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
                strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
              },
            },
          } satisfies SvgScene;
          const hosts = [document.createElement('div'), document.createElement('div')];
          for (const host of hosts) {
            host.style.cssText = 'width:300px;height:200px';
            document.body.append(host);
          }
          const options = {
            onSelect: () => {}, onCameraChange: () => {}, onTransform: () => true,
            onSelectBone: () => {}, onCreateBone: () => true, onBoneTransform: () => true,
            points: { select: () => {}, begin: () => false, move: () => {}, end: () => {}, insert: () => {}, toggle: () => {} },
          };
          const stages = hosts.map(host => new ArtworkStage(host, options));
          try {
            for (const stage of stages) stage.setScene(scene);
            const ids = [...document.querySelectorAll('clipPath')].map(clip => clip.id);
            stages[0]!.select(['node-0']);
            const retained = hosts[0]!.innerHTML;
            let rejected = false;
            try {
              stages[0]!.setScene({...scene, root: {...scene.root, clipPath: 'clip-999'}});
            } catch (error) {
              rejected = error instanceof Error && /Unknown clip definition/.test(error.message);
            }
            const unchanged = retained === hosts[0]!.innerHTML;
            const sourceIdsAbsent = !hosts.some(host => host.innerHTML.includes('original-clip-id'));
            stages[0]!.setScene({...scene, clipPaths: [], root: {...scene.root, clipPath: null}});
            return {
              unique: ids.length === 4 && new Set(ids).size === 4,
              rejected, unchanged, sourceIdsAbsent,
              replacedCount: hosts[0]!.querySelectorAll('clipPath').length,
              otherStageCount: hosts[1]!.querySelectorAll('clipPath').length,
            };
          } finally {
            for (const stage of stages) stage.destroy();
            for (const host of hosts) host.remove();
          }
        } finally {
          URL.revokeObjectURL(url);
        }
      }, stageBundle.outputFiles[0]!.text);
      assert.deepEqual(contract, {
        unique: true, rejected: true, unchanged: true, sourceIdsAbsent: true, replacedCount: 1, otherStageCount: 2,
      }, 'Stage-owned clip IDs are instance-unique and replacement is transactional');
    } finally {
      await contractPage.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    try {
      await browser?.close();
    } finally {
      await server.close();
    }
  }
});
