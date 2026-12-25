import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { ASSISTANT_PATH, MODEL_NAME, PROVIDERS } from '../src/ai/protocol.ts';
import type { AssistantEvent, AssistantStatus, Provider, ProviderStatus, RunRequest } from '../src/ai/protocol.ts';

/** Program and leading arguments per provider; tests put a stand-in here. */
export type AssistantCommands = Readonly<Record<Provider, readonly string[]>>;
const COMMANDS: AssistantCommands = { claude: ['claude'], chatgpt: ['codex'] };
const INSTALL: Readonly<Record<Provider, string>> = {
  claude: 'Install Claude Code: npm install -g @anthropic-ai/claude-code', chatgpt: 'Install Codex: npm install -g @openai/codex' };
const MAX_BODY = 32 * 1024 * 1024, MAX_IMAGES = 4, LOGIN_TIMEOUT = 10 * 60_000, STATUS_TIMEOUT = 15_000;

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function locate(name: string): Promise<string | null> {
  if (/[\\/]/.test(name)) return name;
  const endings = process.platform === 'win32' ? ['.exe', '.cmd'] : [''];
  for (const folder of (process.env.PATH ?? '').split(delimiter)) if (folder) for (const ending of endings) {
    const path = join(folder, name + ending);
    if (await access(path).then(() => true, () => false)) return path;
  }
  return null;
}
/** Every argument is fixed text or a checked model name. Prompts only ever travel through stdin and files. */
function launch(file: string, args: readonly string[], cwd: string): ChildProcessWithoutNullStreams {
  // npm installs .cmd scripts on Windows, which only a shell can start.
  return /\.cmd$/i.test(file) ? spawn([file, ...args].map(arg => `"${arg}"`).join(' '), { cwd, shell: true, windowsHide: true })
    : spawn(file, args, { cwd, windowsHide: true, detached: process.platform !== 'win32' });
}
function kill(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
  else try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
}
interface Started {
  readonly child: ChildProcessWithoutNullStreams;
  /** Exit code once all output has been read; rejects when the program could not start. */
  readonly done: Promise<number | null>;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) throw new RequestError(415, 'Expected application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new RequestError(413, 'The request is too large');
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError(400, 'Expected JSON'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Expected a JSON object');
  return value as Record<string, unknown>;
}
function readProvider(value: unknown): Provider {
  const provider = PROVIDERS.find(item => item === value);
  if (!provider) throw new RequestError(400, 'Unknown provider');
  return provider;
}
function readRun(body: Record<string, unknown>): RunRequest {
  const { model, prompt, images } = body;
  if (model !== null && (typeof model !== 'string' || !MODEL_NAME.test(model))) throw new RequestError(400, 'That model name is not valid');
  if (typeof prompt !== 'string' || !prompt) throw new RequestError(400, 'The prompt is empty');
  if (!Array.isArray(images) || images.length > MAX_IMAGES || !images.every((image): image is string => typeof image === 'string' && /^[A-Za-z0-9+/]+=*$/.test(image))) throw new RequestError(400, 'Expected PNG pictures');
  return { provider: readProvider(body.provider), model, prompt, images };
}
/** Only this computer's own editor page may use the user's accounts: no other sites, and no names that merely resolve here. */
function requireLocal(request: IncomingMessage): void {
  const { host = '', origin } = request.headers, site = request.headers['sec-fetch-site'];
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host) || (origin !== undefined && origin !== `http://${host}`)
    || (site !== undefined && site !== 'same-origin' && site !== 'none')) throw new RequestError(403, 'The assistant only answers the local editor');
}

type Emit = (event: AssistantEvent) => void;
type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === 'object' ? value as Json : {};

