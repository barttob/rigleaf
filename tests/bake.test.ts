import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armAssetJson, armProject } from '../scripts/arm-asset.ts';
import type { Track } from '../src/animation/clips.ts';
import { bakeAnimatedSvg, bakeFidelity, bakePosterSvg, bakeSampleTimes } from '../src/export/bake.ts';
import { smoothPath } from '../src/geometry/svg.ts';
import { multiply, transform, type Affine } from '../src/math/affine.ts';
import { compileRuntimeAsset, decodeRuntimeAsset, evaluateRuntimeClip } from '../src/runtime/asset.ts';
import { createRigIk } from '../src/rig/authoring.ts';
import { createWeightedBinding } from '../src/rig/weighted.ts';
import type { PathNode } from '../src/scene/types.ts';

const asset = decodeRuntimeAsset(armAssetJson());
const numbers = (text: string) => text.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)!.map(Number);
const letters = (d: string) => d.replace(/[^A-Za-z]/g, '');
function attribute(element: string, name: string): string {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(element)![1]!;
}

test('sample times are uniform, end exactly on the duration and reject bad rates', () => {
  assert.equal(bakeSampleTimes(2, 30).length, 61);
  assert.deepEqual(bakeSampleTimes(1.01, 10).slice(-2), [1, 1.01]);
  assert.deepEqual(bakeSampleTimes(0.01, 30), [0, 0.01]);
  assert.throws(() => bakeSampleTimes(2, 0), /Samples per second/);
});

test('deforming outlines keep one command topology and match the shared evaluator at every sample', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30 });
  const times = bakeSampleTimes(2, 30);
  const element = /<animate attributeName="d"[^>]*>/.exec(svg)![0];
  const values = attribute(element, 'values').split(';');
  assert.equal(values.length, times.length);
  assert.equal(attribute(element, 'keyTimes').split(';').length, times.length);
  assert.ok(values.every(v => letters(v) === letters(values[0]!)), 'compatible path samples');
  assert.match(element, /repeatCount="indefinite"/);
  const rest = asset.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(ring => ring.map(s => s.point));
  for (const [i, t] of times.entries()) {
    const reference = numbers(smoothPath(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', t).weightedLocal.get('node-1')!.parts[0]!.contours, rest));
    const baked = numbers(values[i]!);
    assert.equal(baked.length, reference.length);
    assert.ok(baked.every((v, k) => Math.abs(v - reference[k]!) <= 5e-4), `sample ${t}`);
  }
});

