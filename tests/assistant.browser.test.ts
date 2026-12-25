import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import type { AssistantCommands } from '../scripts/assistant.ts';
import { startEditorServer } from '../scripts/editor.ts';

const CLI = fileURLToPath(new URL('assistant-cli.ts', import.meta.url)), ART = fileURLToPath(new URL('../fixtures/weighted-arm.svg', import.meta.url));
const block = (prose: string, ...changes: readonly string[]): string => `${prose}\n\n\`\`\`json\n[\n${changes.join('\n')}\n]\n\`\`\`\n`;
async function standIn(replies: readonly string[], signedIn: readonly string[] = ['claude', 'chatgpt']): Promise<{ folder: string; commands: AssistantCommands }> {
  const folder = await mkdtemp(join(tmpdir(), 'rigleaf-assistant-test-'));
  await Promise.all([...replies.map((reply, i) => writeFile(join(folder, `reply-${i + 1}.txt`), reply)), ...signedIn.map(name => writeFile(join(folder, `${name}-signed-in`), ''))]);
  return { folder, commands: { claude: [process.execPath, CLI, 'claude', folder], chatgpt: [process.execPath, CLI, 'chatgpt', folder] } };
}
async function withEditor(replies: readonly string[], signedIn: readonly string[] | undefined, run: (page: Page, folder: string, url: string) => Promise<void>): Promise<void> {
  const { folder, commands } = await standIn(replies, signedIn), server = await startEditorServer(0, commands), browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }), errors: string[] = [];
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url);
    await run(page, folder, server.url);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); await rm(folder, { recursive: true, force: true, maxRetries: 5 }); }
}
async function ask(page: Page, text: string): Promise<void> {
  await page.locator('#assistant-prompt').fill(text);
  await page.locator('#assistant-prompt').press('Enter');
}
/** The text in the send button tells when an answer has ended. */
const idle = (page: Page): Promise<unknown> => page.locator('#assistant-send', { hasText: 'Send' }).waitFor();
const stageFill = (page: Page): Promise<string[]> => page.locator('#stage-host svg [fill]').evaluateAll(items => [...new Set(items.map(item => item.getAttribute('fill')!.toLowerCase()))]);

test('sign in, upload, ask, preview, choose, apply and undo', { timeout: 120_000 }, async () => {
  const source = await readFile(ART, 'utf8'), id = /<(?:path|rect)[^>]*\bid="([^"]+)"/.exec(source)![1]!;
  const clip = (name: string, turn: number): string => `{"do":"clip","name":"${name}","duration":1,"layers":{"${id}":{"rotate":[[0,0],[0.5,${turn}],[1,0]]}}}`;
  await withEditor([
    block('Recolored it and added a wobble.', `{"do":"style","layers":["${id}"],"fill":"#1188ff"},`, '~700\n', `${clip('Wobble', 10)},`, '{"do":"style","layers":["nose"],"fill":"red"}'),
    block('That layer has another name.', '{"do":"add","name":"dot","svg":"<circle cx=\'20\' cy=\'20\' r=\'9\' fill=\'#aa00cc\'/>"}'),
    'FAIL You have hit your usage limit.',
  ], ['chatgpt'], async (page, folder) => {
    await page.locator('#assistant-open').click();
    const account = page.locator('#assistant-account-text'), rows = page.locator('#assistant-change-list > li');

    // Signing in: the page's code goes to the program that is waiting for it.
    await account.getByText('Sign in to use Claude').waitFor();
    await page.locator('#assistant-login').click();
    await page.locator('#assistant-link').waitFor();
    assert.equal(await page.locator('#assistant-link').getAttribute('href'), 'https://sign-in.example/authorize?state=1');
    await page.locator('#assistant-code').fill('right-code');
    await page.locator('#assistant-code-send').click();
    await account.getByText('Signed in to Claude').waitFor();

    // Artwork can be brought in from the same window.
    await page.locator('#assistant-file').setInputFiles(ART);
    await page.locator('#assistant-empty').waitFor({ state: 'hidden' });

    // The first change shows while the answer is still being written.
    await ask(page, 'Make it blue and wobbly');
    await rows.nth(0).waitFor();
    assert.equal(await page.locator('#assistant-send').textContent(), 'Stop');
    assert.equal(await page.locator('#assistant-apply').isDisabled(), true);
    // The refused change is corrected without being asked for.
    await rows.nth(2).getByText('Add dot').waitFor();
    await idle(page);
    assert.deepEqual(await rows.locator('label span').allTextContents(), [`Style ${id}: fill #1188ff`, 'Clip “Wobble”', 'Add dot']);
    assert.equal(await page.locator('.assistant-changes .is-error').count(), 0);

    const read = async (number: number) => JSON.parse(await readFile(join(folder, `request-${number}.json`), 'utf8')) as { args: string[]; input: string; system: string };
    const first = await read(1), message = JSON.parse(first.input).message.content as { type: string; text?: string }[];
    assert.ok(message.filter(part => part.type === 'image').length >= 1);
    assert.match(message.at(-1)!.text!, /<request>\nMake it blue and wobbly\n/);
    assert.match(first.system, /# Rig recipe[\s\S]*# Animation recipe/);
    assert.ok(!first.system.includes('npm run ai'));
    assert.match((await read(2)).input, /Unknown layer/);

    // The preview plays the new clip and can be paused, scrubbed and compared.
    assert.equal(await page.locator('#assistant-clip option:checked').textContent(), 'Wobble');
    const time = page.locator('#assistant-time'), before = await time.textContent();
    await page.waitForFunction(old => document.querySelector('#assistant-time')!.textContent !== old, before);
    await page.locator('#assistant-seek').fill('0.5');
    assert.equal(await time.textContent(), '0.50 s');
    assert.equal(await page.locator('#assistant-play').textContent(), 'Play');
    const dot = (): Promise<boolean> => page.locator('#assistant-canvas').evaluate((canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < data.length; i += 4) if (data[i] === 0xaa && data[i + 1] === 0 && data[i + 2] === 0xcc) return true;
      return false;
    });
    assert.equal(await dot(), true);
    await page.waitForTimeout(300); // the Play button fades to its paused color
    await page.screenshot({ path: '.proof/assistant.png' });
    await page.locator('#assistant-original').check();
    await page.waitForFunction(() => (document.querySelector('#assistant-clip') as HTMLSelectElement).options.length === 1);
    assert.equal(await dot(), false);
    await page.locator('#assistant-original').uncheck();

    // A change that is switched off is not applied; the document is untouched until then.
    assert.ok(!(await stageFill(page)).includes('#1188ff'));
    await rows.nth(2).locator('input').uncheck();
    await page.locator('#assistant-apply').click();
    await page.locator('#assistant-log').getByText('Applied to the artboard').waitFor();
    assert.equal(await page.locator('#assistant-changes').isHidden(), true);
    const applied = await stageFill(page);
    assert.ok(applied.includes('#1188ff') && !applied.includes('#aa00cc'), applied.join());

    // A failed request says why and gives the text back.
    await ask(page, 'And now?');
    await page.locator('#assistant-log').getByText('You have hit your usage limit.').waitFor();
    assert.equal(await page.locator('#assistant-prompt').inputValue(), 'And now?');

    await page.keyboard.press('Escape');
    await page.locator('#assistant-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#timeline-clip option:checked').textContent(), 'Wobble');
    await page.locator('#undo').click();
    assert.ok(!(await stageFill(page)).includes('#1188ff'));
    await page.locator('#redo').click();
    assert.ok((await stageFill(page)).includes('#1188ff'));

    // The applied result is autosaved like any other edit.
    await page.locator('#autosave-status[data-state="saved"]').waitFor();
    await page.reload();
    await page.locator('#status', { hasText: 'Recovered' }).waitFor();
    assert.ok((await stageFill(page)).includes('#1188ff'));
  });
});

