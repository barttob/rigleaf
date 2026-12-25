/** Stand-in for the `claude` and `codex` programs: `node assistant-cli.ts <provider> <state folder> <real arguments…>`.
 * It signs in with a code, records what it was given, and answers with `reply-<n>.txt` from the state folder. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [provider, folder, ...args] = process.argv.slice(2) as [string, string, ...string[]];
const signedIn = join(folder, `${provider}-signed-in`), counter = join(folder, 'count');
const print = (value: object): void => { process.stdout.write(`${JSON.stringify(value)}\n`); };
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
async function input(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

if (args.includes('status')) {
  if (provider === 'claude') print({ loggedIn: existsSync(signedIn) });
  else console.error(existsSync(signedIn) ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exitCode = existsSync(signedIn) ? 0 : 1;
} else if (args.includes('login')) {
  console.log('If the browser didn’t open, visit:\nhttps://sign-in.example/authorize?state=1');
  process.stdin.once('data', code => {
    if (String(code).trim() === 'right-code') writeFileSync(signedIn, '');
    process.exit();
  });
} else {
  const number = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1;
  writeFileSync(counter, String(number));
  writeFileSync(join(folder, `request-${number}.json`), JSON.stringify({ args, input: await input(), system: existsSync('system.md') ? readFileSync('system.md', 'utf8') : null }));
  const reply = readFileSync(join(folder, `reply-${number}.txt`), 'utf8');
  if (reply.startsWith('FAIL ')) {
    if (provider === 'claude') print({ type: 'result', subtype: 'success', is_error: true, result: reply.slice(5) });
    else print({ type: 'turn.failed', error: { message: reply.slice(5) } });
    process.exitCode = 1;
  } else if (provider === 'claude') {
    // "~" marks where a slow answer pauses.
    for (const part of reply.split(/(?<=\n)/)) {
      if (part.startsWith('~')) { await pause(Number(part.slice(1))); continue; }
      print({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
    }
    print({ type: 'result', subtype: 'success', is_error: false, result: reply });
  } else print({ type: 'item.completed', item: { type: 'agent_message', text: reply } });
}