/** Points along full (`C`) or compact (`c`) path data, `steps` per curve. */
function trace(d: string, steps: number): number[][] {
  const points: number[][] = [];
  let x = 0, y = 0;
  for (const [, letter, body] of d.matchAll(/([MCc])([^MCcZz]*)/g)) {
    const raw = (body!.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    if (letter === 'M') { [x, y] = raw as [number, number]; points.push([x, y]); continue; }
    assert.equal(raw.length, 6);
    const n = letter === 'c' ? raw : raw.map((v, i) => v - (i % 2 ? y : x));
    for (let k = 1; k <= steps; k++) {
      const u = k / steps, v = 1 - u, at = (i: number) => 3 * u * v * v * n[i]! + 3 * u * u * v * n[i + 2]! + u * u * u * n[i + 4]!;
      points.push([x + at(0), y + at(1)]);
    }
    x += n[4]!; y += n[5]!;
  }
  return points;
}
test('an outline tolerance shrinks bending artwork and holds in both directions, also between samples', () => {
  const tolerance = 0.05, options = { clip: 'Bend', fps: 30, precision: 2 } as const, full = bakeAnimatedSvg(asset, options), compact = bakeAnimatedSvg(asset, { ...options, outlineTolerance: tolerance });
  assert.ok(compact.length < full.length / 3, `${compact.length} of ${full.length}`);
  const element = /<animate attributeName="d"[^>]*>/.exec(compact)![0], values = attribute(element, 'values').split(';'), times = attribute(element, 'keyTimes').split(';').map(Number);
  assert.equal(new Set(values.map(letters)).size, 1);
  const rest = asset.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(ring => ring.map(s => s.point));
  const poses = bakeSampleTimes(2, 30).map(t => evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', t).weightedLocal.get('node-1')!.parts[0]!.contours);
  /** Farthest any point of one outline is from the other outline. */
  const far = (from: number[][], to: number[][]) => Math.max(...from.map(([x, y]) => Math.min(...to.slice(1).map(([bx, by], i) => {
    const [ax, ay] = to[i]! as [number, number], dx = bx! - ax, dy = by! - ay, along = Math.max(0, Math.min(1, ((x! - ax) * dx + (y! - ay) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(ax + dx * along - x!, ay + dy * along - y!);
  }))));
  for (const [i, w] of [[0, 0], [12, 0], [30, 0], [12, 0.5], [29, 0.3]] as const) {
    const time = (i + w) / 60, k = Math.max(1, times.findIndex(t => t >= time - 1e-12)), part = (time - times[k - 1]!) / (times[k]! - times[k - 1]!);
    const [a, b] = [trace(values[k - 1]!, 24), trace(values[k]!, 24)], shown = a.map((p, j) => p.map((v, axis) => v + (b[j]![axis]! - v) * part));
    // What the full file shows at that moment: its own samples, blended the same way.
    const blended = poses[i]!.map((ring, r) => ring.map((p, j) => { const q = poses[Math.min(60, i + 1)]![r]![j]!; return { x: p.x + (q.x - p.x) * w, y: p.y + (q.y - p.y) * w }; }));
    const exact = trace(smoothPath(blended, rest), 24);
    // Both ways, so neither a missed detail nor a bulge gets through; 0.002 is for tracing curves as lines.
    for (const [from, to] of [[shown, exact], [exact, shown]] as const) assert.ok(far(from, to) < tolerance + 0.002, `${i}+${w}: ${far(from, to)}`);
  }
  const { outlineDeviation } = bakeFidelity(asset, { ...options, outlineTolerance: tolerance });
  assert.ok(outlineDeviation > 0 && outlineDeviation <= tolerance);
  assert.equal(bakeFidelity(asset, options).outlineDeviation, 0);
  assert.throws(() => bakeAnimatedSvg(asset, { ...options, outlineTolerance: 0 }), /Outline tolerance/);
});

test('rigid art stays a transform animation that recomposes to the evaluated matrix at every sample', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, loop: false });
  const hand = /<path[^>]*fill="url\(#rigleaf-0\)"[^>]*>(.*?)<\/path>/.exec(svg)!;
  assert.doesNotMatch(hand[1]!, /attributeName="d"/, 'no per-sample path data for rigid art');
  const component = (type: string) => attribute(new RegExp(`<animateTransform[^>]*type="${type}"[^>]*>`).exec(hand[1]!)![0], 'values').split(';').map(numbers);
  const [translate, rotate, scale, skew] = ['translate', 'rotate', 'scale', 'skewX'].map(component) as [number[][], number[][], number[][], number[][]];
  assert.match(hand[1]!, /fill="freeze"/);
  for (const [i, t] of bakeSampleTimes(2, 30).entries()) {
    const deg = Math.PI / 180;
    const m: Affine = multiply(multiply(transform(translate[i]![0]!, translate[i]![1]!, rotate[i]![0]! * deg, scale[i]![0]!, scale[i]![1]!),
      [1, 0, 0, 1, 0, 0]), [1, 0, Math.tan(skew[i]![0]! * deg), 1, 0, 0]);
    const expected = evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', t).artwork.get('node-2')!.transform;
    assert.ok(m.every((v, k) => Math.abs(v - expected[k]!) < 2e-3), `t=${t}: ${m} vs ${expected}`);
  }
  // The final sample is the play-once end pose (Bend returns to rest at 2 s).
  assert.equal(rotate.at(-1)![0], 0);
});

test('shrink-to-fit adds only sizing hints to the root element, for animations and posters', () => {
  const hint = / style="max-width:100%;height:auto;aspect-ratio:640\/200"/;
  for (const bake of [(o: object) => bakeAnimatedSvg(asset, { clip: 'Bend', width: 640, height: 200, ...o }), (o: object) => bakePosterSvg(asset, { width: 640, height: 200, ...o })]) {
    const fixed = bake({}), fluid = bake({ shrinkToFit: true });
    assert.doesNotMatch(fixed, hint); assert.match(fluid, hint);
    assert.equal(fluid.replace(hint, ''), fixed);
  }
});

test('documents are self-contained with prefixed internal IDs, and posters are static frames', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Raise', idPrefix: 'arm2' });
  assert.doesNotMatch(svg, /<script|href|https?:(?!\/\/www\.w3\.org\/2000\/svg)|<image|<foreignObject|<style/);
  for (const [, id] of svg.matchAll(/\sid="([^"]*)"/g)) assert.match(id!, /^arm2-\d+$/);
  for (const [, ref] of svg.matchAll(/url\(#([^)]*)\)/g)) assert.ok(svg.includes(`id="${ref}"`), `dangling ${ref}`);
  const poster = bakePosterSvg(asset, { clip: 'Bend', time: 1 });
  assert.doesNotMatch(poster, /<animate/);
  const bent = smoothPath(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', 1).weightedLocal.get('node-1')!.parts[0]!.contours,
    asset.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(r => r.map(s => s.point)));
  assert.deepEqual(numbers(/<g><path fill="#d9825b"[^>]*d="([^"]*)"/.exec(poster)![1]!).map(v => v.toFixed(2)), numbers(bent).map(v => Number(v.toFixed(3)).toFixed(2)));
  assert.doesNotMatch(bakePosterSvg(asset), /<animate/);
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Missing' }), /Unknown clip Missing; available: Bend, Raise/);
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Bend', idPrefix: 'a"b' }), /ID prefix/);
});

test('weighted material gradients follow the mesh through an animated gradient frame', () => {
  const project = armProject(), board = project.artboards[0]!, doc = board.document;
  const arm = doc.scene.root.children[1] as PathNode, painted: PathNode = { ...arm, paint: { ...arm.paint, fill: 'url(#gradient-0)' } };
  const scene = { ...doc.scene, root: { ...doc.scene.root, children: [doc.scene.root.children[0]!, painted, doc.scene.root.children[2]!] } };
  const binding = createWeightedBinding(painted, [1, 0, 0, 1, 0, 0], doc.rig, 8, scene);
  const gradientAsset = compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...doc, scene, weightedBindings: [binding] } }] });
  const svg = bakeAnimatedSvg(gradientAsset, { clip: 'Bend' });
  const material = /<linearGradient id="(rigleaf-\d+)" gradientUnits="userSpaceOnUse"[^>]*>.*?<\/linearGradient>/.exec(svg)!;
  assert.match(material[0], /attributeName="gradientTransform" type="rotate"/);
  assert.match(svg, new RegExp(`fill="url\\(#${material[1]}\\)" fill-rule="evenodd"`));
});

