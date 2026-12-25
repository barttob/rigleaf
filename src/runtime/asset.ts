import { evaluateAnimationValues, sampleAnimation, type AnimationPreview } from '../animation/preview.ts';
import { isShapeProperty, type AnimationClip, type ClipValues } from '../animation/clips.ts';
import type { StateMachine } from '../animation/state-machine.ts';
import type { PathCommand } from '../import/path.ts';
import type { Affine } from '../math/affine.ts';
import { parseBoundedJson, playbackValidator, stringifyBounded, type PlaybackDocument } from '../project/codec.ts';
import type { ProjectFile } from '../project/types.ts';
import type { BoneIk } from '../rig/authoring.ts';
import type { RigidBinding, RigidBindings } from '../rig/binding.ts';
import { automaticWeightSettings } from '../rig/weighted.ts';
import type { AutomaticWeightSettings, WeightedBindings, WeightedPart } from '../rig/weighted.ts';
import { validateComponents } from '../scene/components.ts';
import type { ComponentInstance, GradientCoordinate, PaintStyle, SceneNode, ShapeKey } from '../scene/types.ts';
import { withComponents, type BoardLibrary, type EvaluateBoard, type PlacedRuns } from './components.ts';

export const RUNTIME_FORMAT = 'rigleaf-runtime';
export const RUNTIME_VERSION = 3;
const needsVersion3 = (property: unknown): boolean => typeof property === 'string'
  && (['ikMix', 'fill', 'stroke', 'order'].includes(property) || isShapeProperty(property));
/** What in the artwork needs version 3, or null. */
function newArtwork(node: SceneNode): string | null {
  if (node.kind === 'path') return node.shapes ? 'Shape keys require' : null;
  if (node.component) return 'Placed artboards require';
  for (const child of node.children) { const found = newArtwork(child); if (found) return found; }
  return null;
}

interface RuntimeNodeBase {
  readonly id: string;
  readonly name: string;
  readonly transform: Affine;
  readonly opacity: number;
  readonly visible: boolean;
  readonly paint: PaintStyle;
  readonly clipPath: string | null;
}
export interface RuntimeGroup extends RuntimeNodeBase { readonly kind: 'group'; readonly children: readonly RuntimeNode[]; readonly component?: ComponentInstance }
export interface RuntimePath extends RuntimeNodeBase {
  readonly kind: 'path';
  readonly keepBoundsWhenHidden?: boolean;
  readonly commands: readonly PathCommand[];
  readonly shapes?: readonly ShapeKey[];
}
export type RuntimeNode = RuntimeGroup | RuntimePath;
export interface RuntimeClipPath {
  readonly id: string;
  readonly units: 'userSpaceOnUse' | 'objectBoundingBox';
  readonly display: boolean;
  readonly transform: Affine;
  readonly shapes: readonly { readonly transform: Affine; readonly commands: readonly PathCommand[]; readonly clipRule: 'nonzero' | 'evenodd'; readonly visible: boolean }[];
}
export interface RuntimeLinearGradient {
  readonly id: string;
  readonly units: 'userSpaceOnUse' | 'objectBoundingBox';
  readonly transform: Affine;
  readonly x1: GradientCoordinate; readonly y1: GradientCoordinate;
  readonly x2: GradientCoordinate; readonly y2: GradientCoordinate;
  readonly stops: readonly { readonly offset: number; readonly color: string; readonly opacity: number }[];
}
export interface RuntimeScene {
  readonly width: number;
  readonly height: number;
  readonly viewBox: { readonly minX: number; readonly minY: number; readonly width: number; readonly height: number };
  readonly preserveAspectRatio: string;
  readonly root: RuntimeGroup;
  readonly clipPaths: readonly RuntimeClipPath[];
  readonly linearGradients: readonly RuntimeLinearGradient[];
}
export interface RuntimeBone {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly length: number;
  readonly restLocal: Affine;
  /** Two-bone IK solved after clips, blending and overrides. */
  readonly ik?: BoneIk;
}
export interface RuntimeWeightedBinding {
  readonly nodeId: string;
  readonly boneIds: readonly string[];
  readonly inverseBinds: readonly Affine[];
  readonly parts: readonly WeightedPart[];
  /** Present together, and only for hand-painted weights: painting is measured against the automatic weights. */
  readonly spacing?: number;
  readonly automatic?: AutomaticWeightSettings;
  readonly manual?: readonly string[];
}
export interface RuntimeArtboard {
  readonly id: string;
  readonly name: string;
  readonly scene: RuntimeScene;
  /** Rest hierarchy only; playback poses come from clips. */
  readonly rig: { readonly bones: readonly RuntimeBone[] };
  readonly bindings: readonly RigidBinding[];
  readonly weightedBindings: readonly RuntimeWeightedBinding[];
  readonly clips: readonly AnimationClip[];
  readonly stateMachine?: StateMachine;
}
/** Playback-only asset: no editor state, history, authoring metadata or original SVG source. */
export interface RuntimeAsset {
  readonly format: typeof RUNTIME_FORMAT;
  /** The lowest version that can carry the content: 2 adds clip events, 3 adds IK, shape keys, placed artboards, state machines, color and draw-order tracks. */
  readonly version: 1 | 2 | typeof RUNTIME_VERSION;
  readonly name: string;
  readonly artboards: readonly RuntimeArtboard[];
}
interface Prepared extends PlaybackDocument {
  readonly rigidMap: RigidBindings;
  readonly weightedMap: WeightedBindings;
}
const prepared = new WeakMap<RuntimeArtboard, Prepared>();

