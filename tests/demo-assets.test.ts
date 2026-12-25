import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DEMO_DIRECTORY, demoAssets } from '../scripts/demo-assets.ts';
import { decodeProject } from '../src/project/codec.ts';
import { decodeRuntimeAsset } from '../src/runtime/asset.ts';

test('committed demo assets are current and decode through the public codecs', async () => {
  for (const [name, text] of Object.entries(demoAssets())) {
    assert.equal(await readFile(`${DEMO_DIRECTORY}/${name}`, 'utf8'), text, `${name} is stale: run npm run demo:assets`);
  }
  decodeProject(await readFile(`${DEMO_DIRECTORY}/weighted-arm.rigleaf-project.json`, 'utf8'));
  decodeRuntimeAsset(await readFile(`${DEMO_DIRECTORY}/weighted-arm.rigleaf.json`, 'utf8'));
});
