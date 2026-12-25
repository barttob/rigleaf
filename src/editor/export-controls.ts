import { bakePosterSvg, type BakeOptions } from '../export/bake.ts';
import type { ProjectFile } from '../project/types.ts';
import { compileRuntimeAsset, encodeRuntimeAsset, type RuntimeArtboard, type RuntimeNode, type RuntimeAsset } from '../runtime/asset.ts';
import type { DeformationIssue, SvgExportRequest, SvgExportResponse, SvgExportResult } from './export-worker.ts';

/** A completed-edit snapshot; exporting reads it and never writes the document. */
export interface ExportSource { readonly project: ProjectFile; readonly artboardId: string; readonly clipId?: string | null; readonly document: object;
  /** The timeline's Loop setting, the starting point for Playback. */
  readonly loop: boolean }
export interface ExportControlsOptions {
  /** Throws an actionable Error when nothing can be exported. */
  readonly source: () => ExportSource;
  readonly jump: (issue: DeformationIssue) => void;
  readonly download: (filename: string, text: string, type: string) => void;
  readonly announce: (message: string) => void;
  readonly signal: AbortSignal;
}
type Format = 'json' | 'svg';
interface Output { readonly filename: string; readonly text: string; readonly type: string }
interface ExportSession {
  readonly settings: Map<string, Map<string,string>>;
  editorClip: string | null;
  lastExport: string | null;
}

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error('Missing export element ' + id);
  return value as T;
}
function bytes(count: number): string {
  return count < 1024 ? `${count} B` : count < 1024 * 1024 ? `${(count / 1024).toFixed(1)} KiB` : `${(count / 1024 / 1024).toFixed(2)} MiB`;
}
async function gzipSize(text: string): Promise<number | null> {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return (await new Response(stream).arrayBuffer()).byteLength;
}
const safeName = (name: string) => name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'animation';
const attribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const EXPLAIN: Record<Format, string> = {
  json: 'Interactive playback: all artboards and clips in one file. Use the JavaScript player to switch clips, send state machine inputs and control bones.',
  svg: 'Baked motion: one animation that plays without JavaScript. Use the poster as a still image. Smaller error values mean closer playback.',
};

/** Export window: interactive JSON or baked SVG plus poster, with size and fidelity feedback. */
export class ExportControls {
  private readonly options: ExportControlsOptions;
  private readonly dialog = element<HTMLDialogElement>('export-dialog');
  private readonly clip = element<HTMLSelectElement>('export-clip');
  private readonly start = element<HTMLInputElement>('export-start');
  private readonly end = element<HTMLInputElement>('export-end');
  private readonly playback = element<HTMLSelectElement>('export-playback');
  private readonly fps = element<HTMLSelectElement>('export-fps');
  private readonly sampling = element<HTMLSelectElement>('export-sampling');
  private readonly tolerance = element<HTMLInputElement>('export-tolerance');
  private readonly quality = element<HTMLSelectElement>('export-quality');
  private readonly width = element<HTMLInputElement>('export-width');
  private readonly height = element<HTMLInputElement>('export-height');
  private readonly proportions = element<HTMLInputElement>('export-proportions');
  private readonly posterPreview = element<HTMLImageElement>('export-poster-preview');
  private readonly sizing = element<HTMLSelectElement>('export-sizing');
  private readonly viewBox = element<HTMLInputElement>('export-viewbox');
  private readonly posterTime = element<HTMLInputElement>('export-poster-time');
  private readonly fields = [this.start, this.end, this.playback, this.fps, this.sampling, this.tolerance, this.quality, this.width, this.height, this.sizing, this.viewBox, this.posterTime];
  private readonly defaults = this.fields.map(field => field.value);
  private readonly sessions = new WeakMap<object, ExportSession>();
  private session!: ExportSession;
  private readonly preview = element<HTMLImageElement>('export-preview');
  private readonly summary = element<HTMLElement>('export-summary');
  private readonly error = element<HTMLElement>('export-error');
  private readonly downloadButton = element<HTMLButtonElement>('export-download');
  private readonly posterButton = element<HTMLButtonElement>('export-poster');
  private asset: RuntimeAsset | null = null;
  private runtimeSource = '';
  private board: RuntimeArtboard | null = null;
  private name = 'animation';
  private loop = true;
  private readonly filenames = new Map<string,string>();
  private output: Output | null = null;
  private poster: Output | null = null;
  private previewUrls: string[] = [];
  private generation = 0;
  private cancelBake: (() => void) | null = null;

