import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { startPlayerServer } from '../scripts/player.ts';

type Pixel = [number, number, number, number];
// Artboard point → canvas pixel under centered contain fit (scene 320×240).
async function pixel(page: Page, x: number, y: number): Promise<Pixel> {
  return page.evaluate(({ x, y }) => {
    const canvas = document.querySelector('canvas')!;
    const s = Math.min(canvas.width / 320, canvas.height / 240);
    const px = Math.round((canvas.width - 320 * s) / 2 + x * s), py = Math.round((canvas.height - 240 * s) / 2 + y * s);
    return [...canvas.getContext('2d')!.getImageData(px, py, 1, 1).data] as Pixel;
  }, { x, y });
}
const run = (page: Page, script: string): Promise<unknown> => page.evaluate(`(() => { const p = example.player; ${script} })()`);
const log = (page: Page): Promise<string[]> => page.locator('#log li').allTextContents();
async function waitLog(page: Page, pattern: RegExp): Promise<void> {
  await page.waitForFunction(source => [...document.querySelectorAll('#log li')].some(li => new RegExp(source).test(li.textContent!)), pattern.source);
}

test('plain HTML and React examples exercise crossfade, override precedence, events, offscreen, reduced motion and teardown', { timeout: 90000 }, async () => {
  const server = await startPlayerServer();
  const origin = new URL(server.url).origin;
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/examples/html/');
    await page.waitForFunction(() => 'example' in window);
    assert.deepEqual((await log(page)).map(line => line.split(' ')[0]), ['play']);

    // Override precedence: a bone override replaces the clip value; clearing restores the animation.
    await run(page, 'p.pause(); p.seek(1);');
    await waitLog(page, /^pause/);
    assert.equal((await pixel(page, 200, 110))[3], 0, 'Bend clip at 1 s moves the forearm away');
    await run(page, "p.setBoneRotation('forearm', 0);");
    assert.equal((await pixel(page, 200, 110))[3], 255, 'override beats clip track');
    await run(page, "p.setBoneRotation('forearm', null);");
    assert.equal((await pixel(page, 200, 110))[3], 0, 'cleared override returns to the clip');
    assert.match(String(await run(page, "try { p.setBoneRotation('nope', 1); } catch (e) { return e.message; }")), /Unknown bone nope; available: upper, forearm/);

    // Crossfade starts exactly at the previous pose (no pop), then completes into the new clip.
    await run(page, "p.crossFade('Raise', { duration: 30 }); p.pause();");
    assert.equal(await run(page, 'return p.crossFading;'), true);
    assert.equal((await pixel(page, 200, 110))[3], 0, 'weight 0 still shows Bend at 1 s');
    await run(page, 'p.play();');
    await page.waitForFunction(() => {
      const { player } = (window as unknown as { example: { player: { time: number; crossFading: boolean } } }).example;
      return player.crossFading && player.time > 0;
    });
    assert.equal(await run(page, `
      p.pause();
      const canvas = document.querySelector('canvas'), before = canvas.toDataURL();
      p.crossFade('Raise', { duration: 0.6 });
      return canvas.toDataURL() === before;
    `), true, 'an interrupted fade starts at the displayed blend');
    await waitLog(page, /^crossFadeEnd clip-2/);
    assert.equal(await run(page, 'return p.crossFading;'), false);
    // Raise lifts the whole arm about the shoulder; the override still applies on top of the blend.
    await run(page, "p.pause(); p.seek(0); p.setBoneRotation('upper', 0);");
    assert.equal((await pixel(page, 200, 110))[3], 255, 'upper override beats the Raise track');
    await run(page, 'p.clearBoneOverrides();');
    assert.equal((await pixel(page, 200, 110))[3], 0);
    assert.equal((await pixel(page, 60 + 120 * Math.cos(0.5), 110 - 120 * Math.sin(0.5)))[3], 255, 'raised arm');

    // Loop and animationEnd events.
    await run(page, 'p.setSpeed(4); p.setLoop(true); p.play();');
    await waitLog(page, /^loop clip-2/);
    await page.locator('#once').click();
    await waitLog(page, /^animationEnd clip-2 2\.00/);
    assert.equal(await run(page, 'return p.playing;'), false);

    // Offscreen suspends the clock without changing the requested state.
    await run(page, 'p.setSpeed(1); p.setLoop(true); p.play();');
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForFunction(() => (window as unknown as { example: { player: { suspended: boolean } } }).example.player.suspended);
    const frozen = await run(page, 'return p.time;');
    await page.waitForTimeout(300);
    assert.equal(await run(page, 'return p.time;'), frozen);
    assert.equal(await run(page, 'return p.playing;'), true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForFunction(t => (window as unknown as { example: { player: { time: number } } }).example.player.time !== t, frozen);

    // Unsubscribed handlers stop receiving events; destroy stops, clears and refuses reuse.
    await run(page, 'example.unsubscribe.forEach(off => off());');
    const before = (await log(page)).length;
    await run(page, 'p.pause(); p.play(); p.pause();');
    assert.equal((await log(page)).length, before);
    await run(page, 'p.play();');
    await page.locator('#destroy').click();
    assert.equal(await run(page, 'return p.playing;'), false);
    assert.deepEqual(await pixel(page, 100, 110), [0, 0, 0, 0]);
    assert.match(String(await run(page, 'try { p.seek(0); } catch (e) { return e.message; }')), /destroyed/);
    assert.equal(errors.join('\n'), '');

    // Reduced motion: no autoplay; explicit play is still the application's choice.
    const reduced = await browser.newPage({ reducedMotion: 'reduce' });
    await reduced.goto(origin + '/examples/html/');
    await reduced.waitForFunction(() => 'example' in window);
    assert.equal(await run(reduced, 'return p.playing;'), false);
    assert.deepEqual(await log(reduced), []);
    assert.equal((await pixel(reduced, 100, 110))[3], 255, 'static first frame is drawn');
    await run(reduced, 'p.play();');
    await waitLog(reduced, /^play/);

    // React wrapper: live prop updates, poster fallback on error, destroy on unmount (StrictMode).
    const react = await browser.newPage();
    react.on('pageerror', (error: Error) => { errors.push(error.message); });
    await react.goto(origin + '/examples/react/');
    await react.waitForFunction(() => (window as unknown as { reactExample: { player: unknown } }).reactExample.player !== null);
    const live = (script: string) => react.evaluate(`(() => { const p = reactExample.player; ${script} })()`);
    assert.equal(await live('return p.clip;'), 'clip-1');
    await react.locator('#errors li').filter({ hasText: 'HTTP 404' }).waitFor();
    assert.equal(await react.locator('.broken img').isVisible(), true, 'poster shown for failed load');
    assert.equal(await react.locator('img').count(), 1, 'loaded player hides its poster');
    await react.locator('#clip').click();
    await react.waitForFunction(() => (window as unknown as { reactExample: { player: { clip: string } } }).reactExample.player.clip === 'clip-2');
    await react.locator('#unmount').click();
    await react.waitForFunction(() => { try { (window as unknown as { reactExample: { player: { seek(t: number): void } } }).reactExample.player.seek(0); return false; } catch { return true; } });
    assert.equal(await live('return p.playing;'), false);
    await react.screenshot({ path: '.proof/player-react.png' });
    assert.equal(errors.join('\n'), '');

    // Exercise a single React commit that replaces both the source and all live props.
    const bundle = await build({
      bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
      stdin: { resolveDir: process.cwd(), contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { RigleafPlayer } from '@rigleaf/player/react';
        const root = createRoot(document.body.appendChild(document.createElement('div')));
        window.swap = second => {
          const { promise, resolve, reject } = Promise.withResolvers();
          root.render(createElement(RigleafPlayer, {
            src: '/.proof/arm.rigleaf.json?' + second, autoplay: false,
            poster: '/.proof/arm-poster.svg', label: 'Swap test',
            clip: second ? 'Raise' : 'Bend', loop: !second,
            speed: second ? 2 : 1, fit: second ? 'cover' : 'contain',
            onError: reject,
            onLoad: p => resolve([p.clip, p.loop, p.speed, p.fit])
          }));
          return promise;
        };
      ` },
    });
    await react.addScriptTag({ content: bundle.outputFiles[0]!.text });
    assert.deepEqual(await react.evaluate('swap(false)'), ['clip-1', true, 1, 'contain']);
    await react.locator('canvas[aria-label="Swap test"]').waitFor({ state: 'visible' });
    assert.deepEqual(await react.evaluate('swap(true)'), ['clip-2', false, 2, 'cover']);
    assert.deepEqual(errors, []);

    const reducedReact = await browser.newPage({ reducedMotion: 'reduce' });
    await reducedReact.goto(origin + '/examples/react/');
    await reducedReact.waitForFunction(() => Boolean((window as unknown as { reactExample?: { player: unknown } }).reactExample?.player));
    const reactState = () => reducedReact.evaluate(`(() => {
      const p = reactExample.player;
      return { clip: p.clip, playing: p.playing, time: p.time };
    })()`);
    assert.deepEqual(await reactState(), { clip: 'clip-1', playing: false, time: 0 });
    await reducedReact.locator('#clip').click();
    await reducedReact.waitForFunction('reactExample.player.clip === "clip-2"');
    assert.deepEqual(await reactState(), { clip: 'clip-2', playing: false, time: 0 });
  } finally {
    await browser?.close();
    await server.close();
  }
});
