import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, devices, firefox, webkit } from 'playwright';
import { DEVICE_CHECKS, startDeviceTestServer } from '../scripts/device-test.ts';

test('the device test page works, measures and sends its results', { timeout: 90000 }, async () => {
  const received: string[] = [], server = await startDeviceTestServer(0, '127.0.0.1', async results => { received.push(results); });
  const url = `http://127.0.0.1:${server.port}/`;
  try {
    for (const [name, engine, options] of [['Pixel', chromium, devices['Pixel 7']!], ['iPhone', webkit, devices['iPhone 14']!], ['desktop', firefox, { viewport: { width: 1000, height: 800 } }]] as const) {
      const browser = await engine.launch();
      try {
        const page = await (await browser.newContext(options)).newPage(), el = (id: string) => page.locator('#' + id);
        page.setDefaultTimeout(8000);
        const requests: string[] = []; page.on('request', request => { if (!request.url().startsWith('data:')) requests.push(request.url()); });
        await page.goto(url);
        await page.waitForFunction(() => document.querySelector('#motion')!.textContent);
        // Middle of the second button.
        const middle = async () => { const box = (await el('buttons').boundingBox())!; return [box.x + box.width * 160 / 320, box.y + box.height / 2] as const; };
        for (let i = 0; i < 2; i++) { const at = await middle(); if (name === 'desktop') await page.mouse.click(...at); else await page.touchscreen.tap(...at); }
        assert.equal(await el('clicks').textContent(), 'Button 1: 0 · Button 2: 2 · Button 3: 0', name);
        assert.equal(await el('presses').textContent(), 'Presses 2, releases 2', name);
        assert.equal(await page.locator('.check').count(), DEVICE_CHECKS.length);
        await page.locator('input[name="tap"][value="works"]').check();
        await page.locator('input[name="svg"][value="problem"]').check();
        await page.getByLabel('What happened: Both SVGs play').fill('<b>left one stops</b>');
        await page.reload();
        assert.equal(await el('progress').textContent(), `2 of ${DEVICE_CHECKS.length} answered`, `${name}: a reload keeps the answers`);
        await page.waitForFunction(() => document.querySelector('#motion')!.textContent);
        await el('measure').click();
        await page.waitForFunction(() => document.querySelector('#speed')!.textContent!.includes('frames per second'));
        await el('device').fill(name);
        await page.screenshot({ path: fileURLToPath(new URL(`../.proof/device-test-${name}.png`, import.meta.url)), fullPage: true });
        await el('send').click();
        await page.locator('#status', { hasText: 'Sent' }).waitFor();
        const result = JSON.parse(received.at(-1)!);
        assert.deepEqual([result.device, result.errors, result.answers.tap.answer, result.answers.svg], [name, [], 'works', { answer: 'problem', note: '<b>left one stops</b>' }]);
        assert.ok(result.measured.framesPerSecond > 0 && result.measured.drawMs > 0);
        assert.deepEqual(new Set(requests), new Set([url, `${url}results`]), `${name}: the page needs no other files`);
        // Without the server the results are shown for copying.
        await page.route('**/results', route => route.abort());
        await el('send').click();
        await el('output').waitFor();
        assert.equal(JSON.parse(await el('output').inputValue()).device, name);
      } finally { await browser.close(); }
    }
    const status = async (path: string, init?: RequestInit) => (await fetch(url + path, init)).status;
    assert.deepEqual([await status('package.json'), await status('../package.json'), await status('results'), await status('results', { method: 'POST', body: 'no' }), await status('results', { method: 'POST', body: `"${'x'.repeat(70_000)}"` })], [404, 404, 404, 400, 413]);
    assert.equal(received.length, 3);
  } finally { await server.close(); }
});
