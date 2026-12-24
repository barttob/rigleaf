import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armProject } from '../scripts/arm-asset.ts';
import { blendClipValues, sampleTrack, type AnimationClip, type Track } from '../src/animation/clips.ts';
import { drawOrder, evaluateAnimationPreview, sampleAnimation } from '../src/animation/preview.ts';
import { ArtworkDocument } from '../src/editor/document.ts';
import { bakeAnimatedSvg, bakePosterSvg } from '../src/export/bake.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';
import { hexColor, mixColor, recolor, solidColor } from '../src/scene/color.ts';

const track = (id: string, property: 'fill' | 'stroke' | 'order' | 'x', ...keys: readonly [number, number][]): Track =>
  ({ target: 'artwork', id, property, keys: keys.map(([time, value]) => ({ time, value, ...(property === 'order' ? { easing: 'stepped' as const } : {}) })) });
/** Children back to front: node-3 marker (#3a9d5d), node-1 weighted arm (#d9825b), node-2 gradient hand with a #5a2e1c stroke. */
function project(tracks: readonly Track[], duration = 2): ProjectFile {
  const source = armProject(), board = source.artboards[0]!;
  const clips: AnimationClip[] = [{ id: 'clip-1', name: 'Look', duration, tracks }, { id: 'clip-2', name: 'Plain', duration, tracks: [track('node-3', 'x', [0, 0])] }];
  return { ...source, artboards: [{ ...board, document: { ...board.document, clips } }] };
}

test('solid paints parse to the color browsers show and keep their own opacity when recolored', () => {
  for (const [paint, rgb, alpha] of [
    ['RebeccaPurple', 0x663399, 1], ['#0f8', 0x00ff88, 1], ['#0f88', 0x00ff88, 0x88 / 255], ['#12345680', 0x123456, 0x80 / 255],
    ['rgb(1, 2, 3)', 0x010203, 1], ['rgba(255,0,10,.25)', 0xff000a, 0.25], ['rgb(100% 0% 50% / 40%)', 0xff0080, 0.4],
    ['hsl(120, 100%, 25%)', 0x008000, 1], ['hsla(-0.5turn 100% 50% / 0.5)', 0x00ffff, 0.5], ['transparent', 0, 0],
  ] as const) assert.deepEqual(solidColor(paint), { rgb, alpha }, paint);
  for (const paint of [null, 'url(#gradient-0)', 'currentcolor', '#12345', 'rgb(1,2)']) assert.equal(solidColor(paint), null, String(paint));
  assert.equal(recolor('red', 0x00ff0a), '#00ff0a');
  assert.equal(recolor('rgba(1,2,3,0.5)', 0x00ff0a), 'rgba(0,255,10,0.5)');
  assert.equal(hexColor(mixColor(0xff0000, 0x0000ff, 0.5)), '#800080');
});

test('colors mix per channel, leave untouched paint text alone and recolor only their own weighted layer', () => {
  const file = project([track('node-1', 'fill', [0, 0xd9825b], [1, 0x0000ff]), track('node-2', 'stroke', [0, 0xffffff])]);
  const doc = file.artboards[0]!.document, asset = compileRuntimeAsset(file);
  const rigid = new Map(doc.bindings.map(item => [item.nodeId, item])), weighted = new Map(doc.weightedBindings.map(item => [item.nodeId, item]));
  for (const [time, fill] of [[0, undefined], [0.5, '#6d41ad'], [1, '#0000ff'], [2, '#0000ff']] as const) {
    const frame = evaluateAnimationPreview(doc.scene, doc.rig, rigid, weighted, doc.clips[0]!, time), arm = frame.artwork.get('node-1')!;
    assert.equal(arm.fill, fill);
    assert.equal(arm.stroke, undefined);
    assert.equal(frame.artwork.get('node-2')!.stroke, '#ffffff');
    assert.equal('fill' in frame.artwork.get('node-3')!, false);
    assert.deepEqual(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', time).artwork, frame.artwork);
  }
});

test('draw order passes exactly the keyed number of siblings and always switches at its key', () => {
  const layers = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  const order = (shifts: Record<string, number>): string => drawOrder(layers, new Map(Object.entries(shifts).map(([id, shift]) =>
    [id, { transform: [1, 0, 0, 1, 0, 0] as const, world: [1, 0, 0, 1, 0, 0] as const, opacity: 1, order: shift }]))).map(layer => layer.id).join('');
  assert.equal(drawOrder(layers, new Map()), layers);
  for (const [shifts, expected] of [[{ a: 1 }, 'bacd'], [{ a: 2 }, 'bcad'], [{ a: 99 }, 'bcda'], [{ d: -1 }, 'abdc'], [{ d: -3 }, 'dabc'],
    [{ a: 1, d: -1 }, 'badc'], [{ a: 3, b: 2 }, 'cdab']] as const) assert.equal(order(shifts), expected, JSON.stringify(shifts));
  const asset = compileRuntimeAsset(project([track('node-3', 'order', [0, 0], [1, 2])]));
  assert.equal(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 0.999).artwork.get('node-3')!.order, undefined);
  assert.equal(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 1).artwork.get('node-3')!.order, 2);
});

test('crossfades mix colors and switch draw order halfway', () => {
  const doc = project([track('node-1', 'fill', [0, 0x000000]), track('node-3', 'order', [0, 2])]).artboards[0]!.document;
  const look = sampleAnimation(doc.scene, doc.rig, doc.clips[0]!, 0), plain = sampleAnimation(doc.scene, doc.rig, doc.clips[1]!, 0);
  const at = (weight: number) => blendClipValues(look, plain, weight).artwork;
  assert.equal(at(0.5)['node-1']!.fill, mixColor(0x000000, 0xd9825b, 0.5));
  assert.deepEqual([0.49, 0.5].map(weight => at(weight)['node-3']!.order), [2, undefined]);
});

