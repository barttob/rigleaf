import { build } from 'esbuild';
import { access, readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { applyAnimation } from '../src/ai/animation-recipe.ts';
import { describeArtboard, message, RecipeError, round, SceneMap } from '../src/ai/layers.ts';
import { buildRig } from '../src/ai/rig-recipe.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { ArtworkWorkspace } from '../src/editor/workspace.ts';
import { bakePosterSvg } from '../src/export/bake.ts';
import type { Point } from '../src/math/affine.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';
import { evaluateRig } from '../src/rig/authoring.ts';
import { compileRuntimeAsset } from '../src/runtime/asset.ts';
import type { SceneNode, SvgImportResult } from '../src/scene/types.ts';

const USAGE = `Usage:
  npm run ai -- inspect <art.svg | project.riglf.json>
  npm run ai -- rig <art.svg> <recipe.rig.json> <out.riglf.json> [--force]
  npm run ai -- animate <project.riglf.json> <recipe.animation.json> <out.riglf.json> [--force] [--frames 12]
--force replaces an existing output file.`;
const TEST_ANGLE = 30;
const LAYERS_PER_SHEET = 48;
declare global { interface Window { RiglfRecipeImport: { importSvg(source: string): SvgImportResult } } }

interface Cell { readonly label: string; readonly svg: string; readonly overlay?: string; readonly span?: number }
function escape(text: string): string { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
async function readRecipe(path: string): Promise<unknown> {
  const source = await readFile(path, 'utf8');
  try { return JSON.parse(source); } catch (error) { throw new Error(`${path} is not valid JSON: ${message(error)}`); }
}
function activeBoard(project: ProjectFile): ProjectArtboard { return project.artboards.find(board => board.id === project.activeArtboardId)!; }

/** The importer needs an XML DOM, so it runs in the same headless browser that takes the pictures. */
async function importArtwork(browser: Browser, path: string): Promise<Extract<SvgImportResult, { status: 'ready' }>> {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../src/import/svg.ts', import.meta.url))],
    bundle: true, write: false, format: 'iife', globalName: 'RiglfRecipeImport', platform: 'browser', target: 'es2023', logLevel: 'warning' });
  const page = await browser.newPage();
  try {
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const result = await page.evaluate(source => window.RiglfRecipeImport.importSvg(source), await readFile(path, 'utf8'));
    if (result.status === 'blocked') throw new RecipeError([`${path} cannot be imported:`,
      ...result.report.filter(issue => issue.severity === 'error').map(issue => `- ${issue.location}: ${issue.message} ${issue.suggestion}`)]);
    return result;
  } finally { await page.close(); }
}
/** One PNG with a labelled picture per cell. */
async function sheet(browser: Browser, path: string, title: string, cells: readonly Cell[], width: number): Promise<void> {
  const image = (svg: string): string => `<img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">`;
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  try {
    await page.setContent(`<style>body{margin:0;padding:12px;width:max-content;max-width:1176px;background:#fff;font:14px sans-serif;color:#111}
      h1{font-size:16px;margin:0 0 8px}main{display:flex;flex-wrap:wrap;gap:8px}figure{margin:0}
      figure div{position:relative;background:#d8dde3}img{display:block;width:100%}img+img{position:absolute;inset:0}figcaption{padding:2px 0;overflow-wrap:anywhere}</style>
      <h1>${escape(title)}</h1><main>${cells.map(cell => `<figure style="width:${width * (cell.span ?? 1)}px"><div>${image(cell.svg)}${cell.overlay ? image(cell.overlay) : ''}</div><figcaption>${escape(cell.label)}</figcaption></figure>`).join('')}</main>`);
    await page.evaluate(() => Promise.all([...document.images].map(item => item.decode())));
    await page.screenshot({ path, fullPage: true });
  } finally { await page.close(); }
  console.log(`Picture: ${path}`);
}
function poster(project: ProjectFile, clip: string | null = null, time = 0): string {
  return bakePosterSvg(compileRuntimeAsset({ ...project, artboards: [activeBoard(project)] }), { clip, time });
}
function overlaySvg(board: ProjectArtboard, content: string): string {
  const { width, height } = board.document.scene;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${content}</svg>`;
}
/** Coordinate grid in the units recipes use. */
function grid(board: ProjectArtboard): string {
  const { scene, rig, bindings } = board.document, { width, height, viewBox } = scene, map = new SceneMap(scene, rig, bindings), size = Math.max(width, height) / 70;
  const raw = Math.max(viewBox.width, viewBox.height) / 20, power = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map(n => n * power).find(n => n >= raw)!;
  const line = (a: Point, b: Point, label: string): string => {
    const p = map.toArtboard(a), q = map.toArtboard(b);
    return `<path d="M${p.x} ${p.y}L${q.x} ${q.y}" stroke="#0050ff" stroke-opacity=".45" stroke-width="${size / 9}"/><text x="${p.x + size / 4}" y="${p.y + size}" font-size="${size}" font-family="sans-serif" fill="#0030c0" stroke="#fff" stroke-width="${size / 5}" paint-order="stroke">${label}</text>`;
  };
  const { minX, minY } = viewBox, maxX = minX + viewBox.width, maxY = minY + viewBox.height;
  let result = '';
  for (let x = Math.ceil(minX / step) * step; x <= maxX; x += step) result += line({ x, y: minY }, { x, y: maxY }, String(round(x, 6)));
  for (let y = Math.ceil(minY / step) * step; y <= maxY; y += step) result += line({ x: minX, y }, { x: maxX, y }, String(round(y, 6)));
  return result;
}
function skeleton(board: ProjectArtboard): string {
  const { rig, scene: { width, height } } = board.document, size = Math.max(width, height) / 90;
  const targets = new Set(rig.bones.flatMap(bone => bone.ik ? [bone.ik.targetId] : []));
  return evaluateRig(rig, 'setup').map(({ id, start, end, name }) => targets.has(id)
    // Targets lie on the limb's tip, so they are drawn as a cross-hair with the name below the joint.
    ? `<circle cx="${start.x}" cy="${start.y}" r="${size}" fill="none" stroke="#fff" stroke-width="${size * .5}"/><circle cx="${start.x}" cy="${start.y}" r="${size}" fill="none" stroke="#0a7d32" stroke-width="${size * .3}"/>`
      + `<text x="${start.x}" y="${start.y + size * 2.6}" text-anchor="middle" font-size="${size * 1.3}" font-family="sans-serif" fill="#065c24" stroke="#fff" stroke-width="${size * .3}" paint-order="stroke">${escape(name)}</text>`
    : `<path d="M${start.x} ${start.y}L${end.x} ${end.y}" stroke="#fff" stroke-width="${size * .7}" stroke-linecap="round"/><path d="M${start.x} ${start.y}L${end.x} ${end.y}" stroke="#d6006c" stroke-width="${size * .35}" stroke-linecap="round"/>`
    + `<circle cx="${start.x}" cy="${start.y}" r="${size * .5}" fill="#fff" stroke="#d6006c" stroke-width="${size * .25}"/>`
    + `<text x="${(start.x + end.x) / 2 + size * .6}" y="${(start.y + end.y) / 2}" font-size="${size * 1.3}" font-family="sans-serif" fill="#8a0045" stroke="#fff" stroke-width="${size * .3}" paint-order="stroke">${escape(name)}</text>`).join('');
}
function stem(path: string): string { return path.replace(/(?:\.riglf)?\.json$|\.svg$/i, ''); }

async function inspect(browser: Browser, path: string): Promise<void> {
  let project: ProjectFile;
  if (/\.svg$/i.test(path)) {
    const { scene, originalSource } = await importArtwork(browser, path), workspace = new ArtworkWorkspace();
    workspace.add(new ArtworkDocument(scene), basename(path), { filename: basename(path), originalSource });
    project = workspace.capture();
  } else project = decodeProject(await readFile(path, 'utf8'));
  const board = activeBoard(project), map = new SceneMap(board.document.scene, board.document.rig, board.document.bindings);
  if (project.artboards.length > 1) console.log(`Artboards: ${project.artboards.map(item => item.name).join(', ')}. Showing the active one.`);
  console.log(describeArtboard(board));
  await sheet(browser, `${stem(path)}.inspect.png`, 'Artwork with drawing coordinates', [
    { label: 'Coordinates for recipes', svg: poster(project), overlay: overlaySvg(board, grid(board) + skeleton(board)) }], 1100);
  // One picture per shape, everything else faded: unnamed paths are otherwise impossible to tell apart.
  const leaves = map.leaves(board.document.scene.root).filter(node => map.visible(node.id));
  const focus = (node: SceneNode, id: string): SceneNode => node.kind === 'group'
    ? { ...node, children: node.children.map(child => focus(child, id)) } : node.id === id ? node : { ...node, opacity: node.opacity * 0.08 };
  const cells = leaves.map((leaf): Cell => {
    const { document } = board, root = focus(document.scene.root, leaf.id);
    if (root.kind !== 'group') throw new Error('The artwork root must be a group');
    return { label: map.ref(leaf.id), svg: poster({ ...project, artboards: project.artboards.map(item => item === board ? { ...board, document: { ...document, scene: { ...document.scene, root }, bindings: [], weightedBindings: [], clips: [] } } : item) }) };
  });
  for (let i = 0; i < cells.length; i += LAYERS_PER_SHEET) {
    await sheet(browser, `${stem(path)}.layers-${i / LAYERS_PER_SHEET + 1}.png`, 'Shapes by layer name, back to front', cells.slice(i, i + LAYERS_PER_SHEET), 188);
  }
}

async function save(path: string, project: ProjectFile): Promise<void> {
  await writeFile(path, encodeProject(project));
  console.log(`Project: ${path}`);
}
function report(warnings: readonly string[]): void {
  console.log(warnings.length ? `Warnings:\n${warnings.map(warning => `- ${warning}`).join('\n')}` : 'No warnings.');
}

async function rig(browser: Browser, art: string, recipe: string, out: string): Promise<void> {
  const { scene, originalSource } = await importArtwork(browser, art);
  const { project, warnings } = buildRig(scene, { filename: basename(art), originalSource }, await readRecipe(recipe));
  await save(out, project);
  // Turn every bone once, so wrong attachments and bad bends show before any animation exists.
  // IK would hide a turn, so it is off for those pictures and each limb gets one of its own.
  const board = activeBoard(project), { bones } = board.document.rig, evaluated = new Map(evaluateRig(board.document.rig, 'setup').map(bone => [bone.id, bone]));
  const map = new SceneMap(board.document.scene, board.document.rig, []), limbs = bones.filter(bone => bone.ik), targets = new Set(limbs.map(bone => bone.ik!.targetId));
  const off = Object.fromEntries(limbs.map(bone => [bone.name, { ikBlend: [[0, 0]] }]));
  const tests = [...bones.filter(bone => !targets.has(bone.id)).map(bone => ({ clip: `${bone.name} +${TEST_ANGLE}°`, bones: { ...off, [bone.name]: { ...off[bone.name], rotate: [[0, TEST_ANGLE]] } } })),
    ...limbs.map(bone => {
      const target = evaluated.get(bone.ik!.targetId)!, joint = map.fromArtboard(evaluated.get(bone.parentId!)!.start), from = map.fromArtboard(target.start);
      return { clip: `${target.name} moved closer`, bones: { [bone.name]: { ikBlend: [[0, 1]] }, [target.name]: { move: [[0, [(joint.x - from.x) * 0.3, (joint.y - from.y) * 0.3]]] } } };
    })];
  const tested = applyAnimation(project, { clips: tests.map(({ clip, bones }) => ({ name: clip, duration: 1, loop: false, bones })) });
  report([...warnings, ...tested.warnings]);
  await sheet(browser, `${stem(out)}.rig.png`, `Skeleton, then each bone turned ${TEST_ANGLE}° clockwise${limbs.length ? ' (IK off), then each IK target moved toward its limb' : ''}`, [
    { label: 'Rest', svg: poster(project), overlay: overlaySvg(board, skeleton(board)), span: 2 },
    ...tests.map(({ clip }) => ({ label: clip, svg: poster(tested.project, clip) }))], 284);
}

async function animate(browser: Browser, input: string, recipe: string, out: string, frames: number): Promise<void> {
  const result = applyAnimation(decodeProject(await readFile(input, 'utf8')), await readRecipe(recipe));
  await save(out, result.project);
  report(result.warnings);
  const clips = activeBoard(result.project).document.clips;
  for (const id of result.clipIds) {
    const clip = clips.find(item => item.id === id)!;
    const cells = Array.from({ length: frames }, (_, i): Cell => {
      const time = clip.duration * i / (frames - 1);
      return { label: `${round(time, 2)} s`, svg: poster(result.project, id, time) };
    });
    await sheet(browser, `${stem(out)}.${clip.name.replace(/[^\p{L}\p{N}_-]+/gu, '-')}.png`, `${clip.name}, ${clip.duration} s`, cells, 284);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { force: { type: 'boolean', default: false }, frames: { type: 'string', default: '12' } } });
  const [command, ...paths] = positionals, frames = Number(values.frames);
  if (!((command === 'inspect' && paths.length === 1) || ((command === 'rig' || command === 'animate') && paths.length === 3))) throw new Error(USAGE);
  if (!Number.isInteger(frames) || frames < 2 || frames > 60) throw new Error('--frames must be a whole number within 2–60');
  const [first, second, out] = paths as [string, string, string];
  if (command !== 'inspect') {
    if (!/\.json$/i.test(out)) throw new Error('The output file must end in .riglf.json');
    if (!values.force && await access(out).then(() => true, () => false)) throw new Error(`${out} already exists. It may hold work saved from the editor; choose another name, or add --force to replace it.`);
  }
  const browser = await chromium.launch();
  try {
    if (command === 'inspect') await inspect(browser, first);
    else if (command === 'rig') await rig(browser, first, second, out);
    else await animate(browser, first, second, out, frames);
  } finally { await browser.close(); }
}
try { await main(); }
catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
