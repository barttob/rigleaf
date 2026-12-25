import { mkdir, writeFile } from 'node:fs/promises';
import { armProject } from './arm-asset.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import { encodeProject } from '../src/project/codec.ts';
import { compileRuntimeAsset, encodeRuntimeAsset } from '../src/runtime/asset.ts';

export const DEMO_DIRECTORY = 'examples/assets';
/** The committed demo set: editable project, runtime JSON, baked animated SVGs (loop and adaptive) and poster,
 * all produced from the same acceptance arm project through the public codecs and exporters. */
export function demoAssets(): Readonly<Record<string, string>> {
  const project = armProject(), asset = compileRuntimeAsset(project);
  return {
    'weighted-arm.rigleaf-project.json': encodeProject(project),
    'weighted-arm.rigleaf.json': encodeRuntimeAsset(asset),
    'weighted-arm-bend.svg': bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30 }),
    'weighted-arm-bend-adaptive.svg': bakeAnimatedSvg(asset, { clip: 'Bend', fps: 60, tolerance: 0.1 }),
    'weighted-arm-raise-once.svg': bakeAnimatedSvg(asset, { clip: 'Raise', fps: 30, loop: false }),
    'weighted-arm-poster.svg': bakePosterSvg(asset, { clip: 'Bend', time: 1 }),
  };
}
if (import.meta.main) {
  await mkdir(DEMO_DIRECTORY, { recursive: true });
  for (const [name, text] of Object.entries(demoAssets())) await writeFile(`${DEMO_DIRECTORY}/${name}`, text);
  console.log(`Demo assets written to ${DEMO_DIRECTORY}/`);
}