  constructor(options: ExportControlsOptions) {
    this.options = options;
    const { signal } = options;
    element('close-export').addEventListener('click', () => this.dialog.close(), { signal });
    const close = () => { this.generation++; this.cancelBake?.(); this.release(); };
    this.dialog.addEventListener('close', close, { signal });
    signal.addEventListener('abort', close, { once: true });
    for (const radio of this.dialog.querySelectorAll<HTMLInputElement>('input[name="export-format"]')) radio.addEventListener('change', () => this.refresh(), { signal });
    for (const field of this.fields) {
      field.addEventListener('change', () => {
        this.remember(field);
        if (field === this.start || field === this.end) this.fitPosterTime();
        if (field === this.width || field === this.height) this.keepProportions(field);
        void this.refresh();
      }, { signal });
    }
    this.proportions.addEventListener('change', () => { this.keepProportions(this.width); void this.refresh(); }, { signal });
    element('export-copy').addEventListener('click', () => void this.copySnippet(), { signal });
    this.clip.addEventListener('change', () => { this.restoreSettings(); void this.refresh(); }, { signal });
    element('export-reset').addEventListener('click', () => {
      this.session.settings.delete(this.clip.value);
      this.restoreSettings();
      void this.refresh();
    }, { signal });
    this.downloadButton.addEventListener('click', () => this.save(this.output), { signal });
    this.posterButton.addEventListener('click', () => this.save(this.poster), { signal });
  }