test('in a narrow window the title bar stays, and an answer brings its changes into view unless the next message is begun', { timeout: 60_000 }, async () => {
  const add = (name: string): string => block('Added it.', '~700', `{"do":"add","name":"${name}","svg":"<circle cx='20' cy='20' r='9' fill='#aa00cc'/>"}`);
  await withEditor([add('one'), add('two'), 'Only words.'], undefined, async page => {
    await page.locator('#svg-file').setInputFiles(ART);
    await page.locator('#stage-host svg').first().waitFor();
    await page.locator('#assistant-open').click();
    await page.locator('#assistant-account-text').getByText('Signed in to Claude').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    const dialog = page.locator('#assistant-dialog'), rows = page.locator('#assistant-change-list > li');
    const scrolled = (): Promise<number> => dialog.evaluate(item => item.scrollTop);
    /** Whether something can really be clicked: in view and not covered. */
    const reachable = (id: string): Promise<boolean> => page.locator(id).evaluate(item => {
      const box = item.getBoundingClientRect(), hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return hit !== null && item.contains(hit);
    });
    assert.equal(await reachable('#assistant-apply'), false);
    await ask(page, 'Add a dot');
    await rows.nth(0).waitFor(); await idle(page);
    await page.waitForTimeout(800);
    assert.equal(await reachable('#assistant-apply'), true);
    assert.equal(await reachable('#assistant-close'), true, 'The title bar stays while the window scrolls');
    await page.screenshot({ path: '.proof/assistant-narrow.png' });

    await dialog.evaluate(item => { item.scrollTop = 0; });
    await ask(page, 'Another one');
    await page.locator('#assistant-send', { hasText: 'Stop' }).waitFor();
    await page.locator('#assistant-prompt').fill('And then');
    await rows.nth(1).waitFor(); await idle(page);
    await page.waitForTimeout(800);
    assert.equal(await scrolled(), 0);

    await ask(page, 'Just a question');
    await page.locator('#assistant-log').getByText('Only words.').waitFor(); await idle(page);
    await page.waitForTimeout(800);
    assert.equal(await scrolled(), 0, 'An answer without changes stays in view');
  });
});

