import { animationDefaults, decomposeTransform } from '../animation/authoring.ts';
import { easingFor, sameKeyTime, sampleTrack } from '../animation/clips.ts';
import type { AnimationClip, ArtworkValues, BoneValues, Easing, Keyframe, Track } from '../animation/clips.ts';
import { IDENTITY, inverse, multiply, transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import { decodeProject, encodeProject } from '../project/codec.ts';
import type { ProjectArtboard, ProjectFile } from '../project/types.ts';
import { evaluateRig, ikMixOf } from '../rig/authoring.ts';
import { isPoseWarning } from '../rig/weighted.ts';
import { compileRuntimeAsset, evaluateRuntimeClip } from '../runtime/asset.ts';
import { list, message, number, pair, RecipeError, record, round, SceneMap, text } from './layers.ts';

const cubic = (x1: number, y1: number, x2: number, y2: number): Easing => ({ kind: 'cubic', x1, y1, x2, y2 });
/** How a key travels to the next one. */
export const EASINGS: Readonly<Record<string, Easing>> = {
  smooth: cubic(0.42, 0, 0.58, 1), linear: 'linear', hold: 'stepped',
  in: cubic(0.55, 0, 1, 0.45), out: cubic(0, 0.55, 0.45, 1), overshoot: cubic(0.34, 1.56, 0.64, 1), anticipate: cubic(0.36, 0, 0.66, -0.56),
};
/** Without an easing, a key belongs to one continuous motion; see `flowing`. */
interface Key<T> { readonly time: number; readonly value: T; readonly easing: Easing | null }

/** Give keys without an easing curves that keep their speed through the key, and slow down only where the value turns
 * around, holds or ends. Tangents are the monotone ones of PCHIP, so a value never passes its keys. */
function flowing(keys: readonly Key<number>[], seamless: boolean): readonly Easing[] {
  const last = keys.length - 1;
  const span = (i: number): number => keys[i + 1]!.time - keys[i]!.time, slope = (i: number): number => (keys[i + 1]!.value - keys[i]!.value) / span(i);
  const speeds = keys.map((_, i) => {
    const before = i > 0 ? i - 1 : seamless ? last - 1 : -1, after = i < last ? i : seamless ? 0 : -1;
    if (before < 0 || after < 0 || keys[before]!.easing || keys[after]!.easing) return 0;
    const a = slope(before), b = slope(after), h = span(before), k = span(after);
    return a * b <= 0 ? 0 : 3 * (h + k) / ((2 * k + h) / a + (k + 2 * h) / b);
  });
  return keys.map((key, i) => {
    if (key.easing) return key.easing;
    if (i === last || keys[i + 1]!.value === key.value) return EASINGS.smooth!;
    return cubic(1 / 3, round(speeds[i]! / slope(i) / 3, 6), 2 / 3, round(1 - speeds[i + 1]! / slope(i) / 3, 6));
  });
}
function readEasing(value: unknown, at: string): Easing | null {
  if (value === undefined) return null;
  if (typeof value === 'string' && Object.hasOwn(EASINGS, value)) return EASINGS[value]!;
  if (Array.isArray(value) && value.length === 4) {
    const [x1, y1, x2, y2] = value.map((part, i) => number(part, `${at}[${i}]`)) as [number, number, number, number];
    return cubic(x1, y1, x2, y2);
  }
  throw new Error(`${at}: expected ${Object.keys(EASINGS).join(', ')} or [x1, y1, x2, y2]`);
}
function readKeys<T>(value: unknown, at: string, duration: number, read: (value: unknown, at: string) => T): readonly Key<T>[] {
  const keys = list(value, at).map((value, i): Key<T> => {
    const loc = `${at}[${i}]`, parts = list(value, loc);
    if (parts.length < 2 || parts.length > 3) throw new Error(`${loc}: expected [time, value] or [time, value, easing]`);
    const time = number(parts[0], `${loc} time`);
    if (time < 0 || time > duration) throw new Error(`${loc}: time ${time} is outside the clip's ${duration} s`);
    return { time, value: read(parts[1], `${loc} value`), easing: readEasing(parts[2], `${loc} easing`) };
  });
  if (!keys.length) throw new Error(`${at}: add at least one key`);
  keys.forEach((key, i) => { if (i && key.time <= keys[i - 1]!.time) throw new Error(`${at}[${i}]: key times must increase`); });
  return keys;
}
function scalePair(value: unknown, at: string): Point {
  return typeof value === 'number' ? { x: number(value, at), y: value } : pair(value, at);
}
/** Offsets keep an exact rest value, so a zero offset reproduces the untouched drawing. */
function offset(base: number, delta: number): number { return Math.abs(delta) < 1e-9 ? base : round(base + delta, 6); }
/** Recipe directions (drawing space) → the parent space that keys are stored in. */
function moveMatrix(root: Affine, parent: Affine): Affine {
  const linear = (m: Affine): Affine => [m[0], m[1], m[2], m[3], 0, 0];
  return multiply(inverse(linear(parent)), linear(root));
}

type Subject = { readonly target: 'bone' | 'artwork'; readonly id: string; readonly label: string; readonly rest: BoneValues; readonly parent: Affine; readonly pivot?: Point };
function subjectTracks(value: Record<string, unknown>, subject: Subject, at: string, duration: number, loop: boolean, root: Affine): Track[] {
  const { target, id, rest } = subject, tracks: Track[] = [];
  const add = <T>(property: keyof ArtworkValues | keyof BoneValues, keys: readonly Key<T>[], read: (value: T) => number): void => {
    const values = keys.map(key => ({ ...key, value: read(key.value) })), first = values[0]!, last = values.at(-1)!;
    const turns = (last.value - first.value) / (2 * Math.PI);
    const seamless = loop && values.length > 1 && first.time === 0 && sameKeyTime(last.time, duration)
      && (Math.abs(turns) < 1e-6 || (property === 'rotation' && Math.abs(turns - Math.round(turns)) < 1e-6));
    const easings = flowing(values, seamless);
    const converted = values.map(({ time, value }, i): Keyframe => ({ time, value, easing: easingFor(property, easings[i]!) }));
    if (target === 'bone') tracks.push({ target, id, property: property as keyof BoneValues, keys: converted });
    else tracks.push({ target, id, property: property as keyof ArtworkValues, keys: converted,
      ...(subject.pivot && (property === 'rotation' || property === 'scaleX' || property === 'scaleY') ? { pivot: subject.pivot } : {}) });
  };
  if (value.move !== undefined) {
    const keys = readKeys(value.move, `${at}.move`, duration, pair), matrix = moveMatrix(root, subject.parent);
    const local = keys.map(key => ({ ...key, value: transformPoint(matrix, key.value) }));
    for (const axis of ['x', 'y'] as const) if (local.some(key => Math.abs(key.value[axis]) >= 1e-9)) add(axis, local, point => offset(rest[axis], point[axis]));
  }
  if (value.rotate !== undefined) {
    // Positive always looks clockwise, also inside mirrored artwork.
    const sign = subject.parent[0] * subject.parent[3] - subject.parent[1] * subject.parent[2] < 0 ? -1 : 1;
    add('rotation', readKeys(value.rotate, `${at}.rotate`, duration, number), degrees => offset(rest.rotation, sign * degrees * Math.PI / 180));
  }
  if (value.scale !== undefined) {
    const keys = readKeys(value.scale, `${at}.scale`, duration, scalePair);
    add('scaleX', keys, scale => rest.scaleX * scale.x);
    add('scaleY', keys, scale => rest.scaleY * scale.y);
  }
  if (value.opacity !== undefined) add('opacity', readKeys(value.opacity, `${at}.opacity`, duration, number), opacity => opacity);
  if (value.ikBlend !== undefined) {
    if (rest.ikMix === undefined) throw new Error(`${at}.ikBlend: this bone has no IK of its own; set it on the lower bone of an IK limb, such as the forearm or shin`);
    add('ikMix', readKeys(value.ikBlend, `${at}.ikBlend`, duration, number), blend => blend);
  }
  return tracks;
}

function readClip(value: unknown, at: string, board: ProjectArtboard, map: SceneMap, warnings: string[], problems: string[]): { clip: Omit<AnimationClip, 'id'>; loop: boolean } {
  const entry = record(value, at, ['name', 'duration', 'loop', 'bones', 'layers', 'events']);
  const name = text(entry.name, `${at}.name`), duration = number(entry.duration, `${at}.duration`), loop = entry.loop ?? true;
  if (duration <= 0) throw new Error(`${at}.duration: must be more than 0 seconds`);
  if (typeof loop !== 'boolean') throw new Error(`${at}.loop: expected true or false`);
  const { scene, rig } = board.document, defaults = animationDefaults(scene, rig);
  const boneWorlds = new Map(evaluateRig(rig, 'setup').map(bone => [bone.id, bone.world])), parents = new Map(rig.bones.map(bone => [bone.id, bone.parentId]));
  const tracks: Track[] = [], used = new Set<string>();
  const each = (group: unknown, label: string, read: (ref: string, value: unknown, at: string) => { subject: Subject; fields: Record<string, unknown> }): void => {
    if (group === undefined) return;
    if (group === null || typeof group !== 'object' || Array.isArray(group)) throw new Error(`${label}: expected an object of names`);
    for (const [ref, value] of Object.entries(group)) {
      try {
        const loc = `${label}["${ref}"]`, { subject, fields } = read(ref, value, loc), key = `${subject.target}:${subject.id}`;
        if (used.has(key)) throw new Error(`${loc}: already animated under another name`);
        used.add(key);
        const added = subjectTracks(fields, subject, loc, duration, loop, map.root);
        tracks.push(...added);
        if (loop) for (const track of added) {
          const change = sampleTrack(track.keys, duration) - sampleTrack(track.keys, 0), turns = change / (2 * Math.PI);
          if (Math.abs(change) > 1e-6 && !(track.property === 'rotation' && Math.abs(turns - Math.round(turns)) < 1e-6)) {
            warnings.push(`Clip "${name}": ${subject.label} ${track.property} ends on a different value than it starts, so the loop jumps.`);
            break;
          }
        }
      } catch (error) { problems.push(message(error)); }
    }
  };
  each(entry.bones, `${at}.bones`, (ref, value, loc) => {
    const id = map.bone(ref), parent = parents.get(id);
    return { fields: record(value, loc, ['rotate', 'move', 'scale', 'ikBlend']),
      subject: { target: 'bone', id, label: `bone "${ref}"`, rest: defaults.bones[id]!, parent: parent ? boneWorlds.get(parent)! : IDENTITY } };
  });
  each(entry.layers, `${at}.layers`, (ref, value, loc) => {
    const node = map.layer(ref), parentId = map.parents.get(node.id)!, fields = record(value, loc, ['rotate', 'move', 'scale', 'opacity', 'pivot']);
    const box = map.bounds(node);
    const point = fields.pivot === undefined ? box && { x: box.x + box.width / 2, y: box.y + box.height / 2 } : pair(fields.pivot, `${loc}.pivot`);
    // Track pivots are stored after the layer's fixed shear and before its scale.
    const pivot = point && transformPoint(multiply(decomposeTransform(node.transform).residual, inverse(map.worlds.world(node.id))), map.toArtboard(point));
    return { fields, subject: { target: 'artwork', id: node.id, label: `layer "${ref}"`, rest: defaults.artwork[node.id]!,
      parent: parentId === null ? IDENTITY : map.worlds.world(parentId), ...(pivot ? { pivot } : {}) } };
  });
  for (const lower of rig.bones) if (lower.ik) {
    const blend = tracks.find(track => track.id === lower.id && track.property === 'ikMix');
    if (blend ? blend.keys.some(key => key.value < 1) : (lower.ik.mix ?? 1) < 1) continue;
    for (const bone of rig.bones) if ((bone.id === lower.id || bone.id === lower.parentId) && tracks.some(track => track.id === bone.id && track.property === 'rotation')) {
      warnings.push(`Clip "${name}": rotating "${bone.name}" has no effect because IK moves it. Move the target "${rig.bones.find(item => item.id === lower.ik!.targetId)!.name}" instead, or lower ikBlend on "${lower.name}".`);
    }
  }
  const events = list(entry.events ?? [], `${at}.events`).map((value, i) => {
    const loc = `${at}.events[${i}]`, event = record(value, loc, ['time', 'name']);
    return { time: number(event.time, `${loc}.time`), name: text(event.name, `${loc}.name`) };
  });
  return { loop, clip: { name, duration, tracks, ...(events.length ? { events } : {}) } };
}

export interface AnimationResult {
  readonly project: ProjectFile;
  /** The recipe's clips, in recipe order. */
  readonly clipIds: readonly string[];
  readonly warnings: readonly string[];
}
/** Add the recipe's clips to a project. A clip with the same name is replaced; everything else is kept. */
export function applyAnimation(project: ProjectFile, recipe: unknown): AnimationResult {
  const root = record(recipe, 'Animation recipe', ['artboard', 'clips']), wanted = root.artboard === undefined ? null : text(root.artboard, 'artboard');
  const matches = project.artboards.filter(board => wanted === null ? board.id === project.activeArtboardId : board.name === wanted);
  if (matches.length !== 1) throw new Error(`${matches.length ? 'Several artboards are' : 'No artboard is'} named "${wanted}". Artboards: ${project.artboards.map(board => board.name).join(', ')}`);
  const board = matches[0]!, map = new SceneMap(board.document.scene, board.document.rig, board.document.bindings);
  const warnings: string[] = [], problems: string[] = [], names = new Set<string>();
  const read = list(root.clips, 'clips').flatMap((value, i) => {
    try {
      const result = readClip(value, `clips[${i}]`, board, map, warnings, problems);
      if (names.has(result.clip.name)) throw new Error(`clips[${i}]: another clip is already named "${result.clip.name}"`);
      names.add(result.clip.name);
      return [result];
    } catch (error) { problems.push(message(error)); return []; }
  });
  if (problems.length) throw new RecipeError(problems);
  if (!read.length) throw new Error('clips: add at least one clip');
  const clips = [...board.document.clips], clipIds: string[] = [];
  let nextClip = board.document.ids.nextClip;
  for (const { clip } of read) {
    const index = clips.findIndex(existing => existing.name === clip.name), id = index < 0 ? `clip-${nextClip++}` : clips[index]!.id;
    if (index < 0) clips.push({ id, ...clip }); else clips[index] = { id, ...clip };
    clipIds.push(id);
  }
  const next: ProjectArtboard = { ...board, document: { ...board.document, clips, ids: { ...board.document.ids, nextClip } },
    editor: { ...board.editor, mode: 'animate', timeline: { ...board.editor.timeline, clipId: clipIds[0]!, seconds: 0, loop: read[0]!.loop } } };
  const result = decodeProject(encodeProject({ ...project, activeArtboardId: board.id, artboards: project.artboards.map(item => item === board ? next : item) }));
  return { project: result, clipIds, warnings: [...warnings, ...poseWarnings(result, board.id, clipIds)] };
}

/** Where bending artwork folds or tears, or an IK limb cannot reach its target, during these clips, as time ranges. */
function poseWarnings(project: ProjectFile, artboardId: string, clipIds: readonly string[]): readonly string[] {
  const board = project.artboards.find(item => item.id === artboardId)!, { document } = board, result: string[] = [];
  const limbs = document.rig.bones.filter(bone => bone.ik);
  if (!document.weightedBindings.length && !limbs.length) return result;
  const map = new SceneMap(document.scene, document.rig, document.bindings), asset = compileRuntimeAsset({ ...project, activeArtboardId: artboardId, artboards: [board] });
  for (const id of clipIds) {
    const clip = document.clips.find(item => item.id === id)!, steps = Math.min(240, Math.max(1, Math.ceil(clip.duration * 24)));
    // Keys are the extremes of a motion, so they are always checked, not only the even steps.
    const times = [...Array.from({ length: steps + 1 }, (_, i) => clip.duration * i / steps), ...clip.tracks.flatMap(track => track.keys.map(key => key.time))]
      .sort((a, b) => a - b).filter((time, i, all) => !i || !sameKeyTime(time, all[i - 1]!));
    const found = new Map<string, { text: string; from: number; to: number }>();
    const note = (text: string, time: number): void => {
      const seen = found.get(text);
      if (seen) seen.to = time;
      else found.set(text, { text, from: time, to: time });
    };
    for (const time of times) {
      const { weighted, rig } = evaluateRuntimeClip(asset, artboardId, id, time);
      for (const [nodeId, frame] of weighted) for (const warning of frame.warnings) if (isPoseWarning(warning)) note(`layer "${map.ref(nodeId)}": ${warning}`, time);
      if (!limbs.length) continue;
      const posed = new Map(evaluateRig(rig, 'pose').map(bone => [bone.id, bone]));
      for (const limb of limbs) if (ikMixOf(rig, limb) === 1) {
        const lower = posed.get(limb.id)!, upper = posed.get(limb.parentId!)!, target = posed.get(limb.ik!.targetId)!;
        const size = Math.hypot(lower.start.x - upper.start.x, lower.start.y - upper.start.y) + Math.hypot(lower.end.x - lower.start.x, lower.end.y - lower.start.y);
        if (Math.hypot(lower.end.x - target.start.x, lower.end.y - target.start.y) > 0.02 * size) note(`"${limb.name}" cannot reach "${target.name}": the target is too far from or too close to the limb.`, time);
      }
    }
    for (const { text, from, to } of found.values()) result.push(`Clip "${clip.name}" between ${round(from, 2)} s and ${round(to, 2)} s, ${text}`);
  }
  return result;
}