test('range, framing and fidelity options: range offsets the timeline, framing sets the header, deviation falls with the rate', () => {
  const svg = bakeAnimatedSvg(asset, { clip: 'Bend', start: 0.5, end: 1.5, fps: 10, width: 640, height: 480, viewBox: { x: -10, y: 0, width: 340, height: 240 } });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="640" height="480" viewBox="-10 0 340 240">/);
  assert.match(svg, /dur="1s"/);
  const values = attribute(/<animate attributeName="d"[^>]*>/.exec(svg)![0], 'values').split(';');
  assert.equal(values.length, 11);
  const rest = asset.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(ring => ring.map(s => s.point));
  const at = (t: number) => numbers(smoothPath(evaluateRuntimeClip(asset, 'artboard-1', 'clip-1', t).weightedLocal.get('node-1')!.parts[0]!.contours, rest));
  assert.ok(numbers(values[0]!).every((v, k) => Math.abs(v - at(0.5)[k]!) <= 5e-4), 'first sample is the range start');
  assert.ok(numbers(values.at(-1)!).every((v, k) => Math.abs(v - at(1.5)[k]!) <= 5e-4), 'last sample is the range end');
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Bend', start: 1, end: 1 }), /Range must satisfy/);
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Bend', viewBox: { x: 0, y: 0, width: 0, height: 1 } }), /viewBox/);
  const coarse = bakeFidelity(asset, { clip: 'Bend', fps: 10 }), fine = bakeFidelity(asset, { clip: 'Bend', fps: 60 });
  assert.ok(coarse.maxDeviation > fine.maxDeviation * 10 && fine.maxDeviation > 0, `${coarse.maxDeviation} vs ${fine.maxDeviation}`);
  assert.equal(fine.samples, 121);
});

