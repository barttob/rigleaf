import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { AnimationClip } from '../src/animation/clips.ts';
import type { PointerAction, StateMachine } from '../src/animation/state-machine.ts';
import { bakeAnimatedSvg } from '../src/export/bake.ts';
import { parsePath } from '../src/import/path.ts';
import { IDENTITY, transform } from '../src/math/affine.ts';
import type { ProjectArtboard, ProjectFile } from '../src/project/types.ts';
import { EMPTY_RIG } from '../src/rig/authoring.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';
import type { GroupNode, PathNode, SceneNode } from '../src/scene/types.ts';
import { armAssetJson, armProject } from './arm-asset.ts';

/** What to try by hand, because emulation cannot show it. */
export const DEVICE_CHECKS = [
  { id: 'tap', title: 'Buttons react to a tap or click', steps: 'Tap each button a few times. It should shrink while held, its light should switch on or off, and only its own count should go up by one per tap.' },
  { id: 'fast', title: 'Quick taps all count', steps: 'Tap one button ten times quickly. Its count should go up by ten, and the page should not zoom.' },
  { id: 'slide-off', title: 'Sliding off cancels', steps: 'Hold a button, slide sideways off it, then let go. The button should spring back, and the count should stay the same.' },
  { id: 'scroll', title: 'The page scrolls from a button', steps: 'Touch only: put a finger on a button and scroll the page up or down. The page should scroll, the button should spring back, and presses and releases should end up equal.' },
  { id: 'hover', title: 'Hovering with a mouse', steps: 'Mouse only: a button should turn lighter under the pointer, the pointer should become a hand, and both should end when you move away.' },
  { id: 'look', title: 'The arm looks right', steps: 'It should bend smoothly at the elbow without gaps, flicker or jagged edges, and the hand should stay attached.' },
  { id: 'speed', title: 'The arm moves smoothly', steps: 'Press Measure speed and wait three seconds. Answer Works if the movement looks smooth to you.' },
  { id: 'svg', title: 'Both SVGs play', steps: 'The two small arms should bend like the large one, and look sharp.' },
  { id: 'rotate', title: 'Rotating the device', steps: 'Phone or tablet: turn it on its side and back. Everything should fit the new width, stay sharp and keep moving, and the buttons should still react where you touch them.' },
  { id: 'zoom', title: 'Zooming in', steps: 'Pinch to zoom, or use the browser zoom. Tap a button: it should react exactly where you touch it.' },
  { id: 'background', title: 'Leaving and coming back', steps: 'Switch to another app or tab for ten seconds, then return. The arm should carry on where it stopped, not jump or race.' },
  { id: 'reduced', title: 'Reduced motion', steps: 'Turn on Reduce Motion in the device settings (iPhone: Accessibility → Motion; Android: Accessibility → Remove animations), then reload this page. The large arm should wait for Play, and the buttons should still react.' },
] as const;

const { paint } = armProject().artboards[0]!.document.scene.root;
const node = (id: string, name: string) => ({ id, sourceId: null, name, transform: IDENTITY, opacity: 1, visible: true, locked: false, paint, clipPath: null });
const shape = (id: string, name: string, fill: string, data: string): PathNode => ({ ...node(id, name), kind: 'path', sourceKind: 'path', paint: { ...paint, fill }, commands: parsePath(data) });
const group = (id: string, name: string, children: readonly SceneNode[], rest: Partial<GroupNode> = {}): GroupNode => ({ ...node(id, name), kind: 'group', children, ...rest });
function artboard(id: string, name: string, width: number, height: number, children: readonly SceneNode[], usedNodeIds: readonly string[], stateMachine: StateMachine, clips: readonly AnimationClip[] = []): ProjectArtboard {
  return { id, name, source: { filename: `${name}.svg`, originalSource: '<svg/>' }, editor: { ...armProject().artboards[0]!.editor, mode: 'setup', expanded: ['root'], timeline: { clipId: null, seconds: 0, fps: 30, speed: 1, loop: true } },
    document: { scene: { width, height, viewBox: { minX: 0, minY: 0, width, height }, preserveAspectRatio: 'xMidYMid meet', title: '', description: '', clipPaths: [], linearGradients: [], root: group('root', 'Artwork', children) },
      rig: EMPTY_RIG, bindings: [], weightedBindings: [], clips, stateMachine, ids: { nextNode: 1, nextBone: 1, nextClip: 1, usedNodeIds: ['root', ...usedNodeIds] } } };
}
const held = (id: string, ...tracks: AnimationClip['tracks']): AnimationClip => ({ id, name: id, duration: 1, tracks });
const color = (target: string, value: number): AnimationClip['tracks'][number] => ({ target: 'artwork', id: target, property: 'fill', keys: [{ time: 0, value }] });
const scale = (property: 'scaleX' | 'scaleY'): AnimationClip['tracks'][number] => ({ target: 'artwork', id: 'all', property, keys: [{ time: 0, value: 0.88 }], pivot: { x: 45, y: 30 } });

