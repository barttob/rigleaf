import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { armProject } from '../scripts/arm-asset.ts';
import { startEditorServer } from '../scripts/editor.ts';
import { startPlayerServer } from '../scripts/player.ts';
import { encodeProject } from '../src/project/codec.ts';
import { decodeRuntimeAsset } from '../src/runtime/asset.ts';

async function download(page: Page, selector: string, path: string, name: RegExp): Promise<string> {
  const pending = page.waitForEvent('download');
  await page.locator(selector).click();
  const result = await pending;
  assert.match(result.suggestedFilename(), name);
  await result.saveAs(path);
  return readFile(path, 'utf8');
}

test('export distinguishes sanitized clip names and opens the warned deformation in Animate', async () => {
  const editor = await startEditorServer(), browser = await chromium.launch();
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(6000); await page.goto(editor.url);
    const project = armProject(), board = project.artboards[0]!;
    const clips = board.document.clips.map((clip,i) => ({...clip,name:i ? 'Take:1' : 'Take/1',
      tracks:i ? clip.tracks : clip.tracks.map(track => track.property === 'rotation'
        ? {...track,keys:[{time:0,value:0},{time:1,value:Math.PI*0.97}]} : track)}));
    const text = encodeProject({...project,artboards:[{...board,document:{...board.document,clips}}]});
    await page.locator('#project-file').setInputFiles({name:'fold.rigleaf.json',mimeType:'application/json',buffer:Buffer.from(text)});
    await page.locator('#status').filter({hasText:'Opened'}).waitFor();
    await page.locator('#export-open').click();
    const issue = page.locator('#export-warnings button').first(); await issue.waitFor();
    assert.match(await page.locator('#export-warnings').innerText(),/Take\/1/);
    await page.locator('input[name="export-format"][value="svg"]').check();
    const names = new Set<string>();
    for (const index of [1,0]) {
      await page.locator('#export-clip').selectOption({index});
      for (const id of ['export-download','export-poster']) {
        const download = page.waitForEvent('download'); await page.locator('#'+id).click(); names.add((await download).suggestedFilename());
      }
    }
    assert.equal(names.size,4);
    await page.locator('#export-advanced summary').click();
    const settings = {width:'640',start:'0.25',end:'0.75','poster-time':'1'};
    for (const [id,value] of Object.entries(settings)) {
      const field = page.locator('#export-'+id);
      await field.fill(value); await field.press('Tab');
    }
    await page.locator('#export-warnings').filter({hasText:'Poster deformation'}).waitFor();
    await page.locator('#close-export').click();
    await page.locator('#export-open').click();
    await page.locator('#export-clip').selectOption({index:0});
    for (const [id,value] of Object.entries(settings)) assert.equal(await page.locator('#export-'+id).inputValue(),value);
    await page.locator('#export-clip').selectOption({index:1});
    assert.equal(await page.locator('#export-start').inputValue(),'0');
    await page.locator('#export-clip').selectOption({index:0});
    await page.locator('#export-reset').click();
    assert.equal(await page.locator('#export-start').inputValue(),'0');
    const poster = page.locator('#export-poster-time'), set = async (id: string,value: string) => {
      await page.locator('#export-'+id).fill(value); await page.locator('#export-'+id).press('Tab');
    };
    assert.equal(await poster.inputValue(),'0');
    await set('start','0.5'); await set('end','0.9');
    assert.equal(await poster.inputValue(),'0.5','the poster starts with the exported range');
    await set('poster-time','0.7'); await set('start','0.6');
    assert.equal(await poster.inputValue(),'0.7','a chosen time inside the range is kept');
    await set('start','0.8');
    assert.equal(await poster.inputValue(),'0.8','a chosen time outside the new range is replaced');
    await page.locator('#export-reset').click();
    await page.locator('#export-warnings').filter({hasText:'Animation deformation'}).waitFor();
    await issue.click(); await page.locator('#deformation-warning').waitFor();
    const culprit = page.locator('#deformation-warning button').first(), layer = await culprit.textContent();
    await page.locator('#hierarchy .tree-row').first().click(); await culprit.click();
    assert.equal(await page.locator('#status').textContent(),'Selected '+layer);
    await page.setViewportSize({width:720,height:600});
    await page.locator('#toggle-inspector').click();
    const warning = (await page.locator('#deformation-warning').boundingBox())!;
    assert.ok(warning.y + warning.height <= (await page.locator('#stage-host').boundingBox())!.y);
    await page.screenshot({path:'.proof/compact-warning.png'});
    assert.equal(await page.locator('#timeline-clip-name').inputValue(),'Take/1');
    assert.ok(Number(await page.locator('#timeline-frame').inputValue()) > 0);
  } finally { await browser.close(); await editor.close(); }
});

