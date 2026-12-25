import { context } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { armAssetJson } from './arm-asset.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import { decodeRuntimeAsset } from '../src/runtime/asset.ts';
import { packagePlayer } from './package-player.ts';

export interface PlayerServer { readonly url: string; close(): Promise<void> }
/** Serves the player page (/player/) and the examples (/examples/html/, /examples/react/, /examples/svg/, /examples/kitchen/).
 * Builds packages/player first and writes the example arm asset, its baked SVG and poster to .proof/. */
export async function startPlayerServer(port = 0): Promise<PlayerServer> {
  await mkdir('.proof', { recursive: true });
  const json = armAssetJson(), asset = decodeRuntimeAsset(json);
  await writeFile('.proof/arm.rigleaf.json', json);
  // Baked companions for the poster / reduced-motion examples.
  await writeFile('.proof/arm-bend.svg', bakeAnimatedSvg(asset, { clip: 'Bend' }));
  await writeFile('.proof/arm-poster.svg', bakePosterSvg(asset));
  await packagePlayer();
  // The React example resolves @rigleaf/player through node_modules to the built package.
  const build = await context({entryPoints:{player:'src/player/demo.ts','react-example':'examples/react/main.ts'},bundle:true,format:'esm',
    target:'es2023',outdir:'.proof',sourcemap:true,logLevel:'warning',define:{'process.env.NODE_ENV':'"production"'}});
  try {
    const server = await build.serve({host:'127.0.0.1',port,servedir:'.'});
    return {url:`http://127.0.0.1:${server.port}/player/`,close:() => build.dispose()};
  } catch (error) { await build.dispose(); throw error; }
}
if (import.meta.main) {
  const server = await startPlayerServer(2138);
  console.log('Rigleaf player: '+server.url);
  const close = () => { void server.close().then(() => process.exit(0)); };
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
}