/** One button, placed three times: its own state machine shows hovering and pressing, and a layer keeps its light.
 * The outer artboard reports clicks per button, and every press and release, to the page. */
export function buttonsProject(): ProjectFile {
  const send = (on: PointerAction['on'], input: string, value: boolean | 'flip'): PointerAction => ({ node: 'all', on, send: { kind: 'toggle', input, value } });
  const button = artboard('artboard-1', 'Button', 90, 60, [group('all', 'Button', [
    shape('face', 'Face', '#2a6fdb', 'M12 2 H78 C84 2 88 6 88 12 V48 C88 54 84 58 78 58 H12 C6 58 2 54 2 48 V12 C2 6 6 2 12 2 Z'),
    shape('light', 'Light', '#123a78', 'M57 30 A12 12 0 1 1 33 30 A12 12 0 1 1 57 30 Z')])], ['all', 'face', 'light'], {
    initial: 'Idle', inputs: [{ name: 'over', kind: 'toggle', value: false }, { name: 'down', kind: 'toggle', value: false }, { name: 'lit', kind: 'toggle', value: false }],
    states: [{ name: 'Idle', clip: null, loop: true }, { name: 'Hover', clip: 'hover', loop: true }, { name: 'Pressed', clip: 'pressed', loop: true }],
    transitions: [{ from: null, to: 'Pressed', when: { kind: 'toggle', input: 'down', value: true }, duration: 0.08 }, { from: 'Pressed', to: 'Hover', when: { kind: 'toggle', input: 'down', value: false }, duration: 0.15 },
      { from: 'Idle', to: 'Hover', when: { kind: 'toggle', input: 'over', value: true }, duration: 0.15 }, { from: 'Hover', to: 'Idle', when: { kind: 'toggle', input: 'over', value: false }, duration: 0.15 }],
    layers: [{ name: 'Light', initial: 'Off', states: [{ name: 'Off', clip: null, loop: true }, { name: 'On', clip: 'lit', loop: true }],
      transitions: [{ from: 'Off', to: 'On', when: { kind: 'toggle', input: 'lit', value: true }, duration: 0.1 }, { from: 'On', to: 'Off', when: { kind: 'toggle', input: 'lit', value: false }, duration: 0.1 }] }],
    pointers: [send('enter', 'over', true), send('leave', 'over', false), send('press', 'down', true), send('release', 'down', false), send('click', 'lit', 'flip')],
  }, [held('hover', color('face', 0x5b9bff)), held('pressed', color('face', 0x1d56b0), scale('scaleX'), scale('scaleY')), held('lit', color('light', 0xffd84a))]);
  const names = [1, 2, 3], report = (target: string, on: PointerAction['on'], input: string): PointerAction => ({ node: target, on, send: { kind: 'trigger', input } });
  const panel = artboard('artboard-2', 'Panel', 320, 120, names.map(n => group(`button-${n}`, `Button ${n}`, [], { transform: transform(10 + (n - 1) * 105, 30),
    component: { artboardId: 'artboard-1', clip: null, loop: true, speed: 1, start: 0, states: { links: [] } } })), names.map(n => `button-${n}`), {
    initial: 'Rest', states: [{ name: 'Rest', clip: null, loop: true }], transitions: [], inputs: [...names.map(n => `click ${n}`), 'press', 'release'].map(name => ({ name, kind: 'trigger' as const })),
    pointers: names.flatMap(n => [report(`button-${n}`, 'click', `click ${n}`), report(`button-${n}`, 'press', 'press'), report(`button-${n}`, 'release', 'release')]) });
  // The player shows the first artboard unless told otherwise.
  return { ...armProject(), name: 'Buttons', activeArtboardId: 'artboard-2', nextArtboard: 3, artboards: [panel, button] };
}