test('export the reopened acceptance project from the UI; JSON and SVG play independently and the poster works without animation', { timeout: 90000 }, async () => {
  const editor = await startEditorServer(), player = await startPlayerServer();
  const directory = await mkdtemp(join(tmpdir(), 'rigleaf-export-'));
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = []; page.on('pageerror', error => { errors.push(error.message); });
    await page.goto(editor.url);
    assert.equal(await page.locator('#export-open').isDisabled(), true);
    const projectPath = join(directory, 'arm.rigleaf.json');
    const project = armProject(), board = project.artboards[0]!, scene = board.document.scene;
    // The second artboard has no green marker; its second clip raises the arm instead of bending it.
    const children = scene.root.children.map(node => node.id === 'node-3' ? { ...node, visible: false } : node);
    const second = { ...board, id: 'artboard-2', name: 'Unmarked', document: { ...board.document,
      scene: { ...scene, root: { ...scene.root, children } },
      clips: board.document.clips.map(clip => clip.id === 'clip-1' ? { ...clip, name: 'Bend #2' } : clip),
    } };
    await writeFile(projectPath, encodeProject({ ...project, nextArtboard: 3, artboards: [board, second] }));
    await page.locator('#project-file').setInputFiles(projectPath);
    await page.locator('#status').filter({ hasText: 'Opened arm.rigleaf.json' }).waitFor();
    await page.locator('#timeline-events summary').click();
    for (const [frame, name] of [['0', 'Begin'], ['30', 'Contact'], ['60', 'End']] as const) {
      await page.locator('#timeline-frame').fill(frame); await page.locator('#timeline-frame').press('Tab');
      await page.locator('#timeline-event-name').fill(name);
      await page.locator('#timeline-event-add').click();
    }
    await page.locator('#timeline-event-list').selectOption({ label: '1 s · Contact' });
    assert.equal(await page.locator('#timeline-frame').inputValue(), '30');
    await page.locator('#timeline-event-remove').click();
    assert.equal(await page.locator('#timeline-event-list option').count(), 3);
    await page.locator('#undo').click();
    assert.equal(await page.locator('#timeline-event-list option').count(), 4);
    await page.locator('#artboard-list').selectOption('artboard-2');
    await page.locator('#timeline-clip').selectOption('clip-2');
    const before = await download(page, '#save-project', join(directory, 'before.rigleaf.json'), /\.rigleaf\.json$/);
    await page.locator('#project-file').setInputFiles(join(directory, 'before.rigleaf.json'));
    await page.locator('#status').filter({ hasText: 'Opened before.rigleaf.json' }).waitFor();

    // Interactive JSON (default format).
    await page.locator('#export-open').click();
    await page.locator('#export-dialog[open]').waitFor();
    await page.locator('#export-summary dd').filter({ hasText: /gzip/ }).waitFor();
    assert.match(await page.locator('#export-explain').textContent() ?? '', /Interactive playback/);
    const json = await download(page, '#export-download', join(directory, 'arm.json'), /^Weighted arm\.rigleaf-runtime\.json$/);
    const asset = decodeRuntimeAsset(json);
    assert.equal(asset.version, 2);
    assert.deepEqual(asset.artboards[0]!.clips.map(c => c.name), ['Bend', 'Raise']);
    assert.deepEqual(asset.artboards[0]!.clips[0]!.events, [{ time: 0, name: 'Begin' }, { time: 1, name: 'Contact' }, { time: 2, name: 'End' }]);
    assert.doesNotMatch(json, /originalSource|"editor"/);
    const snippet = await page.locator('#export-snippet').textContent();
    assert.ok(snippet);

    // Animated SVG with explicit range/framing/timing/quality options.
    await page.locator('input[name="export-format"][value="svg"]').check();
    assert.match(await page.locator('#export-explain').textContent() ?? '', /Baked motion/);
    assert.equal(await page.locator('#export-clip').inputValue(), 'clip-2');
    await page.locator('#export-advanced > summary').click();
    await page.locator('#export-clip').selectOption('clip-1');
    await page.locator('#export-fps').selectOption('60');
    await page.locator('#export-playback').selectOption('once');
    await page.locator('#export-quality').selectOption('3');
    for (const [id, value] of [['export-width', '640'], ['export-height', '480'], ['export-poster-time', '1']] as const) {
      await page.locator('#' + id).fill(value); await page.locator('#' + id).press('Tab');
    }
    // Invalid input is reported and blocks download.
    const posterTime = page.locator('#export-poster-time');
    for (const value of ['', '-1', '3']) {
      await posterTime.fill(value); await posterTime.press('Tab');
      await page.locator('#export-error').filter({ hasText: 'Poster time must be between 0 and 2 s' }).waitFor();
      assert.equal(await page.locator('#export-download').isDisabled(), true);
      assert.equal(await page.locator('#export-poster').isDisabled(), true);
    }
    await posterTime.fill('1'); await posterTime.press('Tab');
    await page.locator('#export-viewbox').fill('0 0 nope'); await page.locator('#export-viewbox').press('Tab');
    await page.locator('#export-error').filter({ hasText: 'viewBox needs four numbers' }).waitFor();
    assert.equal(await page.locator('#export-download').isDisabled(), true);
    await page.locator('#export-viewbox').fill('0 0 320 240'); await page.locator('#export-viewbox').press('Tab');
    await page.locator('#export-summary dd').filter({ hasText: /121 at 60\/s/ }).waitFor();
    const deviation = Number(/([\d.]+) artboard units/.exec(await page.locator('#export-summary').textContent() ?? '')![1]);
    assert.ok(deviation > 0 && deviation < 0.1, `fidelity ${deviation}`);
    const picture = await page.locator('#export-snippet').textContent();
    assert.ok(picture);
    await page.locator('#export-dialog').screenshot({ path: '.proof/editor-export.png' });
    const svg = await download(page, '#export-download', join(directory, 'arm.svg'), /^Weighted arm-Unmarked-Bend #2\.svg$/);
    const poster = await download(page, '#export-poster', join(directory, 'poster.svg'), /^Weighted arm-Unmarked-Bend #2-poster\.svg$/);
    await page.locator('#close-export').click(); await page.locator('#export-open').click();
    assert.equal(await page.locator('#export-clip').inputValue(),'clip-1');
    assert.equal(await page.locator('#export-width').inputValue(),'640');
    // Adaptive sampling: compared against fixed rate in the window, smaller output within tolerance.
    await page.locator('#export-sampling').selectOption('adaptive');
    await page.locator('#export-tolerance').fill('0.1'); await page.locator('#export-tolerance').press('Tab');
    await page.locator('#export-summary dd').filter({ hasText: /fixed rate would use 121 at 60\/s/ }).waitFor();
    const comparison = await page.locator('#export-summary').textContent() ?? '';
    assert.match(comparison, /Versus fixed rate.*\(-\d+%\)/);
    assert.ok(Number(/([\d.]+) artboard units/.exec(comparison)![1]) <= 0.1);
    const optimized = await download(page, '#export-download', join(directory, 'arm-adaptive.svg'), /^Weighted arm-Unmarked-Bend #2\.svg$/);
    assert.ok(optimized.length < svg.length);
    const adaptiveKeys = /<animate attributeName="d"[^>]*keyTimes="([^"]*)"/.exec(optimized)![1]!.split(';');
    assert.ok(adaptiveKeys.length < 121 && adaptiveKeys[0] === '0' && adaptiveKeys.at(-1) === '1');
    await page.locator('#export-dialog').screenshot({ path: '.proof/editor-export-adaptive.png' });
    await page.locator('#export-tolerance').fill('0.00000000001'); await page.locator('#export-tolerance').press('Tab');
    await page.locator('#export-error').filter({ hasText: 'SVG tolerance could not be met' }).waitFor();
    assert.equal(await page.locator('#export-download').isDisabled(), true);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="640" height="480" viewBox="0 0 320 240" style="max-width:100%;height:auto;aspect-ratio:640\/480">/);
    assert.match(svg, /fill="freeze"/);
    assert.equal(/<animate attributeName="d"[^>]*keyTimes="([^"]*)"/.exec(svg)![1]!.split(';').length, 121);
    assert.doesNotMatch(poster, /<animate/);
    await page.locator('#close-export').click();

    // Exporting never changed the project.
    const after = await download(page, '#save-project', join(directory, 'after.rigleaf.json'), /\.rigleaf\.json$/);
    assert.equal(after, before);
    assert.equal(errors.join('\n'), '');
    await page.locator('#timeline-clip').selectOption('clip-1');
    await page.locator('#timeline-clip').selectOption('clip-2');
    await page.locator('#export-open').click();
    assert.equal(await page.locator('#export-clip').inputValue(),'clip-2');
    await page.locator('#close-export').click();

    // JSON plays in the standalone player page, outside the editor.
    const origin = new URL(player.url).origin;
    const embed = await browser.newPage();
    embed.on('pageerror', error => errors.push(error.message));
    await embed.route(`${origin}/embed.html`, route => route.fulfill({ contentType: 'text/html', body: snippet }));
    await embed.route(`${origin}/rigleaf-player/**`, route => route.continue({
      url: route.request().url().replace('/rigleaf-player/', '/packages/player/dist/'),
    }));
    await embed.route(`${origin}/Weighted%20arm.rigleaf-runtime.json`, route => route.fulfill({ contentType: 'application/json', body: json }));
    await embed.goto(`${origin}/embed.html`);
    await embed.waitForFunction(() => {
      const canvas = document.querySelector('canvas')!;
      const context = canvas.getContext('2d')!;
      return context.getImageData(100, 87, 1, 1).data[3] === 255 && context.getImageData(30, 30, 1, 1).data[3] === 0;
    });
    const playerPage = await browser.newPage();
    await playerPage.route(`${origin}/exported.rigleaf.json`, route => route.fulfill({ contentType: 'application/json', body: json }));
    await playerPage.goto(`${player.url}?src=/exported.rigleaf.json`);
    await playerPage.locator('#status').filter({ hasText: 'Weighted arm' }).waitFor();
    const t0 = await playerPage.evaluate(() => (globalThis as unknown as { rigleafPlayer(): { time: number } }).rigleafPlayer().time);
    await playerPage.waitForFunction(t => (globalThis as unknown as { rigleafPlayer(): { time: number } }).rigleafPlayer().time > t + 0.2, t0);
    const markers = await playerPage.evaluate(`(() => {
      const p = rigleafPlayer(), delivered = [];
      p.pause();
      const off = p.on('clipEvent', e => delivered.push([e.clip, e.time, e.name]));
      p.seek(1.5);
      return new Promise(resolve => {
        p.on('animationEnd', () => {
          p.seek(1.9); p.setLoop(true); p.play();
        });
        const stop = p.on('loop', () => { p.pause(); stop(); off(); resolve(delivered); });
        p.setSpeed(5);
        p.play('Bend', { loop: false });
      });
    })()`);
    assert.deepEqual(markers, [
      ['clip-1', 0, 'Begin'], ['clip-1', 1, 'Contact'], ['clip-1', 2, 'End'],
      ['clip-1', 2, 'End'], ['clip-1', 0, 'Begin'],
    ]);
    assert.deepEqual(errors, []);

    // SVG animates natively with JavaScript disabled; the poster renders a static frame.
    const svgPage = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 700, height: 520 } });
    const requests: string[] = []; svgPage.on('request', request => requests.push(request.url()));
    await svgPage.route('http://rigleaf.test/*', route => route.fulfill({ contentType: 'image/svg+xml', body: route.request().url().endsWith('poster.svg') ? poster : svg }));
    await svgPage.goto('http://rigleaf.test/arm.svg');
    const arm = svgPage.locator('svg > g > g path').first();
    const first = await arm.boundingBox();
    await svgPage.waitForTimeout(600);
    assert.notDeepEqual(await arm.boundingBox(), first, 'baked SVG deforms without JavaScript');
    await svgPage.goto('http://rigleaf.test/poster.svg');
    const still = await svgPage.locator('svg > g > g path').first().boundingBox();
    await svgPage.waitForTimeout(400);
    assert.deepEqual(await svgPage.locator('svg > g > g path').first().boundingBox(), still, 'poster is static');
    assert.ok(still && still.height > 50, 'poster shows the bent arm at 1 s');
    assert.deepEqual(requests, ['http://rigleaf.test/arm.svg', 'http://rigleaf.test/poster.svg']);

    // Reduced-motion example: <picture> swaps in the exported poster.
    for (const [motion, expected] of [['no-preference', 'arm-bend.svg'], ['reduce', 'arm-poster.svg']] as const) {
      const example = await browser.newPage({ reducedMotion: motion });
      await example.route(`${origin}/.proof/arm-bend.svg`, route => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
      await example.route(`${origin}/.proof/arm-poster.svg`, route => route.fulfill({ contentType: 'image/svg+xml', body: poster }));
      await example.goto(`${origin}/examples/svg/`);
      await example.waitForFunction(() => (document.getElementById('arm') as HTMLImageElement).complete);
      const state = await example.evaluate(() => { const img = document.getElementById('arm') as HTMLImageElement; return { src: img.currentSrc, width: img.naturalWidth }; });
      assert.ok(state.src.endsWith(expected), `${motion}: ${state.src}`);
      assert.equal(state.width, 640);

      // Exercise the generated markup itself, including spaces and a literal # in both filenames.
      const base = 'Weighted%20arm-Unmarked-Bend%20%232';
      await example.route(`${origin}/picture.html`, route => route.fulfill({ contentType: 'text/html', body: picture }));
      await example.route(`${origin}/${base}.svg`, route => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
      await example.route(`${origin}/${base}-poster.svg`, route => route.fulfill({ contentType: 'image/svg+xml', body: poster }));
      await example.goto(`${origin}/picture.html`);
      const image = await example.evaluate(() => {
        const img = document.querySelector('img')!;
        return { src: img.currentSrc, width: img.naturalWidth };
      });
      assert.equal(image.src, `${origin}/${base}${motion === 'reduce' ? '-poster' : ''}.svg`);
      assert.equal(image.width, 640);
    }
  } finally {
    await browser?.close();
    await editor.close(); await player.close();
    await rm(directory, { recursive: true, force: true });
  }
});