/** Interpolates the baked document itself at clip time `t` (SMIL calcMode=linear) and returns the largest
 * deviation from the exact evaluator: weighted on-curve outline points and the rigid hand's bbox corners. */
function svgDeviation(svg: string, duration: number, clip: string, t: number, source = asset): number {
  const keyTimes = attribute(/<animate attributeName="d"[^>]*>/.exec(svg)![0], 'keyTimes').split(';').map(Number);
  const u = t / duration;
  let i = 0;
  while (i + 2 < keyTimes.length && keyTimes[i + 1]! <= u) i++;
  const w = (u - keyTimes[i]!) / (keyTimes[i + 1]! - keyTimes[i]!);
  const lerpList = (values: string) => { const list = values.split(';').map(numbers); return list[i]!.map((v, k) => v + (list[i + 1]![k]! - v) * w); };
  const exact = evaluateRuntimeClip(source, 'artboard-1', clip, t);
  const onCurve = (n: readonly number[]) => { const out: number[] = [n[0]!, n[1]!]; for (let k = 2; k + 5 < n.length; k += 6) out.push(n[k + 4]!, n[k + 5]!); return out; };
  const rest = source.artboards[0]!.weightedBindings[0]!.parts[0]!.contours.map(r => r.map(s => s.point));
  const baked = onCurve(lerpList(attribute(/<animate attributeName="d"[^>]*>/.exec(svg)![0], 'values')));
  const reference = onCurve(numbers(smoothPath(exact.weightedLocal.get('node-1')!.parts[0]!.contours, rest)));
  let worst = 0;
  for (let k = 0; k < reference.length; k += 2) worst = Math.max(worst, Math.hypot(baked[k]! - reference[k]!, baked[k + 1]! - reference[k + 1]!));
  const hand = /<path[^>]*fill="url\(#rigleaf-0\)"[^>]*>(.*?)<\/path>/.exec(svg)![1]!;
  const component = (type: string) => lerpList(attribute(new RegExp(`<animateTransform[^>]*type="${type}"[^>]*>`).exec(hand)![0], 'values'));
  const [tr, ro, sc, sk] = ['translate', 'rotate', 'scale', 'skewX'].map(component) as [number[], number[], number[], number[]];
  const deg = Math.PI / 180;
  const m = multiply(transform(tr[0]!, tr[1]!, ro[0]! * deg, sc[0]!, sc[1]!), [1, 0, Math.tan(sk[0]! * deg), 1, 0, 0]);
  const e = exact.artwork.get('node-2')!.world;
  for (const [x, y] of [[0, -18], [42, -18], [0, 18], [42, 18]] as const) {
    worst = Math.max(worst, Math.hypot(m[0] * x + m[2] * y + m[4] - (e[0] * x + e[2] * y + e[4]), m[1] * x + m[3] * y + m[5] - (e[1] * x + e[3] * y + e[5])));
  }
  return worst;
}

test('adaptive sampling stays within tolerance between samples, keeps endpoints/topology and removes samples', () => {
  const tolerance = 0.1, svg = bakeAnimatedSvg(asset, { clip: 'Bend', fps: 60, tolerance });
  const fidelity = bakeFidelity(asset, { clip: 'Bend', fps: 60, tolerance });
  assert.ok(fidelity.samples < fidelity.fixedSamples, `${fidelity.samples} < ${fidelity.fixedSamples}`);
  assert.ok(fidelity.maxDeviation <= tolerance);
  assert.ok(svg.length < bakeAnimatedSvg(asset, { clip: 'Bend', fps: 60 }).length);
  const element = /<animate attributeName="d"[^>]*>/.exec(svg)![0], keyTimes = attribute(element, 'keyTimes').split(';');
  assert.equal(keyTimes[0], '0'); assert.equal(keyTimes.at(-1), '1');
  const values = attribute(element, 'values').split(';');
  assert.ok(values.every(v => letters(v) === letters(values[0]!)));
  // Rounding (precision 3) adds at most ~1e-3; arbitrary intermediate times are not planner check points.
  let worst = 0;
  for (let t = 0; t <= 2; t += 0.00731) worst = Math.max(worst, svgDeviation(svg, 2, 'clip-1', t));
  assert.ok(worst <= tolerance + 2e-3, `intermediate ${worst}`);
  for (const t of [0, 2]) assert.ok(svgDeviation(svg, 2, 'clip-1', t) <= 2e-3, 'endpoints exact');
  assert.equal(bakeFidelity(asset, { clip: 'Bend', fps: 60 }).samples, 121, 'omitting tolerance stays fixed-rate');
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Bend', tolerance: 0 }), /Tolerance must be a positive number/);
});