/** One page without any other files, so it also works from a file host or a static server. */
export async function deviceTestPage(): Promise<string> {
  const bundle = await build({ entryPoints: ['src/player/device-test.ts'], bundle: true, format: 'esm', target: 'es2023', minify: true, write: false, legalComments: 'none', logLevel: 'warning' });
  const arm = armAssetJson(), svg = bakeAnimatedSvg(decodeRuntimeAsset(arm), { clip: 'Bend', fps: 30, tolerance: 0.1 });
  const data = (id: string, json: string): string => `<script type="application/json" id="${id}">${json.replaceAll('<', '\\u003c')}</script>`;
  const parts: Readonly<Record<string, string>> = {
    '<!--SVG-->': svg,
    'SVG_URL': `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
    '<!--DATA-->': [data('checks', JSON.stringify(DEVICE_CHECKS)), data('buttons-asset', encodeRuntimeAsset(compileRuntimeAsset(buttonsProject()))), data('arm-asset', arm),
      `<script type="module">${bundle.outputFiles[0]!.text}</script>`].join('\n'),
  };
  return (await readFile('player/device-test.html', 'utf8')).replace(/<!--SVG-->|SVG_URL|<!--DATA-->/g, part => parts[part]!);
}

const MAX_RESULTS = 65_536;
export interface DeviceTestServer { readonly port: number; close(): Promise<void> }
/** Serves only that page and takes its results. Nothing else in the project can be reached, because phones need this
 * server on the local network. */
export async function startDeviceTestServer(port: number, host: string, receive: (results: string) => Promise<void>): Promise<DeviceTestServer> {
  const page = await deviceTestPage();
  const server = createServer((request, response) => {
    const answer = (status: number, text: string, type = 'text/plain'): void => { response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' }).end(text); };
    if (request.method === 'GET' && request.url === '/') { answer(200, page, 'text/html'); return; }
    if (request.method !== 'POST' || request.url !== '/results') { answer(404, 'Not found'); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_RESULTS) chunks.push(chunk);
    });
    request.on('end', () => {
      if (size > MAX_RESULTS) { answer(413, 'Too large'); return; }
      let results: string;
      try { results = JSON.stringify(JSON.parse(Buffer.concat(chunks).toString('utf8')), null, 2); }
      catch { answer(400, 'Expected JSON'); return; }
      receive(results).then(() => answer(200, 'Saved'), (error: unknown) => { console.error(error); answer(500, 'Could not save'); });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { port: (server.address() as AddressInfo).port, close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) };
}
if (import.meta.main) {
  const directory = '.proof/device-results';
  await mkdir(directory, { recursive: true });
  await writeFile('.proof/device-test.html', await deviceTestPage());
  const { port } = await startDeviceTestServer(2140, '0.0.0.0', async results => {
    const file = `${directory}/${new Date().toISOString().replaceAll(':', '-')}.json`;
    await writeFile(file, results);
    console.log(`Results saved: ${file}`);
  });
  const addresses = Object.values(networkInterfaces()).flatMap(entries => entries ?? []).filter(({ family, internal, address }) => family === 'IPv4' && !internal && !address.startsWith('169.254.'));
  console.log(['Rigleaf device test', `  This computer: http://localhost:${port}/`, ...addresses.map(({ address }) => `  Same Wi-Fi:    http://${address}:${port}/`),
    'Anyone on this network can open the page while this runs. Press Ctrl+C to stop.'].join('\n'));
}
