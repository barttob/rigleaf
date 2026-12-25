import { applyChange } from '../ai/changes.ts';
import type { AppliedChange } from '../ai/changes.ts';
import { buildPrompt, parseReply } from '../ai/conversation.ts';
import type { Turn } from '../ai/conversation.ts';
import { activeBoard, boardAsset } from '../ai/pictures.ts';
import { MODEL_NAME, PROVIDER_NAMES, PROVIDERS } from '../ai/protocol.ts';
import type { AssistantStatus, Provider } from '../ai/protocol.ts';
import { importSvg } from '../import/svg.ts';
import { AnimationPlayer } from '../player/player.ts';
import type { ProjectFile } from '../project/types.ts';
import { artworkPictures, assistantStatus, assistantStream, sendLoginCode } from './assistant-client.ts';

export interface AssistantControlsOptions {
  /** The open project, and an identity that changes when another artboard or project is opened. */
  readonly source: () => { readonly project: ProjectFile; readonly key: string } | null;
  /** Make the previewed project the open one, as a single undo step; returns why it was refused, or null. */
  readonly apply: (project: ProjectFile) => Promise<string | null>;
  readonly importFile: (file: File) => Promise<boolean>;
  readonly signal: AbortSignal;
}
interface Item { readonly value: unknown; enabled: boolean; result: AppliedChange }
const SETTINGS = 'rigleaf-assistant';
const IDEAS = ['Rig this character and give it a gentle idle animation', 'Try a warmer color palette', 'Make it bounce and fade in'];

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error('Missing assistant element ' + id);
  return found as T;
}
function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag); item.className = className; item.textContent = text; return item;
}
const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Window for asking Claude or ChatGPT to change the artwork. Answers become a list of changes on a copy of the
 * project; the real player shows that copy, and nothing touches the document before Apply. */
export class AssistantControls {
  private readonly options: AssistantControlsOptions;
  private readonly dialog = element<HTMLDialogElement>('assistant-dialog');
  private readonly log = element('assistant-log');
  private readonly prompt = element<HTMLTextAreaElement>('assistant-prompt');
  private readonly model = element<HTMLInputElement>('assistant-model');
  private readonly canvas = element<HTMLCanvasElement>('assistant-canvas');
  private readonly clipList = element<HTMLSelectElement>('assistant-clip');
  private readonly scrub = element<HTMLInputElement>('assistant-seek');
  private readonly loop = element<HTMLInputElement>('assistant-loop');
  private readonly compare = element<HTMLInputElement>('assistant-original');
  private provider: Provider = 'claude';
  private models: Partial<Record<Provider, string>> = {};
  private status: AssistantStatus | null | 'checking' = 'checking';
  private key: string | null = null;
  private base: ProjectFile | null = null;
  private candidate: ProjectFile | null = null;
  private items: Item[] = [];
  private turns: Turn[] = [];
  /** The answer being written, if any. */
  private running: AbortController | null = null;
  private login: AbortController | null = null;
  private applying = false;
  private player: AnimationPlayer | null = null;
  private clip: string | null = null;
  /** Whether the preview should move. A play-once clip that has ended does not change this. */
  private playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  private generation = 0;