test('exports follow easing that dips and overshoots, fixed-rate and adaptive', () => {
  const project = armProject(), document = project.artboards[0]!.document, bend = document.clips.find(clip => clip.name === 'Bend')!;
  // A symmetric curve passes exactly through the straight line's midpoint, where a careless planner would stop looking.
  const easing = { kind: 'cubic' as const, x1: 0.3, y1: 2, x2: 0.7, y2: -1 };
  const clip = { ...bend, tracks: [{ target: 'bone' as const, id: document.rig.bones.at(-1)!.id, property: 'rotation' as const, keys: [{ time: 0, value: 0, easing }, { time: bend.duration, value: 0.6 }] }] };
  const swing = compileRuntimeAsset({ ...project, artboards: [{ ...project.artboards[0]!, document: { ...document, clips: document.clips.map(item => item === bend ? clip : item) } }] });
  assert.ok(bakeFidelity(swing, { clip: 'Bend', fps: 60 }).maxDeviation < 0.1);
  const adaptive = bakeFidelity(swing, { clip: 'Bend', fps: 60, tolerance: 0.1 });
  assert.ok(adaptive.maxDeviation <= 0.1 && adaptive.samples > 6 && adaptive.samples < adaptive.fixedSamples, JSON.stringify(adaptive));
});

test('exports bake IK motion within the measured tolerance', () => {
  const project = armProject(), board = project.artboards[0]!, rig = createRigIk(board.document.rig, 'bone-2', 'bone-3');
  const tracks: Track[] = [
    { target: 'bone', id: 'bone-3', property: 'x', keys: [{ time: 0, value: 220 }, { time: 2, value: 110 }] },
    { target: 'bone', id: 'bone-3', property: 'y', keys: [{ time: 0, value: 110 }, { time: 2, value: 180 }] },
    { target: 'bone', id: 'bone-1', property: 'rotation', keys: [{ time: 0, value: -0.8 }] },
    { target: 'bone', id: 'bone-2', property: 'ikMix', keys: [{ time: 0, value: 1 }, { time: 1, value: 1 }, { time: 1.6, value: 0 }] }];
  const clips = [{ id: 'clip-1', name: 'Reach', duration: 2, tracks }];
  const reach = compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document, rig, clips } }] });
  const svg = bakeAnimatedSvg(reach, { clip: 'Reach', loop: false, tolerance: 0.25 });
  for (let i = 0; i <= 40; i++) assert.ok(svgDeviation(svg, 2, 'clip-1', i / 20, reach) <= 0.3, `t=${i / 20}`);
});

test('redundant samples of a held pose are removed and tight tolerances add samples', () => {
  const project = armProject(), board = project.artboards[0]!;
  const hold = { id: 'clip-3', name: 'Hold', duration: 2, tracks: [{ target: 'bone' as const, id: 'bone-2', property: 'rotation' as const,
    keys: [{ time: 0, value: 0 }, { time: 0.5, value: -1 }, { time: 1.5, value: -1 }, { time: 2, value: 0 }] }] };
  const held = compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document, clips: [...board.document.clips, hold],
    ids: { ...board.document.ids, nextClip: 4 } } }] });
  const adaptive = bakeFidelity(held, { clip: 'Hold', fps: 30, tolerance: 0.05 });
  const svg = bakeAnimatedSvg(held, { clip: 'Hold', fps: 30, tolerance: 0.05 });
  const keyTimes = attribute(/<animate attributeName="d"[^>]*>/.exec(svg)![0], 'keyTimes').split(';').map(Number);
  assert.equal(keyTimes.filter(k => k > 0.25 + 1e-9 && k < 0.75 - 1e-9).length, 0, 'no samples inside the hold');
  assert.ok(adaptive.maxDeviation <= 0.05);
  let worst = 0;
  for (let t = 0; t <= 2; t += 0.00731) worst = Math.max(worst, svgDeviation(svg, 2, 'clip-3', t, held));
  assert.ok(worst <= 0.05 + 2e-3, `intermediate ${worst}`);
  const tight = bakeFidelity(asset, { clip: 'Bend', fps: 30, tolerance: 0.005 });
  assert.ok(tight.samples > tight.fixedSamples && tight.maxDeviation <= 0.005, 'adaptive refinement adds samples where needed');
});