test('ChatGPT answers too, Escape stops an answer before it closes the window, and other artwork starts a new chat', { timeout: 90_000 }, async () => {
  // Nothing in the artwork has the first answer's color, so that change is refused and asked for again.
  await withEditor([block('All green.', '{"do":"recolor","from":"#010203","to":"#22aa55"}'), 'What color do you want?', 'Starting…\n~60000\nnever'], undefined, async (page, folder) => {
    await page.locator('#svg-file').setInputFiles(ART);
    await page.locator('#stage-host svg').first().waitFor();
    await page.locator('#assistant-open').click();
    await page.locator('.assistant-providers label', { hasText: 'ChatGPT' }).click();
    await page.locator('#assistant-account-text', { hasText: 'Signed in to ChatGPT' }).waitFor();
    await page.locator('#assistant-model').fill('gpt-test');
    await ask(page, 'Make it green');
    await page.locator('#assistant-log').getByText('What color do you want?').waitFor();
    await idle(page);
    const { args, input } = JSON.parse(await readFile(join(folder, 'request-1.json'), 'utf8')) as { args: string[]; input: string };
    assert.ok(args.includes('gpt-test') && args.includes('read-only') && args.includes('picture-1.png'));
    assert.match(input, /^# Rigleaf assistant[\s\S]*Make it green/);

    await page.locator('.assistant-providers label', { hasText: 'Claude' }).click();
    await page.locator('#assistant-account-text', { hasText: 'Signed in to Claude' }).waitFor();
    await ask(page, 'Something slow');
    await page.locator('#assistant-log').getByText('Starting…').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#assistant-log').getByText('Stopped.').waitFor();
    assert.equal(await page.locator('#assistant-dialog').isVisible(), true);
    await idle(page);

    await page.locator('#assistant-file').setInputFiles(ART);
    await page.waitForFunction(() => document.querySelector('#assistant-log')!.childElementCount === 0);
  });
});

test('a new clip plays from its start after a play-once clip has ended', { timeout: 60_000 }, async () => {
  const clip = (name: string, duration: number, loop: boolean): string => block(`${name}.`, `{"do":"clip","name":"${name}","duration":${duration},"loop":${loop},"layers":{"hand":{"rotate":[[0,0],[${duration / 2},20],[${duration},0]]}}}`);
  await withEditor([clip('Once', 0.3, false), clip('Forever', 30, true), clip('Once', 0.5, false)], undefined, async page => {
    await page.locator('#svg-file').setInputFiles(ART);
    await page.locator('#stage-host svg').first().waitFor();
    await page.locator('#assistant-open').click();
    await page.locator('#assistant-account-text[data-state="ready"]').waitFor();
    const play = page.locator('#assistant-play'), time = page.locator('#assistant-time');
    await ask(page, 'Once');
    await time.getByText('0.30 s').waitFor();
    await play.getByText('Play').waitFor();
    await play.click();
    await play.getByText('Pause').waitFor();
    await time.getByText('0.30 s').waitFor();
    await idle(page);
    await ask(page, 'Forever');
    await page.locator('#assistant-clip option:checked', { hasText: 'Forever' }).waitFor({ state: 'attached' });
    await play.getByText('Pause').waitFor();
    await page.waitForFunction(() => { const now = parseFloat(document.querySelector('#assistant-time')!.textContent!); return now > 0.5 && now < 10; });
    // Another version of a pending clip takes its place in the list.
    await idle(page);
    await ask(page, 'Once again');
    await time.getByText('0.50 s').waitFor();
    assert.deepEqual(await page.locator('#assistant-change-list > li label span').allTextContents(), ['Clip “Forever”', 'Clip “Once”']);
  });
});

test('only the local editor page can reach the accounts', { timeout: 60_000 }, async () => {
  const { folder, commands } = await standIn(['Hello']), server = await startEditorServer(0, commands), { host, port } = new URL(server.url);
  const send = (action: string, headers: Record<string, string>, body?: string): Promise<number> => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: `/api/assistant/${action}`, method: body === undefined ? 'GET' : 'POST', headers }, response => { response.resume(); resolve(response.statusCode!); }).on('error', reject).end(body);
  });
  const json = { 'content-type': 'application/json' }, run = (extra: object): string => JSON.stringify({ provider: 'claude', model: null, prompt: 'Hi', images: [], ...extra });
  try {
    assert.equal(await send('status', { host }), 200);
    assert.equal(await send('status', { host: `rebound.example:${port}` }), 403);
    assert.equal(await send('run', { host, ...json, origin: 'https://other.example' }, run({})), 403);
    assert.equal(await send('run', { host, ...json, 'sec-fetch-site': 'cross-site' }, run({})), 403);
    assert.equal(await send('run', { host, 'content-type': 'text/plain' }, run({})), 415);
    for (const bad of [{ model: '--dangerous' }, { model: 'a" & calc' }, { provider: 'other' }, { images: ['../x'] }, { prompt: '' }]) assert.equal(await send('run', { host, ...json }, run(bad)), 400);
    assert.equal(await send('login-code', { host, ...json }, JSON.stringify({ provider: 'claude', code: 'x' })), 409);
    assert.equal(await send('run', { host, ...json, origin: `http://${host}` }, run({})), 200);
  } finally { await server.close(); await rm(folder, { recursive: true, force: true, maxRetries: 5 }); }
});