  constructor(options: AssistantControlsOptions) {
    this.options = options;
    const { signal } = options, on = (id: string, event: string, run: () => void): void => element(id).addEventListener(event, run, { signal });
    this.restoreSettings();
    on('assistant-close', 'click', () => this.dialog.close());
    for (const provider of PROVIDERS) on(`assistant-${provider}`, 'change', () => { this.login?.abort(); this.provider = provider; this.saveSettings(); this.renderAccount(); });
    on('assistant-model', 'change', () => { this.models[this.provider] = this.model.value.trim(); this.saveSettings(); this.renderAccount(); });
    on('assistant-login', 'click', () => void (this.login ? this.login.abort() : this.signIn()));
    on('assistant-recheck', 'click', () => void this.check());
    on('assistant-code-send', 'click', () => void this.sendCode());
    on('assistant-send', 'click', () => { if (this.running) this.running.abort(); else void this.send(); });
    on('assistant-prompt', 'input', () => this.renderAccount());
    this.prompt.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (!this.running) void this.send();
    }, { signal });
    on('assistant-play', 'click', () => {
      if (!this.player) return;
      this.playing = !this.player.playing;
      if (this.playing) this.player.play(); else this.player.pause();
      this.renderTransport();
    });
    on('assistant-seek', 'input', () => { this.playing = false; this.player?.pause(); this.player?.seek(this.scrub.valueAsNumber); this.renderTransport(); });
    on('assistant-loop', 'change', () => { this.player?.setLoop(this.loop.checked); });
    on('assistant-speed', 'change', () => { this.player?.setSpeed(this.speed()); });
    on('assistant-clip', 'change', () => { this.clip = this.clipList.value || null; void this.preview(0); });
    on('assistant-original', 'change', () => void this.preview());
    on('assistant-apply', 'click', () => void this.apply());
    on('assistant-discard', 'click', () => { this.items = []; this.rebuild(); this.note('Changes discarded.'); });
    on('assistant-new', 'click', () => { this.running?.abort(); this.turns = []; this.items = []; this.log.replaceChildren(); this.rebuild(); this.renderIdeas(); this.prompt.focus(); });
    const file = element<HTMLInputElement>('assistant-file');
    on('assistant-import', 'click', () => file.click());
    file.addEventListener('change', async () => {
      const chosen = file.files?.[0]; file.value = '';
      if (chosen && await options.importFile(chosen)) this.sync();
    }, { signal });
    // The first Escape stops an answer; only the next one closes the window.
    this.dialog.addEventListener('cancel', event => { if (event.target === this.dialog && this.running) { event.preventDefault(); this.running.abort(); } }, { signal });
    const release = (): void => { this.running?.abort(); this.login?.abort(); this.generation++; this.player?.destroy(); this.player = null; };
    this.dialog.addEventListener('close', release, { signal });
    signal.addEventListener('abort', release, { once: true });
  }

  open(): void {
    this.dialog.showModal();
    this.sync();
    void this.check();
    this.prompt.focus();
    const tick = (): void => { if (!this.dialog.open) return; this.renderTime(); requestAnimationFrame(tick); };
    tick();
  }

  /** Read the open project again. Changes not applied yet move onto it; another artboard starts a new conversation. */
  private sync(): void {
    const source = this.options.source();
    if (source?.key !== this.key) { this.running?.abort(); this.turns = []; this.items = []; this.log.replaceChildren(); this.clip = null; }
    this.key = source?.key ?? null;
    this.base = source?.project ?? null;
    this.clip ??= this.base ? activeBoard(this.base).editor.timeline.clipId : null;
    element('assistant-empty').hidden = this.base !== null;
    this.renderIdeas();
    this.rebuild();
  }

  // ---------- Account ----------
  private restoreSettings(): void {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS) ?? '{}') as { provider?: unknown; models?: Record<string, unknown> };
      this.provider = PROVIDERS.find(item => item === saved.provider) ?? 'claude';
      for (const provider of PROVIDERS) { const model = saved.models?.[provider]; if (typeof model === 'string') this.models[provider] = model; }
    } catch { /* Storage denied or damaged: start with the defaults. */ }
  }
  private saveSettings(): void {
    try { localStorage.setItem(SETTINGS, JSON.stringify({ provider: this.provider, models: this.models })); } catch { /* Storage denied: the choice lasts until reload. */ }
  }
  private async check(): Promise<void> {
    this.status = 'checking'; this.renderAccount();
    try { this.status = await assistantStatus(this.options.signal); this.renderAccount(); } catch { /* The page is closing. */ }
  }
  private async signIn(): Promise<void> {
    const { provider } = this, controller = this.login = new AbortController();
    const link = element<HTMLAnchorElement>('assistant-link');
    element('assistant-login-steps').hidden = false; link.hidden = true;
    element('assistant-code-row').hidden = provider !== 'claude';
    this.renderAccount();
    let problem = '';
    try {
      await assistantStream('login', { provider }, controller.signal, event => {
        if (event.type === 'link' && event.url.startsWith('https://')) { link.href = event.url; link.hidden = false; }
      });
    } catch (error) { if (!controller.signal.aborted) problem = describe(error); }
    this.login = null;
    element('assistant-login-steps').hidden = true;
    await this.check();
    if (problem) element('assistant-account-text').textContent = problem;
  }
  private async sendCode(): Promise<void> {
    const input = element<HTMLInputElement>('assistant-code'), code = input.value.trim();
    if (!code) return;
    try { await sendLoginCode({ provider: this.provider, code }); input.value = ''; }
    catch (error) { element('assistant-account-text').textContent = describe(error); }
  }
  private renderAccount(): void {
    const { status, provider } = this, name = PROVIDER_NAMES[provider], account = status && status !== 'checking' ? status[provider] : null;
    for (const item of PROVIDERS) element<HTMLInputElement>(`assistant-${item}`).checked = item === provider;
    if (document.activeElement !== this.model) this.model.value = this.models[provider] ?? '';
    const badModel = !!this.models[provider] && !MODEL_NAME.test(this.models[provider]!);
    this.model.setAttribute('aria-invalid', String(badModel));
    const text = element('assistant-account-text');
    text.dataset.state = account?.signedIn ? 'ready' : 'off';
    text.textContent = status === 'checking' ? 'Checking your accounts…'
      : !status ? 'The assistant needs the local Rigleaf server. Start it with “npm run dev” and open the address it prints.'
        : this.login ? `Finish signing in to ${name} in the browser tab that just opened.`
          : account!.signedIn ? `Signed in to ${name}` : account!.installed ? `Sign in to use ${name}. Rigleaf never sees your password.` : `${account!.detail}. Then check again.`;
    const login = element<HTMLButtonElement>('assistant-login');
    login.hidden = !this.login && !(account?.installed && !account.signedIn);
    login.textContent = this.login ? 'Cancel' : 'Sign in';
    element('assistant-recheck').hidden = status === 'checking' || !!this.login || !!account?.signedIn;
    const send = element<HTMLButtonElement>('assistant-send');
    send.textContent = this.running ? 'Stop' : 'Send';
    send.disabled = !this.running && (!account?.signedIn || !this.candidate || badModel || !this.prompt.value.trim() || this.applying);
  }

  // ---------- Conversation ----------
  private message(role: 'user' | 'assistant' | 'note', text: string): HTMLElement {
    const item = make('div', `assistant-message is-${role}`, text);
    this.log.append(item); this.log.scrollTop = this.log.scrollHeight;
    return item;
  }
  private note(text: string): void { this.message('note', text); }
  private renderIdeas(): void {
    const ideas = element('assistant-ideas');
    ideas.hidden = this.turns.length > 0 || !this.base;
    ideas.replaceChildren(...IDEAS.map(idea => {
      const item = make('button', 'quiet-button', idea); item.type = 'button';
      item.addEventListener('click', () => { this.prompt.value = idea; this.prompt.focus(); this.renderAccount(); });
      return item;
    }));
  }
  private async send(): Promise<void> {
    const text = this.prompt.value.trim();
    if (element<HTMLButtonElement>('assistant-send').disabled || !text) return;
    this.prompt.value = '';
    this.message('user', text);
    const before = new Set(this.items), first = this.items.length, answered = await this.ask(text);
    if (answered === 'failed') { if (!this.prompt.value) this.prompt.value = text; this.renderAccount(); return; }
    const refused = this.items.slice(first).filter(item => item.result.problem !== null);
    if (answered === 'done' && refused.length) {
      // Names and joints are easy to get slightly wrong, so the model gets one chance to correct what was refused.
      this.items = this.items.filter(item => !refused.includes(item));
      this.rebuild();
      this.note(`Correcting ${refused.length === 1 ? 'a change' : `${refused.length} changes`} that did not fit the artwork…`);
      await this.ask(`These changes were refused. Send corrected versions of only these:\n${refused.map(item => `${JSON.stringify(item.value)}\nReason: ${item.result.problem}`).join('\n\n')}`);
    }
    // In a narrow window the changes are below the chat. Someone already writing the next message stays there.
    if (!this.prompt.value && this.items.some(item => !before.has(item))) element('assistant-changes').scrollIntoView({
      block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  /** One request. Changes appear in the preview as soon as each has arrived. */
  private async ask(request: string): Promise<'done' | 'stopped' | 'failed'> {
    const controller = this.running = new AbortController(), { signal } = controller, bubble = this.message('assistant', 'Thinking…');
    bubble.dataset.busy = '';
    this.renderIdeas(); this.renderAccount(); this.renderChanges();
    let raw = '', seen = 0, frame = 0;
    const absorb = (): void => {
      frame = 0;
      if (!bubble.isConnected) return;
      const reply = parseReply(raw), fresh = reply.changes.slice(seen);
      seen = reply.changes.length;
      const follow = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
      bubble.textContent = [reply.prose || (reply.open ? '' : 'Thinking…'), reply.open ? `Preparing changes… ${seen || ''}` : '', reply.problem ?? ''].filter(Boolean).join('\n\n');
      if (follow) this.log.scrollTop = this.log.scrollHeight;
      if (fresh.length) this.receive(fresh);
    };
    let outcome: 'done' | 'stopped' | 'failed' = 'done';
    try {
      const project = this.candidate!, checks = this.items.flatMap(item => item.enabled ? item.result.warnings : []);
      const prompt = buildPrompt(project, this.turns, request, checks), images = await artworkPictures(project);
      signal.throwIfAborted();
      await assistantStream('run', { provider: this.provider, model: this.models[this.provider] || null, prompt, images }, signal, event => {
        if (event.type !== 'text') return;
        raw += event.text;
        frame ||= requestAnimationFrame(absorb);
      });
    } catch (error) {
      outcome = signal.aborted ? 'stopped' : 'failed';
      if (outcome === 'failed') this.message('note', describe(error)).classList.add('is-error');
    }
    cancelAnimationFrame(frame);
    // Closing the window or opening other artwork ends the answer; what is on screen then belongs to something else.
    if (bubble.isConnected) {
      if (raw) {
        absorb();
        const { prose, open, problem } = parseReply(raw);
        bubble.textContent = [prose || (seen ? 'Here are the changes.' : ''), open && outcome === 'done' ? 'The answer ended early; some changes may be missing.' : '', problem ?? ''].filter(Boolean).join('\n\n') || 'No answer.';
        this.turns.push({ role: 'user', text: request }, { role: 'assistant', text: raw });
        if (outcome === 'failed') outcome = 'stopped';
      } else bubble.remove();
      if (outcome === 'stopped') this.note('Stopped.');
    }
    delete bubble.dataset.busy;
    if (this.running === controller) this.running = null;
    this.renderIdeas(); this.renderAccount(); this.renderChanges();
    return outcome;
  }

  // ---------- Changes ----------
  private receive(values: readonly unknown[]): void {
    let time: number | undefined;
    for (const value of values) {
      const result = applyChange(this.candidate!, value, importSvg);
      this.candidate = result.project;
      // A new version of a clip replaces the pending one completely, so the old entry and its warnings go.
      if (result.clipId) this.items = this.items.filter(item => item.result.clipId !== result.clipId || item.result.label !== result.label);
      this.items.push({ value, enabled: true, result });
      // A new clip plays from its start, also when the one before was paused.
      if (result.clipId) { this.show(result.clipId); time = 0; this.playing = !matchMedia('(prefers-reduced-motion: reduce)').matches; }
    }
    this.compare.checked = false;
    this.renderChanges();
    void this.preview(time);
  }
  /** Apply every switched-on change again, in order, to the open project. */
  private rebuild(): void {
    this.candidate = this.base;
    if (this.candidate) for (const item of this.items) if (item.enabled) {
      item.result = applyChange(this.candidate, item.value, importSvg);
      this.candidate = item.result.project;
    }
    this.renderAccount(); this.renderChanges();
    void this.preview();
  }
  private show(clip: string): void {
    this.clip = clip;
    this.loop.checked = activeBoard(this.candidate!).editor.timeline.loop;
  }
  private renderChanges(): void {
    const { items } = this, usable = items.some(item => item.enabled && !item.result.problem), busy = !!this.running || this.applying;
    element('assistant-changes').hidden = !items.length;
    element('assistant-change-list').replaceChildren(...items.map(item => {
      const row = make('li'), label = make('label'), box = make('input'), { result } = item;
      box.type = 'checkbox'; box.checked = item.enabled; box.disabled = busy;
      box.addEventListener('change', () => { item.enabled = box.checked; if (item.enabled && item.result.clipId) this.clip = item.result.clipId; this.rebuild(); });
      label.append(box, make('span', '', result.label)); row.append(label);
      if (item.enabled && result.problem) row.append(make('p', 'is-error', `Not applied: ${result.problem}`));
      if (item.enabled && result.warnings.length) {
        const more = make('details'), list = make('ul');
        list.append(...result.warnings.map(warning => make('li', '', warning)));
        more.append(make('summary', '', result.warnings.length === 1 ? '1 thing to check' : `${result.warnings.length} things to check`), list); row.append(more);
      }
      return row;
    }));
    element<HTMLButtonElement>('assistant-apply').disabled = busy || !usable;
    element<HTMLButtonElement>('assistant-discard').disabled = busy || !items.length;
  }
  private async apply(): Promise<void> {
    if (!this.candidate || this.applying) return;
    this.applying = true; this.renderChanges(); this.renderAccount();
    const problem = await this.options.apply(this.candidate);
    this.applying = false;
    if (problem) this.message('note', problem).classList.add('is-error');
    else { this.items = []; this.note('Applied to the artboard. One Undo in the editor takes it back.'); }
    this.sync();
  }

  // ---------- Preview ----------
  private speed(): number { return Number(element<HTMLSelectElement>('assistant-speed').value); }
  /** Load what is shown into the player, keeping its time unless `time` is given. */
  private async preview(time = this.player?.time ?? 0): Promise<void> {
    // Opening the window loads it again.
    if (!this.dialog.open) return;
    const generation = ++this.generation, project = this.compare.checked ? this.base : this.candidate;
    this.player?.destroy(); this.player = null;
    const error = element('assistant-error'); error.hidden = true;
    this.canvas.hidden = !project;
    const clips = project ? activeBoard(project).document.clips : [], clip = clips.find(item => item.id === this.clip) ?? null;
    this.clipList.replaceChildren(new Option('Still drawing', ''), ...clips.map(item => new Option(item.name, item.id)));
    this.clipList.value = clip?.id ?? '';
    if (project) try {
      const { width, height } = activeBoard(project).document.scene;
      this.canvas.style.setProperty('--ratio', String(width / height));
      const player = await AnimationPlayer.load({ canvas: this.canvas, asset: boardAsset(project, !clip), artboard: project.activeArtboardId, ...(clip ? { clip: clip.id } : {}),
        loop: this.loop.checked, speed: this.speed(), autoplay: false, reducedMotion: 'ignore' });
      if (generation !== this.generation) { player.destroy(); return; }
      this.player = player;
      player.on('animationEnd', () => this.renderTransport());
      player.on('error', event => { error.textContent = event.error.message; error.hidden = false; });
      if (clip) player.seek(Math.min(time, clip.duration));
      if (this.playing) player.play();
    } catch (problem) { if (generation === this.generation) { error.textContent = describe(problem); error.hidden = false; } }
    if (generation === this.generation) this.renderTransport();
  }
  private renderTransport(): void {
    const moving = !!this.player?.clip, playing = moving && this.player!.playing, play = element<HTMLButtonElement>('assistant-play');
    play.textContent = playing ? 'Pause' : 'Play';
    play.setAttribute('aria-pressed', String(playing));
    for (const id of ['assistant-play', 'assistant-seek', 'assistant-loop', 'assistant-speed']) element<HTMLButtonElement>(id).disabled = !moving;
    this.clipList.disabled = this.clipList.options.length < 2;
    this.scrub.max = String(this.player?.duration || 1);
    this.renderTime();
  }
  private renderTime(): void {
    const time = this.player?.clip ? this.player.time : 0;
    this.scrub.value = String(time);
    element<HTMLOutputElement>('assistant-time').value = `${time.toFixed(2)} s`;
  }
}