function fail(path: string, message: string): never { throw new Error(`${path}: ${message}`); }
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function only(value: unknown, path: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value)) fail(path, 'Expected an object');
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) fail(`${path}.${key}`, 'Unknown field');
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, 'Missing required field');
  return value;
}
/** Adds editor-only defaults; any runtime-provided copy of those fields is an unknown field. */
function withDefaults(value: unknown, path: string, defaults: Record<string, unknown>, forbidden: readonly string[] = []): unknown {
  if (!isRecord(value)) return value;
  for (const key of [...Object.keys(defaults), ...forbidden]) if (Object.hasOwn(value, key)) fail(`${path}.${key}`, 'Unknown field');
  return { ...value, ...defaults };
}
function list(value: unknown, map: (item: unknown, index: number) => unknown): unknown {
  return Array.isArray(value) ? value.map(map) : value;
}
function hydrateNode(value: unknown, path: string): unknown {
  const node = withDefaults(value, path, isRecord(value) && value.kind === 'path'
    ? { sourceId: null, locked: false, sourceKind: 'path' } : { sourceId: null, locked: false });
  if (!isRecord(node) || !Object.hasOwn(node, 'children')) return node;
  return { ...node, children: list(node.children, (child, i) => hydrateNode(child, `${path}.children[${i}]`)) };
}
/** Maps strict runtime JSON onto the editable playback shape so both share one validator. */
function hydrate(board: Record<string, unknown>, path: string): unknown {
  const sceneAt = `${path}.scene`;
  const scene = withDefaults(board.scene, sceneAt, { title: '', description: '' });
  const rig = withDefaults(board.rig, `${path}.rig`, { pose: null }), bones = isRecord(rig) ? rig.bones : undefined;
  // The validator rejects malformed bones before reading pose; rest is the playback default.
  const pose: Record<string, unknown> = Object.create(null);
  if (Array.isArray(bones)) for (const bone of bones) {
    if (isRecord(bone) && typeof bone.id === 'string' && !Object.hasOwn(pose, bone.id)) pose[bone.id] = bone.restLocal;
  }
  return {
    scene: isRecord(scene) ? { ...scene,
      ...(Object.hasOwn(scene, 'root') ? { root: hydrateNode(scene.root, `${sceneAt}.root`) } : {}),
      ...(Object.hasOwn(scene, 'clipPaths') ? { clipPaths: list(scene.clipPaths, (c, i) => withDefaults(c, `${sceneAt}.clipPaths[${i}]`, { sourceId: '' })) } : {}),
      ...(Object.hasOwn(scene, 'linearGradients') ? { linearGradients: list(scene.linearGradients, (g, i) =>
        withDefaults(g, `${sceneAt}.linearGradients[${i}]`, { sourceId: isRecord(g) ? g.id : null })) } : {}),
    } : scene,
    rig: isRecord(rig) ? { ...rig, pose,
      ...(Object.hasOwn(rig, 'bones') ? { bones: list(bones, (b, i) => withDefaults(b, `${path}.rig.bones[${i}]`, {}, ['influence'])) } : {}) } : rig,
    bindings: board.bindings,
    weightedBindings: list(board.weightedBindings, (b, i) => {
      const at = `${path}.weightedBindings[${i}]`;
      if (!isRecord(b) || !Array.isArray(b.manual) || !b.manual.length) return withDefaults(b, at, { spacing: 1, warnings: [] }, ['automatic', 'manual']);
      if (!Object.hasOwn(b, 'automatic')) fail(`${at}.automatic`, 'Missing required field');
      return withDefaults(b, at, { warnings: [] });
    }),
    clips: board.clips,
    ...(Object.hasOwn(board, 'stateMachine') ? { stateMachine: board.stateMachine } : {}),
  };
}
function runtimeNode(node: SceneNode): RuntimeNode {
  const base = { id: node.id, name: node.name, transform: node.transform, opacity: node.opacity,
    visible: node.visible, paint: node.paint, clipPath: node.clipPath };
  return node.kind === 'group' ? { ...base, kind: 'group', children: node.children.map(runtimeNode), ...(node.component ? { component: node.component } : {}) }
    : { ...base, kind: 'path', commands: node.commands, ...(node.shapes ? { shapes: node.shapes } : {}),
      ...(node.keepBoundsWhenHidden === undefined ? {} : { keepBoundsWhenHidden: node.keepBoundsWhenHidden }) };
}
function runtimeArtboard(id: string, name: string, doc: PlaybackDocument): RuntimeArtboard {
  const { scene } = doc;
  return {
    id, name,
    scene: { width: scene.width, height: scene.height, viewBox: scene.viewBox, preserveAspectRatio: scene.preserveAspectRatio,
      root: runtimeNode(scene.root) as RuntimeGroup,
      clipPaths: scene.clipPaths.map(c => ({ id: c.id, units: c.units, display: c.display, transform: c.transform, shapes: c.shapes })),
      linearGradients: (scene.linearGradients ?? []).map(g => ({ id: g.id, units: g.units, transform: g.transform,
        x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, stops: g.stops })) },
    rig: { bones: doc.rig.bones.map(b => ({ id: b.id, name: b.name, parentId: b.parentId, length: b.length, restLocal: b.restLocal, ...(b.ik ? { ik: b.ik } : {}) })) },
    bindings: doc.bindings.map(b => ({ nodeId: b.nodeId, boneId: b.boneId, inverseBind: b.inverseBind, bindWorld: b.bindWorld })),
    weightedBindings: doc.weightedBindings.map(b => ({ nodeId: b.nodeId, boneIds: b.boneIds, inverseBinds: b.inverseBinds, parts: b.parts,
      ...(b.manual?.length ? { spacing: b.spacing, automatic: b.automatic ?? automaticWeightSettings(doc.rig, b.spacing, 'balanced', b), manual: b.manual } : {}) })),
    clips: doc.clips, ...(doc.stateMachine ? { stateMachine: doc.stateMachine } : {}),
  };
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function remember(board: RuntimeArtboard, doc: PlaybackDocument): void {
  prepared.set(board, { ...doc, rigidMap: new Map(doc.bindings.map(b => [b.nodeId, b])),
    weightedMap: new Map(doc.weightedBindings.map(b => [b.nodeId, b])) });
}
function validate(value: unknown): RuntimeAsset {
  const header = isRecord(value) ? value : fail('$', 'Expected an object');
  if (header.format !== RUNTIME_FORMAT) fail('$.format', `Expected "${RUNTIME_FORMAT}"; choose a Rigleaf runtime asset, not an editable project`);
  const version = header.version;
  if (version !== 1 && version !== 2 && version !== RUNTIME_VERSION) fail('$.version', `Unsupported or missing runtime version${typeof version === 'number' ? ` ${version}` : ''}; this runtime reads versions 1 to ${RUNTIME_VERSION}`);
  const root = only(value, '$', ['format', 'version', 'name', 'artboards']);
  if (typeof root.name !== 'string' || !root.name.trim() || root.name.length > 65_536) fail('$.name', 'Expected a nonempty name');
  if (!Array.isArray(root.artboards) || !root.artboards.length || root.artboards.length > 256) fail('$.artboards', 'Expected 1–256 artboards');
  const check = playbackValidator(), ids = new Set<string>(), boards = new Map<RuntimeArtboard, PlaybackDocument>();
  const artboards = root.artboards.map((value: unknown, i) => {
    const path = `$.artboards[${i}]`, board = only(value, path, ['id', 'name', 'scene', 'rig', 'bindings', 'weightedBindings', 'clips'], ['stateMachine']);
    if (typeof board.id !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,255}$/.test(board.id)) fail(`${path}.id`, 'Expected a safe local ID');
    if (ids.has(board.id)) fail(`${path}.id`, `Duplicate ID ${board.id}`);
    ids.add(board.id);
    if (version === 1 && Array.isArray(board.clips)) for (const [index, clip] of board.clips.entries()) {
      if (isRecord(clip) && Object.hasOwn(clip, 'events')) fail(`${path}.clips[${index}].events`, 'Clip events require runtime version 2');
    }
    if (version < RUNTIME_VERSION && Object.hasOwn(board, 'stateMachine')) fail(`${path}.stateMachine`, `State machines require runtime version ${RUNTIME_VERSION}`);
    if (version < RUNTIME_VERSION && isRecord(board.rig) && Array.isArray(board.rig.bones)) for (const [index, bone] of board.rig.bones.entries()) {
      if (isRecord(bone) && Object.hasOwn(bone, 'ik')) fail(`${path}.rig.bones[${index}].ik`, `IK requires runtime version ${RUNTIME_VERSION}`);
    }
    if (version < RUNTIME_VERSION && Array.isArray(board.clips)) for (const [i, clip] of board.clips.entries()) {
      if (isRecord(clip) && Array.isArray(clip.tracks)) for (const [j, track] of clip.tracks.entries()) {
        if (isRecord(track) && needsVersion3(track.property)) fail(`${path}.clips[${i}].tracks[${j}].property`, `This channel requires runtime version ${RUNTIME_VERSION}`);
      }
    }
    if (typeof board.name !== 'string' || !board.name.trim() || board.name.length > 65_536) fail(`${path}.name`, 'Expected a nonempty name');
    const doc = check(hydrate(board, path), path);
    const needs = version < RUNTIME_VERSION && newArtwork(doc.scene.root);
    if (needs) fail(`${path}.scene`, `${needs} runtime version ${RUNTIME_VERSION}`);
    const result = runtimeArtboard(board.id, board.name, doc);
    boards.set(result, doc);
    return result;
  });
  try { validateComponents(artboards); }
  catch (error) { fail('$.artboards', error instanceof Error ? error.message : String(error)); }
  const asset = freeze({ format: RUNTIME_FORMAT, version, name: root.name, artboards } as RuntimeAsset);
  for (const [board, doc] of boards) remember(board, doc);
  return asset;
}