function editing(): { doc: ArtworkDocument; clip: string } {
  const doc = ArtworkDocument.fromProject(project([]).artboards[0]!);
  return { doc, clip: doc.clips[0]!.id };
}

test('keying colors and order follows document rules, history and rest edits', () => {
  const { doc, clip } = editing();
  doc.insertKey(clip, 'artwork', 'node-1', 'fill', 1, 0x336699, { kind: 'cubic', x1: 0.3, y1: -0.5, x2: 0.6, y2: 1.5 });
  let [fill] = doc.clips[0]!.tracks;
  assert.deepEqual(fill!.keys.map(key => [key.time, key.value]), [[0, 0xd9825b], [1, 0x336699]]);
  assert.deepEqual(fill!.keys[1]!.easing, { kind: 'cubic', x1: 0.3, y1: 0, x2: 0.6, y2: 1 });
  // Recording an unchanged sample inside an eased color segment must not change the motion.
  doc.updateKeys(clip, [{ track: 0, time: 0 }], { easing: { kind: 'cubic', x1: 0.42, y1: 0, x2: 0.58, y2: 1 } });
  const before = doc.clips[0]!.tracks[0]!.keys;
  doc.insertKey(clip, 'artwork', 'node-1', 'fill', 0.3, sampleTrack(before, 0.3, false, 'fill'));
  [fill] = doc.clips[0]!.tracks;
  assert.equal(fill!.keys.length, 3);
  for (let i = 0; i <= 20; i++) {
    const [a, b] = [before, fill!.keys].map(keys => sampleTrack(keys, i / 20, false, 'fill')) as [number, number];
    for (const shift of [16, 8, 0]) assert.ok(Math.abs((a >> shift & 255) - (b >> shift & 255)) <= 1, `t=${i / 20}`);
  }
  doc.insertKey(clip, 'artwork', 'node-3', 'order', 1, 2);
  const order = doc.clips[0]!.tracks.find(item => item.property === 'order')!;
  assert.deepEqual(order.keys, [{ time: 0, value: 0, easing: 'stepped' }, { time: 1, value: 2, easing: 'stepped' }]);
  doc.updateKeys(clip, [{ track: 1, time: 1 }], { easing: 'linear', value: -1 });
  assert.deepEqual(doc.clips[0]!.tracks[1]!.keys[1], { time: 1, value: -1, easing: 'stepped' });

  for (const [id, property, message] of [['node-2', 'fill', /no solid fill/], ['node-3', 'stroke', /no solid stroke/], ['node-0', 'order', /root/]] as const) {
    assert.throws(() => doc.insertKey(clip, 'artwork', id, property, 0, 0), message);
  }
  assert.throws(() => doc.insertKey(clip, 'bone', 'bone-1', 'fill', 0, 0), /Only artwork/);
  assert.throws(() => doc.insertKey(clip, 'artwork', 'node-3', 'order', 0, 0.5), /whole number/);

  // Moving artwork in Setup shifts its position keys, never its look; order keys pin their siblings' meaning.
  const tracks = doc.clips[0]!.tracks;
  doc.setAnimating(false); doc.setMode('setup');
  doc.select(['node-1']); doc.transform([2, 0, 0, 2, 5, 5]);
  assert.deepEqual(doc.clips[0]!.tracks, tracks);
  doc.select(['node-3']);
  assert.throws(() => doc.group(), /draw-order/);
  doc.duplicate();
  assert.equal(doc.clips[0]!.tracks.filter(item => item.property === 'order').length, 2);
});

test('animated SVG recolors in place and shows one copy of a moving layer at a time', () => {
  // The marker passes both layers at 0.5 s and returns behind the hand at 1.5 s.
  const asset = compileRuntimeAsset(project([track('node-3', 'order', [0, 0], [0.5, 2], [1.5, 1]), track('node-3', 'fill', [0, 0x3a9d5d], [2, 0xff0000]),
    track('node-1', 'fill', [0, 0x000000], [2, 0xffffff])]));
  for (const mode of [{ fps: 7 }, { fps: 7, tolerance: 0.25 }]) {
    const svg = bakeAnimatedSvg(asset, { clip: 'Look', loop: false, ...mode });
    const copies = [...svg.matchAll(/<g( display="none")?><animate attributeName="display" values="([^"]*)" keyTimes="([^"]*)" calcMode="discrete"/g)];
    assert.equal(copies.length, 3);
    const visible = (time: number): boolean[] => copies.map(([, , values, times]) => {
      const starts = times!.split(';').map(Number);
      return values!.split(';')[starts.findLastIndex(start => start <= time / 2)] === 'inline';
    });
    assert.deepEqual([0, 0.49, 0.5, 1.49, 1.5, 2].map(time => visible(time).map(Number).join('')), ['100', '100', '001', '001', '010', '010']);
    // Two arms' worth of markup would mean still layers were copied.
    assert.equal(svg.match(/attributeName="fill" values="#000000;/g)!.length, 1);
    assert.equal(svg.match(/attributeName="fill" values="#3a9d5d;/g)!.length, 3);
    assert.doesNotMatch(svg, /NaN|undefined/);
  }
  const poster = bakePosterSvg(asset, { clip: 'Look', time: 1 });
  assert.doesNotMatch(poster, /<animate/);
  assert.match(poster, /fill="#9d4f2f"/);
  assert.ok(poster.indexOf('#9d4f2f') > poster.indexOf('#5a2e1c'), 'the marker is drawn last');
  assert.doesNotMatch(bakeAnimatedSvg(compileRuntimeAsset(project([track('node-3', 'order', [0, 0], [1, 0])])), { clip: 'Look' }), /display/);
});