  private remember(field: HTMLInputElement | HTMLSelectElement): void {
    let values = this.session.settings.get(this.clip.value);
    if (!values) this.session.settings.set(this.clip.value, values = new Map());
    values.set(field.id, field.value);
  }
  /** The poster shows the start of the exported range unless a time inside that range was chosen. */
  private fitPosterTime(): void {
    const start = this.start.valueAsNumber, end = this.end.valueAsNumber, chosen = this.session.settings.get(this.clip.value)?.get(this.posterTime.id);
    if (!(start < end)) return; // The range itself is reported first.
    this.posterTime.value = chosen !== undefined && Number(chosen) >= start && Number(chosen) <= end ? chosen : this.start.value;
  }
  /** Fit the other dimension to the visible region, so the artwork fills the frame. */
  private keepProportions(changed: HTMLInputElement): void {
    const value = changed.valueAsNumber, box = this.viewBox.value.trim().split(/[\s,]+/).map(Number);
    const ratio = box[2]! / box[3]!;
    if (!this.proportions.checked || !(value > 0) || !(ratio > 0) || !Number.isFinite(ratio)) return;
    const other = changed === this.width ? this.height : this.width;
    other.value = String(Math.max(1, Math.round(changed === this.width ? value / ratio : value * ratio)));
    this.remember(other);
  }
  private async copySnippet(): Promise<void> {
    const code = element('export-snippet');
    try { await navigator.clipboard.writeText(code.textContent ?? ''); }
    catch {
      // Clipboard access can be denied; leave the code selected for a manual copy.
      getSelection()?.selectAllChildren(code);
      this.options.announce('Press Ctrl/Cmd+C to copy the selected code.');
      return;
    }
    const button = element<HTMLButtonElement>('export-copy');
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = 'Copy code'; }, 1500);
    this.options.announce('Embed code copied.');
  }

  resetTarget(document: object): void {
    const session = this.sessions.get(document);
    if (session) session.lastExport = null;
  }

  /** Compiles a snapshot of the current project; later edits need the window reopened. */
  open(): void {
    const { project, artboardId, clipId, document, loop } = this.options.source();
    this.loop = loop;
    this.session = this.sessions.get(document) ?? { settings: new Map(), editorClip: null, lastExport: null };
    this.sessions.set(document,this.session);
    this.asset = compileRuntimeAsset(project);
    this.runtimeSource = encodeRuntimeAsset(this.asset);
    this.board = this.asset.artboards.find(board => board.id === artboardId) ?? null;
    if (!this.board) throw new Error('The active artboard could not be exported.');
    this.name = safeName(project.name);
    // Allocate both files together: a clip named "Walk-poster" can collide with Walk's poster.
    this.filenames.clear();
    const used = new Set<string>();
    for (const board of this.asset.artboards) {
      const prefix = this.name + (this.asset.artboards.length > 1 ? '-' + safeName(board.name) : '');
      for (const clip of board.clips) {
        const stem = prefix + '-' + safeName(clip.name);
        let base = stem;
        for (let n = 2; used.has(base.toLowerCase()) || used.has(base.toLowerCase()+'-poster'); n++) base = stem + '-' + n;
        used.add(base.toLowerCase()); used.add(base.toLowerCase()+'-poster');
        if (board === this.board) this.filenames.set(clip.id,base);
      }
    }
    const svgRadio = this.radio('svg');
    svgRadio.disabled = this.board.clips.length === 0;
    if (svgRadio.disabled) this.radio('json').checked = true;
    this.clip.replaceChildren(...this.board.clips.map(clip => new Option(`${clip.name} (${clip.duration} s)`, clip.id)));
    if (this.session.editorClip !== (clipId ?? null) || !this.board.clips.some(c => c.id === this.session.lastExport)) {
      this.session.lastExport = null;
    }
    this.session.editorClip = clipId ?? null;
    const preferred = this.session.lastExport ?? clipId;
    if (preferred && this.board.clips.some(c => c.id === preferred)) this.clip.value = preferred;
    this.restoreSettings();
    if (!this.dialog.open) this.dialog.showModal();
    void this.refresh();
  }

  private radio(format: Format): HTMLInputElement {
    return this.dialog.querySelector<HTMLInputElement>(`input[name="export-format"][value="${format}"]`)!;
  }
  private get format(): Format { return this.radio('svg').checked ? 'svg' : 'json'; }
  private restoreSettings(): void {
    const clip = this.board!.clips.find(c => c.id === this.clip.value);
    const { width, height } = this.board!.scene;
    this.fields.forEach((field, i) => { field.value = this.defaults[i]!; });
    this.playback.value = this.loop ? 'loop' : 'once';
    this.width.value = String(width); this.height.value = String(height);
    this.viewBox.value = `0 0 ${width} ${height}`;
    this.start.value = '0'; this.posterTime.value = '0';
    this.end.value = clip ? String(clip.duration) : '';
    this.end.max = this.start.max = this.posterTime.max = clip ? String(clip.duration) : '';
    const values = this.session.settings.get(this.clip.value);
    if (!values || !clip) return;
    for (const field of this.fields) {
      const value = values.get(field.id);
      if (value !== undefined) field.value = value;
    }
    if (this.end.valueAsNumber > clip.duration) this.end.value = String(clip.duration);
    if (this.start.valueAsNumber >= this.end.valueAsNumber) this.start.value = '0';
    if (this.posterTime.valueAsNumber > clip.duration || !values.has(this.posterTime.id)) this.fitPosterTime();
  }
  private bakeOptions(): BakeOptions {
    const number = (input: HTMLInputElement, label: string) => {
      const value = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(value)) throw new Error(`${label} must be a number`);
      return value;
    };
    const box = this.viewBox.value.trim().split(/[\s,]+/).map(Number);
    if (box.length !== 4 || !box.every(Number.isFinite)) throw new Error('viewBox needs four numbers: x y width height');
    const width = number(this.width, 'Width'), height = number(this.height, 'Height'), precision = Number(this.quality.value);
    // Outlines may be off by a tenth of a pixel (Draft: three tenths) at the chosen size, and at 1000 px for smaller ones.
    const pixels = precision === 1 ? 0.3 : precision === 2 ? 0.1 : 0, outlineTolerance = pixels * Math.max(box[2]!, box[3]!) / Math.max(1000, width, height);
    return { artboard: this.board!.id, clip: this.clip.value, start: number(this.start, 'Start'), end: number(this.end, 'End'),
      fps: Number(this.fps.value), loop: this.playback.value === 'loop', precision, ...(outlineTolerance > 0 ? { outlineTolerance } : {}),
      ...(this.sampling.value === 'adaptive' ? { tolerance: number(this.tolerance, 'Tolerance') } : {}),
      width, height, shrinkToFit: this.sizing.value === 'shrink',
      viewBox: { x: box[0]!, y: box[1]!, width: box[2]!, height: box[3]! } };
  }

  private async refresh(): Promise<void> {
    if (!this.asset || !this.board) return;
    const generation = ++this.generation, format = this.format;
    const warning = element('export-static');
    warning.hidden = true;
    const issues = element('export-warnings');
    issues.hidden = true; issues.replaceChildren();
    this.cancelBake?.();
    element('export-svg-options').hidden = format !== 'svg';
    this.tolerance.closest('label')!.hidden = this.sampling.value !== 'adaptive';
    this.posterButton.hidden = format !== 'svg';
    element('export-explain').textContent = EXPLAIN[format] + (this.board.clips.length ? '' : ' This artboard has no clips, so only JSON (rest pose) can be exported.');
    const rows: [string, string][] = [];
    try {
      if (format === 'json') {
        if (this.asset.artboards.some(board => board.weightedBindings.length && board.clips.length)) {
          this.downloadButton.disabled = true;
          this.rows([['Status','Checking weighted artwork…']]);
          await this.runWorker({source:this.runtimeSource,inspectJson:true});
          if (generation !== this.generation) return;
        }
        const text = this.runtimeSource;
        this.output = { filename: `${this.name}.rigleaf-runtime.json`, text, type: 'application/json' };
        this.poster = null;
        const clip = this.board.clips.find(c => c.id === this.clip.value), machine = this.board.stateMachine;
        rows.push(['Format', `rigleaf-runtime v${this.asset.version}`],
          ['Artboards', String(this.asset.artboards.length)],
          ['Preview & embed', `${this.board.name} · ${machine ? 'state machine' : clip?.name ?? 'rest pose'}`],
          ['Clips on this artboard', this.board.clips.map(c => c.name).join(', ') || 'none'],
          ...(machine ? [['State machine', `Starts in “${machine.initial}”${machine.inputs.length ? ` · inputs: ${machine.inputs.map(input => input.name).join(', ')}` : ''}`] as [string, string]] : []),
          ['Fidelity', 'Exact: same motion as in the editor']);
        this.setPreview(bakePosterSvg(this.asset, { artboard: this.board.id, clip: clip?.id ?? null }));
        const src = JSON.stringify('./' + encodeURIComponent(this.output.filename));
        const selection = `artboard: ${JSON.stringify(this.board.id)}` + (clip && !machine ? `, clip: ${JSON.stringify(clip.id)}` : '');
        this.snippet(`<!-- Run npm run package:player in Rigleaf, then copy packages/player/dist/ as rigleaf-player/ beside this HTML. Serve the HTML, JSON and rigleaf-player/ over HTTP. -->\n<canvas id="arm" style="width:${this.board.scene.width}px;height:${this.board.scene.height}px"></canvas>\n<script type="module">\n  import { AnimationPlayer } from './rigleaf-player/index.js';\n  const player = await AnimationPlayer.load({ canvas: document.getElementById('arm'), src: ${src}, ${selection} });\n</script>`);
      } else {
        const options = this.bakeOptions(), clip = this.board.clips.find(c => c.id === options.clip)!;
        const posterTime = this.posterTime.valueAsNumber;
        if (!Number.isFinite(posterTime) || posterTime < 0 || posterTime > clip.duration) {
          throw new Error(`Poster time must be between 0 and ${clip.duration} s for “${clip.name}”.`);
        }
        this.error.hidden = true;
        this.downloadButton.disabled = this.posterButton.disabled = true;
        this.output = this.poster = null;
        this.release();
        this.snippet('');
        this.rows([['Status', 'Preparing SVG…']]);
        const { svg: text, poster: posterText, fidelity, fixed } = await this.runWorker({ source: this.runtimeSource, options, posterTime });
        if (generation !== this.generation) return;
        const base = this.filenames.get(clip.id)!;
        warning.hidden = /<(?:animate(?:Transform|Motion)?|set)\b/.test(text);
        this.output = { filename: `${base}.svg`, text, type: 'image/svg+xml' };
        this.poster = { filename: `${base}-poster.svg`, text: posterText, type: 'image/svg+xml' };
        rows.push(['Timing', `${options.start}–${options.end} s · ${options.loop ? 'loops' : 'plays once, holds last frame'}`],
          ['Samples', options.tolerance === undefined ? `${fidelity.samples} at ${options.fps}/s`
            : `${fidelity.samples} adaptive (fixed rate would use ${fidelity.fixedSamples} at ${options.fps}/s)`],
          ['Playback error', `${fidelity.maxDeviation.toFixed(3)} artboard units (near ${fidelity.at.toFixed(3)} s)`
            + (options.tolerance === undefined ? '' : ` · tolerance ${options.tolerance}`)]);
        if (fidelity.outlineDeviation) rows.push(['Bending outlines', `simplified, within ${fidelity.outlineDeviation.toFixed(3)} artboard units`]);
        if (fixed && 'error' in fixed) rows.push(['Fixed-rate comparison', fixed.error]);
        else if (fixed) {
          const size = new Blob([text]).size;
          rows.push(['Versus fixed rate', `${bytes(fixed.bytes)} → ${bytes(size)} (${Math.round((size / fixed.bytes - 1) * 100)}%) · `
            + `deviation ${fixed.deviation.toFixed(3)} → ${fidelity.maxDeviation.toFixed(3)}`]);
        }
        rows.push(['Poster', `${bytes(new Blob([posterText]).size)} · frame at ${posterTime} s`]);
        this.setPreview(text, posterText);
        this.snippet(`<picture>\n  <source srcset="${encodeURIComponent(this.poster.filename)}" media="(prefers-reduced-motion: reduce)">\n  <img src="${encodeURIComponent(this.output.filename)}" width="${options.width}" height="${options.height}" alt="${attribute(clip.name)}">\n</picture>`);
      }
      const size = new Blob([this.output.text]).size;
      rows.unshift(['File size', bytes(size)]);
      this.error.hidden = true; this.downloadButton.disabled = false; this.posterButton.disabled = false;
      void gzipSize(this.output.text).then(gzip => {
        if (gzip !== null && generation === this.generation) this.rows([['File size', `${bytes(size)} (${bytes(gzip)} gzip)`], ...rows.slice(1)]);
      });
    } catch (error) {
      if (generation !== this.generation) return;
      this.output = this.poster = null;
      this.release();
      this.snippet('');
      this.error.textContent = error instanceof Error ? error.message : String(error);
      this.error.hidden = false; this.downloadButton.disabled = true; this.posterButton.disabled = true;
    }
    this.rows(rows);
  }
  private showIssues(issues: readonly DeformationIssue[]): void {
    if (!issues.length) return;
    const panel = element('export-warnings');
    panel.hidden = false;
    panel.textContent = 'Deformation warnings at sampled times. Export is still available. Playback error measures accuracy, not shape quality.';
    for (const issue of issues) {
      const board = this.asset!.artboards.find(item => item.id === issue.board)!;
      const clip = board.clips.find(item => item.id === issue.clip)!;
      const row = document.createElement('p'), jump = document.createElement('button');
      jump.type = 'button'; jump.className = 'quiet-button';
      jump.textContent = 'View at ' + Number(issue.time.toFixed(4)) + ' s';
      jump.addEventListener('click',() => { this.dialog.close(); this.options.jump(issue); });
      const pending: RuntimeNode[] = [board.scene.root];
      let layer = issue.node;
      while (pending.length) {
        const node = pending.pop()!;
        if (node.id === issue.node) { layer = node.name; break; }
        if (node.kind === 'group') pending.push(...node.children);
      }
      row.append(issue.output + ' deformation · ', jump, ' ' + board.name + ' · ' + clip.name + ' · ' + layer + ': ' + issue.message);
      panel.append(row);
    }
  }
  private runWorker(request: Extract<SvgExportRequest,{inspectJson:true}>): Promise<void>;
  private runWorker(request: Extract<SvgExportRequest,{options:BakeOptions}>): Promise<SvgExportResult>;
  private runWorker(request: SvgExportRequest): Promise<SvgExportResult | void> {
    const worker = new Worker(new URL('./export-worker.js', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      const finish = () => { worker.terminate(); this.cancelBake = null; };
      this.cancelBake = () => { finish(); reject(new Error('Export cancelled')); };
      worker.onmessage = ({ data }: MessageEvent<SvgExportResponse>) => {
        if ('issues' in data) {
          this.showIssues(data.issues);
          if ('inspectJson' in request) { finish(); resolve(); }
          return;
        }
        finish();
        if ('error' in data) reject(new Error(data.error));
        else resolve(data);
      };
      worker.onerror = event => { finish(); reject(new Error(event.message || 'Could not start SVG export')); };
      worker.postMessage(request);
    });
  }
  private rows(rows: readonly [string, string][]): void {
    this.summary.replaceChildren(...rows.flatMap(([term, value]) => {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = term; dd.textContent = value;
      return [dt, dd];
    }));
  }
  private snippet(text: string): void {
    element('export-snippet').textContent = text;
    element<HTMLButtonElement>('export-copy').disabled = !text;
  }
  private setPreview(svg: string, poster?: string): void {
    this.release();
    const show = (image: HTMLImageElement, source: string): void => {
      const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }));
      this.previewUrls.push(url);
      image.src = url;
    };
    show(this.preview, svg);
    if (poster) show(this.posterPreview, poster);
    element('export-poster-figure').hidden = !poster;
  }
  private release(): void {
    for (const url of this.previewUrls) URL.revokeObjectURL(url);
    this.previewUrls = [];
    this.preview.removeAttribute('src');
    this.posterPreview.removeAttribute('src');
    element('export-poster-figure').hidden = true;
  }
  private save(output: Output | null): void {
    if (!output) return;
    this.options.download(output.filename, output.text, output.type);
    if (this.format === 'svg') this.session.lastExport = this.clip.value;
    this.options.announce(`Export download started · ${output.filename}`);
  }
}