/** Compile a validated project into a playback asset. The project is read, never mutated;
 * the result shares no mutable structure with it. */
export function compileRuntimeAsset(project: ProjectFile): RuntimeAsset {
  const version = project.artboards.some(({ document }) => document.rig.bones.some(bone => bone.ik) || newArtwork(document.scene.root) || document.stateMachine
    || document.clips.some(clip => clip.tracks.some(track => needsVersion3(track.property)))) ? RUNTIME_VERSION
    : project.artboards.some(board => board.document.clips.some(clip => clip.events !== undefined)) ? 2 : 1;
  return validate(JSON.parse(stringifyBounded({ format: RUNTIME_FORMAT, version, name: project.name,
    artboards: project.artboards.map(board => runtimeArtboard(board.id, board.name, board.document)) })));
}
/** Serialize after full validation; -0 in inverse binds is preserved exactly. */
export function encodeRuntimeAsset(asset: RuntimeAsset): string {
  return stringifyBounded(validate(JSON.parse(stringifyBounded(asset))));
}
/** Parse and validate untrusted runtime JSON: version, references, hierarchy, weights and clips. */
export function decodeRuntimeAsset(source: string): RuntimeAsset {
  return validate(parseBoundedJson(source));
}
const REST_CLIP: AnimationClip = Object.freeze({ id: 'rest', name: 'Rest', duration: 1, tracks: Object.freeze([]) });
function preparedBoard(asset: RuntimeAsset, artboardId: string): Prepared {
  const board = asset.artboards.find(candidate => candidate.id === artboardId);
  if (!board) throw new Error(`Unknown runtime artboard ${artboardId}`);
  const doc = prepared.get(board);
  if (!doc) throw new Error('Runtime artboards must come from decodeRuntimeAsset or compileRuntimeAsset');
  return doc;
}
/** Absolute local values of a clip (or the rest pose for `null`), before blending or overrides. */
export function sampleRuntimeClip(asset: RuntimeAsset, artboardId: string, clipId: string | null, seconds: number, loop = false, beforeKey = false): ClipValues {
  const doc = preparedBoard(asset, artboardId);
  const clip = clipId === null ? REST_CLIP : doc.clips.find(candidate => candidate.id === clipId);
  if (!clip) throw new Error(`Unknown clip ${clipId} on artboard ${artboardId}`);
  return sampleAnimation(doc.scene, doc.rig, clip, seconds, loop, beforeKey);
}
const libraries = new WeakMap<RuntimeAsset, BoardLibrary>();
export function boardLibrary(asset: RuntimeAsset): BoardLibrary {
  let library = libraries.get(asset);
  if (!library) libraries.set(asset, library = new Map(asset.artboards.map(board => [board.id, board])));
  return library;
}
/** Without the artboards placed in it. For artboards from `boardLibrary` or `liveArtboard`. */
export function evaluateBoardValues(board: RuntimeArtboard, values: ClipValues): AnimationPreview {
  const doc = prepared.get(board)!;
  return evaluateAnimationValues(doc.scene, doc.rig, doc.rigidMap, doc.weightedMap, values);
}
export const evaluateBoard: EvaluateBoard = (board, clip, seconds, beforeKey) => {
  const { scene, rig } = prepared.get(board)!;
  return evaluateBoardValues(board, sampleAnimation(scene, rig, clip ?? REST_CLIP, seconds, false, beforeKey));
};
/** An editor document as the player would see it, for showing it inside another artboard. Not validated or copied. */
export function liveArtboard(id: string, name: string, doc: PlaybackDocument): RuntimeArtboard {
  const board = runtimeArtboard(id, name, doc);
  remember(board, doc);
  return board;
}
/** Shared deformation/artwork frame from sampled, blended or overridden values. Placed artboards run on `clock`, or as `runs` say. */
export function evaluateRuntimeValues(asset: RuntimeAsset, artboardId: string, values: ClipValues, clock = values.time, beforeKey = false, runs?: PlacedRuns): AnimationPreview {
  const doc = preparedBoard(asset, artboardId);
  return withComponents(doc.scene.root, evaluateAnimationValues(doc.scene, doc.rig, doc.rigidMap, doc.weightedMap, values), boardLibrary(asset), clock, evaluateBoard, beforeKey, runs);
}
/** Evaluate a clip (or the rest pose for `null`) with the same shared evaluator the editor previews use. */
export function evaluateRuntimeClip(asset: RuntimeAsset, artboardId: string, clipId: string | null, seconds: number, loop = false, beforeKey = false): AnimationPreview {
  return evaluateRuntimeValues(asset, artboardId, sampleRuntimeClip(asset, artboardId, clipId, seconds, loop, beforeKey), seconds, beforeKey);
}