/** Turns the JSON lines a program prints into reply text and errors. */
function claudeReader(emit: Emit): (line: Json) => void {
  let streamed = false;
  return line => {
    if (line.type === 'stream_event') {
      const event = object(line.event), delta = object(event.delta);
      if (event.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string') { streamed = true; emit({ type: 'text', text: delta.text }); }
    } else if (line.type === 'result') {
      const text = typeof line.result === 'string' ? line.result : '';
      if (line.is_error === true || (line.subtype !== undefined && line.subtype !== 'success')) emit({ type: 'error', message: text || 'Claude could not answer.' });
      else if (!streamed && text) emit({ type: 'text', text });
    }
  };
}
function codexReader(emit: Emit): (line: Json) => void {
  let written = false;
  return line => {
    const item = object(line.item);
    if (line.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string') {
      emit({ type: 'text', text: (written ? '\n\n' : '') + item.text }); written = true;
    } else if (line.type === 'turn.failed') emit({ type: 'error', message: String(object(line.error).message ?? 'ChatGPT could not answer.') });
  };
}

/** The recipe references without their command-line steps, so both ways of using an AI share one description. */
async function systemPrompt(): Promise<string> {
  const read = (name: string): Promise<string> => readFile(new URL(`../ai/${name}`, import.meta.url), 'utf8');
  const [assistant, rigging, animation] = await Promise.all([read('ASSISTANT.md'), read('RIGGING.md'), read('ANIMATION.md')]);
  const recipe = (text: string, title: string): string => {
    const from = text.indexOf('\n## Recipe format'), to = text.indexOf('\n## Checklist');
    if (from < 0 || to < from) throw new Error(`${title}: its recipe section is missing`);
    return `# ${title}\n${text.slice(from, to)}`;
  };
  return [assistant, recipe(rigging, 'Rig recipe'), recipe(animation, 'Animation recipe')].join('\n\n');
}

export interface Assistant {
  /** Answers requests below ASSISTANT_PATH; false for any other path. */
  handle(request: IncomingMessage, response: ServerResponse): boolean;
  close(): void;
}
/** Runs the user's own Claude Code and Codex programs. They keep the sign-in; no token ever reaches this server or the page. */
export function createAssistant(commands: AssistantCommands = COMMANDS): Assistant {
  const children = new Set<ChildProcessWithoutNullStreams>(), logins = new Map<Provider, ChildProcessWithoutNullStreams>();
  const start = async (provider: Provider, args: readonly string[], cwd = tmpdir()): Promise<Started> => {
    const [name, ...leading] = commands[provider] as readonly [string, ...string[]], file = await locate(name);
    if (!file) throw new RequestError(409, INSTALL[provider]);
    const child = launch(file, [...leading, ...args], cwd);
    children.add(child);
    // A program that quits early closes its input; its exit code and output say why.
    child.stdin.on('error', () => undefined);
    // Listen right away: a failed start is reported before the caller gets to run again.
    const done = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    done.catch(() => undefined).finally(() => children.delete(child));
    return { child, done };
  };

  const status = async (provider: Provider): Promise<ProviderStatus> => {
    if (!await locate(commands[provider][0]!)) return { installed: false, signedIn: false, detail: INSTALL[provider] };
    const { child, done } = await start(provider, provider === 'claude' ? ['auth', 'status'] : ['login', 'status']), timer = setTimeout(() => kill(child), STATUS_TIMEOUT);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdin.end();
    const code = await done.catch(() => null).finally(() => clearTimeout(timer));
    let signedIn = code === 0;
    if (provider === 'claude') try { signedIn = object(JSON.parse(output)).loggedIn === true; } catch { signedIn = false; }
    return { installed: true, signedIn, detail: signedIn ? 'Signed in' : 'Not signed in' };
  };

  const login = async (provider: Provider, emit: Emit, signal: AbortSignal): Promise<void> => {
    const previous = logins.get(provider);
    if (previous) kill(previous);
    const { child, done } = await start(provider, provider === 'claude' ? ['auth', 'login', '--claudeai'] : ['login']), stop = (): void => kill(child);
    logins.set(provider, child);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const timer = setTimeout(stop, LOGIN_TIMEOUT);
    let output = '', linked = false;
    const read = (chunk: Buffer): void => {
      output += chunk;
      // Wait for the end of the line: the address may arrive in pieces.
      const url = linked ? null : /https:\/\/\S+(?=\s)/.exec(output);
      if (url) { linked = true; emit({ type: 'link', url: url[0] }); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    try { await done; }
    finally { clearTimeout(timer); signal.removeEventListener('abort', stop); if (logins.get(provider) === child) logins.delete(provider); }
    if (!signal.aborted && !(await status(provider)).signedIn) throw new Error('Sign-in was not completed. Try again.');
  };

  const run = async ({ provider, model, prompt, images }: RunRequest, emit: Emit, signal: AbortSignal): Promise<void> => {
    // An empty folder of its own: neither program finds project files or instructions there.
    const folder = await mkdtemp(join(tmpdir(), 'rigleaf-assistant-'));
    try {
      const system = await systemPrompt();
      let args: string[], input: string;
      if (provider === 'claude') {
        await writeFile(join(folder, 'system.md'), system);
        args = ['-p', '--tools', '', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json',
          '--verbose', '--include-partial-messages', '--system-prompt-file', 'system.md', ...(model ? ['--model', model] : [])];
        input = `${JSON.stringify({ type: 'user', message: { role: 'user', content: [
          ...images.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })), { type: 'text', text: prompt }] } })}\n`;
      } else {
        await Promise.all(images.map((data, i) => writeFile(join(folder, `picture-${i + 1}.png`), data, 'base64')));
        args = ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only', '--disable', 'shell_tool', '-c', 'web_search=disabled',
          ...(model ? ['--model', model] : []), ...images.flatMap((_, i) => ['--image', `picture-${i + 1}.png`]), '-'];
        input = `${system}\n\n${prompt}`;
      }
      signal.throwIfAborted();
      const { child, done } = await start(provider, args, folder), stop = (): void => kill(child);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      let failure: string | null = null, answered = false, log = '';
      const read = (provider === 'claude' ? claudeReader : codexReader)(event => {
        if (event.type === 'error') failure ??= event.message;
        else { answered = true; emit(event); }
      });
      createInterface({ input: child.stdout }).on('line', line => {
        let value: unknown;
        try { value = JSON.parse(line); } catch { return; /* Programs also print plain notices. */ }
        read(object(value));
      });
      child.stderr.on('data', chunk => { log = (log + chunk).slice(-2000); });
      child.stdin.end(input);
      const code = await done;
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return;
      if (failure !== null) throw new Error(failure);
      if (code !== 0 || !answered) throw new Error(log.trim() || `${commands[provider][0]} stopped without an answer (exit code ${code}).`);
    } finally { await rm(folder, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined); }
  };

  /** One JSON event per line; leaving the page or pressing Stop ends the program. */
  const stream = async (response: ServerResponse, work: (emit: Emit, signal: AbortSignal) => Promise<void>): Promise<void> => {
    const abort = new AbortController(), emit: Emit = event => { if (!response.destroyed) response.write(`${JSON.stringify(event)}\n`); };
    response.on('close', () => abort.abort());
    response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    response.flushHeaders();
    try { await work(emit, abort.signal); emit({ type: 'done' }); }
    catch (error) { if (!abort.signal.aborted) emit({ type: 'error', message: error instanceof Error ? error.message : String(error) }); }
    response.end();
  };
  const reply = (response: ServerResponse, value: unknown, code = 200): void => {
    response.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(value));
  };
  const route = async (request: IncomingMessage, response: ServerResponse, action: string): Promise<void> => {
    requireLocal(request);
    if (request.method === 'GET' && action === 'status') {
      const [claude, chatgpt] = await Promise.all([status('claude'), status('chatgpt')]);
      reply(response, { claude, chatgpt } satisfies AssistantStatus);
      return;
    }
    if (request.method !== 'POST') throw new RequestError(404, 'Unknown assistant request');
    const body = await readBody(request);
    if (action === 'run') { const task = readRun(body); await stream(response, (emit, signal) => run(task, emit, signal)); }
    else if (action === 'login') { const provider = readProvider(body.provider); await stream(response, (emit, signal) => login(provider, emit, signal)); }
    else if (action === 'login-code') {
      const child = logins.get(readProvider(body.provider)), { code } = body;
      if (!child) throw new RequestError(409, 'No sign-in is waiting for a code');
      if (typeof code !== 'string' || !/^[\x21-\x7e]{1,2000}$/.test(code)) throw new RequestError(400, 'That code is not valid');
      child.stdin.write(`${code}\n`);
      reply(response, {});
    } else throw new RequestError(404, 'Unknown assistant request');
  };
  return {
    handle(request, response) {
      const path = (request.url ?? '').split('?')[0]!;
      if (!path.startsWith(ASSISTANT_PATH)) return false;
      route(request, response, path.slice(ASSISTANT_PATH.length)).catch(error => {
        if (response.headersSent) response.end();
        else reply(response, { message: error instanceof Error ? error.message : String(error) }, error instanceof RequestError ? error.status : 500);
      });
      return true;
    },
    close() { for (const child of children) kill(child); },
  };
}
