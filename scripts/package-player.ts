import { build, type Plugin } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

async function filesIn(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isFile()).map(entry => relative(directory, join(entry.parentPath, entry.name)));
}
/** Bring `directory` to exactly `files`. Unchanged files stay untouched and changed ones are swapped whole, so a page
 * or test loading the package during a rebuild never finds a missing or half-written module. */
async function publish(directory: string, files: ReadonlyMap<string, Uint8Array>): Promise<void> {
  for (const [name, contents] of files) {
    const path = join(directory, name), current = await readFile(path).catch(() => null);
    if (current?.equals(contents)) continue;
    await mkdir(dirname(path), { recursive: true });
    const next = `${path}.${process.pid}.tmp`;
    await writeFile(next, contents);
    await rename(next, path);
  }
  for (const name of await filesIn(directory)) if (!files.has(name) && !name.endsWith('.tmp')) await rm(join(directory, name), { force: true });
}

/** Playback reads stored outlines and never unions strokes, but Clipper is CommonJS, so esbuild keeps it in case loading
 * it has side effects. It has none; marking that drops it unless playback code starts to call it. */
const dropUnusedClipper: Plugin = { name: 'drop-unused-clipper', setup(bundle) {
  bundle.onResolve({ filter: /^clipper-lib$/ }, () => ({ path: fileURLToPath(import.meta.resolve('clipper-lib')), sideEffects: false }));
} };

/** Builds packages/player: minified ESM (shared chunk, React external) plus declarations. */
export async function packagePlayer(): Promise<{ readonly bytes: number; readonly gzip: number }> {
  const dist = resolve('packages/player/dist');
  const output = await build({ entryPoints: { index: 'src/player/index.ts', react: 'src/player/react.ts' }, bundle: true, splitting: true,
    format: 'esm', target: 'es2023', minify: true, sourcemap: true, external: ['react'], outdir: dist, write: false,
    chunkNames: 'chunks/[name]-[hash]', logLevel: 'warning', legalComments: 'none', plugins: [dropUnusedClipper] });
  await publish(dist, new Map(output.outputFiles.map(file => [relative(dist, file.path), file.contents])));
  const types = await mkdtemp(join(tmpdir(), 'rigleaf-types-'));
  try {
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.player.json', '--outDir', types], { stdio: 'inherit' });
    const files = new Map<string, Uint8Array>();
    for (const name of await filesIn(types)) files.set(name, await readFile(join(types, name)));
    await publish(resolve('packages/player/types'), files);
  } finally { await rm(types, { recursive: true, force: true }); }
  // The examples consume the built package exactly as an app would (no .ts-extension imports).
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'examples'], { stdio: 'inherit' });
  // Size of everything a plain-HTML page loads: index.js plus its shared chunk.
  const meta = await build({ entryPoints: ['src/player/index.ts'], bundle: true, format: 'esm', target: 'es2023', minify: true, write: false, legalComments: 'none', plugins: [dropUnusedClipper] });
  const code = meta.outputFiles[0]!.contents;
  return { bytes: code.byteLength, gzip: gzipSync(code).byteLength };
}
if (import.meta.main) {
  const size = await packagePlayer();
  console.log(`@rigleaf/player built: ${size.bytes} bytes minified, ${size.gzip} bytes gzip (core, without React wrapper)`);
}