function markerAsset(tracks: readonly Track[], duration = 1) {
  const project = armProject(), board = project.artboards[0]!;
  return compileRuntimeAsset({ ...project, artboards: [{ ...board, document: { ...board.document,
    clips: [{ id: 'clip-1', name: 'Marker', duration, tracks }],
  } }] });
}

test('Standard quality preserves small viewport scales and animation below the coordinate rounding threshold', () => {
  const project = armProject(), board = project.artboards[0]!, scene = board.document.scene;
  const tracks: Track[] = [{ target: 'artwork', id: 'node-3', property: 'scaleX', keys: [
    { time: 0, value: 0.004 }, { time: 1, value: 0.003 },
  ] }];
  const viewport = { ...scene, root: { ...scene.root, transform: transform(0, 0, 0, 0.004, 0.004) } };
  const scaled = compileRuntimeAsset({ ...project, artboards: [{ ...board, document: {
    ...board.document, scene: viewport, bindings: [], weightedBindings: [],
    clips: [{ id: 'clip-1', name: 'Marker', duration: 1, tracks }],
  } }] });
  const options = { clip: 'Marker', precision: 2, fps: 1 };
  const svg = bakeAnimatedSvg(scaled, options);
  for (const text of [svg, bakePosterSvg(scaled, options)]) {
    assert.match(text, /<g transform="matrix\(0\.004 0 0 0\.004 0 0\)"/);
  }
  const scale = /<animateTransform[^>]*type="scale"[^>]*>/.exec(svg)![0];
  assert.deepEqual(numbers(attribute(scale, 'values')), [0.004, 1, 0.003, 1]);
});

test('both sampling modes keep off-grid keys, including a pulse entirely between fixed-rate frames', () => {
  const source = markerAsset([{ target: 'artwork', id: 'node-3', property: 'x', keys: [
    { time: 0.002, value: 0 }, { time: 0.004, value: 100 }, { time: 0.006, value: 0 },
  ] }]);
  for (const sampling of [{}, { tolerance: 0.1 }]) {
    const options = { ...sampling, clip: 'Marker', fps: 30 };
    const svg = bakeAnimatedSvg(source, options);
    const animation = /<animateTransform[^>]*type="translate"[^>]*>/.exec(svg)![0];
    const times = attribute(animation, 'keyTimes').split(';').map(Number);
    const translations = attribute(animation, 'values').split(';');
    assert.equal(translations[times.indexOf(0.004)], '100 0');
    assert.equal(translations[times.indexOf(0.006)], '0 0');
    assert.ok(bakeFidelity(source, options).maxDeviation < 1e-8);
  }
});

test('held clips export two samples and adaptive export rejects an unattainable tolerance', () => {
  const held = bakeFidelity(markerAsset([], 60), { clip: 'Marker', fps: 60, tolerance: 0.05 });
  assert.equal(held.samples, 2);
  assert.equal(held.fixedSamples, 3601);
  assert.equal(held.maxDeviation, 0);
  assert.throws(() => bakeAnimatedSvg(asset, { clip: 'Bend', fps: 1, tolerance: 1e-8 }), /SVG tolerance could not be met/);
  const spin = markerAsset([{ target: 'artwork', id: 'node-3', property: 'rotation', keys: [
    { time: 0, value: 0 }, { time: 1, value: 480 * Math.PI },
  ] }]);
  // Every probe on a 240 Hz grid would see the same angle for this clip.
  assert.throws(() => bakeAnimatedSvg(spin, { clip: 'Marker', fps: 30, tolerance: 0.1 }), /SVG tolerance could not be met/);
});
