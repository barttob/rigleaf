import { changesCompositing, copiedScene, usedDefinitions } from './artwork-copy.ts';
import type { ArtworkCopy } from './artwork-copy.ts';
import { copyName } from './names.ts';
import { animationDefaults, keyChannel, movedTime, sortMovedKeys } from '../animation/authoring.ts';
import type { KeyReference } from '../animation/authoring.ts';
import { boneRestChanges, shiftWithRest } from '../animation/rest-shift.ts';
import type { RestChange } from '../animation/rest-shift.ts';
import { compileAnimation, easingFor, isColorProperty, isShapeProperty, isTransformProperty, sameKeyTime, stepSignChanges } from '../animation/clips.ts';
import type { AnimationClip, ChannelProperty, ClipEvent, Easing, Keyframe, Track } from '../animation/clips.ts';
import { mapGraphs, validateStateMachine, type StateMachine } from '../animation/state-machine.ts';
import { IDENTITY, inverse, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { Point } from '../math/affine.ts';
import type { ProjectArtboard, ProjectDocument } from '../project/types.ts';
import {
  EMPTY_RIG, createRigBone, deleteRigBone, editRigBone, renameRigBone, reparentRigBone,
  addRigCopy, copyRigTrees, createRigIk, evaluateRig, resetRigPose, rigDescendants, rigLocal, setRigIk, setRigInfluence, setRigLength, setRigLocal, similarityScale, transformRigTree,
} from '../rig/authoring.ts';
import type { BoneEdit, BoneIk, BoneInfluence, RigMode, RigSelection, RigState } from '../rig/authoring.ts';
import type { IkBend } from '../rig/ik.ts';
import { EMPTY_BINDINGS, evaluateRigid, rebindRigidRest } from '../rig/binding.ts';
import type { RigidBindings, RigidBinding } from '../rig/binding.ts';
import { readRigGuide } from '../rig/guide.ts';
import type { RigGuideReport } from '../rig/guide.ts';
import { automaticWeightSettings, automaticWeightedBinding, createFittedWeightedBinding, createWeightedBinding, EMPTY_WEIGHTED_BINDINGS, evaluateWeighted, MAX_WEIGHTED_SPACING, MIN_WEIGHTED_SPACING, rebindWeightedRest, resampleWeightedBinding, suggestedBones, transformWeighted, withWeightedBones } from '../rig/weighted.ts';
import type { AutomaticWeightSettings, WeightedBinding, WeightedBindings, WeightedEvaluation } from '../rig/weighted.ts';
import { applyWeightStroke, setWeightedVertexWeight } from '../rig/weight-edit.ts';
import type { WeightBrush, WeightVertex } from '../rig/weight-edit.ts';
import { shapeWeighted } from '../rig/weighted-shapes.ts';
import { editablePaths, pathCommands } from '../geometry/path-edit.ts';
import { MAX_SHAPE_KEYS, shapesMatch } from '../geometry/shape-keys.ts';
import { pathData, type PathCommand } from '../import/path.ts';
import { solidColor } from '../scene/color.ts';
import type { ComponentInstance, GroupNode, PathNode, SceneNode, ShapeKey, SvgScene } from '../scene/types.ts';

type Direction = 'forward' | 'backward' | 'front' | 'back';
interface Snapshot {
  readonly scene: SvgScene;
  readonly selection: readonly string[];
  readonly rig: RigState;
  readonly bindings: RigidBindings;
  readonly weightedBindings: WeightedBindings;
  readonly rigSelection: RigSelection | null;
  readonly clips: readonly AnimationClip[];
  readonly stateMachine: StateMachine | null;
}
interface HistoryEntry {
  readonly label: string;
  readonly before: Snapshot;
  readonly after: Snapshot;
}
interface TransformTarget {
  readonly node: SceneNode;
  readonly parentInverse: Affine;
  readonly world: Affine;
}
interface Gesture {
  readonly kind: 'artwork';
  readonly label: string;
  readonly before: Snapshot;
  readonly targets: readonly TransformTarget[];
  readonly ancestors: ReadonlySet<string>;
  readonly baselineNodes: ReadonlyMap<string, SceneNode>;
  readonly boundWorlds: ReadonlyMap<string, Affine>;
  readonly weightedIds: readonly string[];
  /** Root bones that move with this artwork. */
  readonly skeletons: readonly string[];
}
/** Bones that actually influence a weighted binding. */
const influencingBones = new WeakMap<WeightedBinding, ReadonlySet<string>>();
function bonesOf(binding: WeightedBinding): ReadonlySet<string> {
  let bones = influencingBones.get(binding);
  if (!bones) {
    const used = new Set<number>();
    for (const part of binding.parts) for (const ring of part.contours) for (const sample of ring) for (const { bone, weight } of sample.influences) if (weight > 0) used.add(bone);
    influencingBones.set(binding, bones = new Set([...used].map(index => binding.boneIds[index]!)));
  }
  return bones;
}
/** Root bones whose attached artwork is entirely `inside`: together they are a whole character. */
function wholeSkeletons(rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, inside: (id: string) => boolean): string[] {
  const attached = new Map<string, boolean>();
  const attach = (bone: string, id: string): void => { attached.set(bone, (attached.get(bone) ?? true) && inside(id)); };
  for (const binding of bindings.values()) attach(binding.boneId, binding.nodeId);
  for (const binding of weighted.values()) for (const bone of bonesOf(binding)) attach(bone, binding.nodeId);
  return rig.bones.filter(bone => bone.parentId === null).map(bone => bone.id).filter(root => {
    const states = [root, ...rigDescendants(rig, root)].flatMap(id => attached.has(id) ? [attached.get(id)!] : []);
    return states.length > 0 && states.every(Boolean);
  });
}
/** Add the IK targets that steer only these skeletons and carry no artwork, so a moved or copied limb keeps its pose. */
function withIkTargets(rig: RigState, bindings: RigidBindings, weighted: WeightedBindings, roots: readonly string[]): readonly string[] {
  if (!roots.length || !rig.bones.some(bone => bone.ik)) return roots;
  const top = new Map<string, string>();
  for (const { id, parentId } of rig.bones) if (parentId === null) for (const bone of [id, ...rigDescendants(rig, id)]) top.set(bone, id);
  const attached = new Set([...[...bindings.values()].map(binding => binding.boneId), ...[...weighted.values()].flatMap(binding => [...bonesOf(binding)])]
    .map(bone => top.get(bone)!));
  const chosen = new Set(roots), steered = new Map<string, boolean>();
  for (const bone of rig.bones) if (bone.ik) {
    const target = top.get(bone.ik.targetId)!;
    steered.set(target, (steered.get(target) ?? true) && chosen.has(top.get(bone.id)!));
  }
  return [...roots, ...[...steered].filter(([target, only]) => only && !chosen.has(target) && !attached.has(target)).map(([target]) => target)];
}
/** Copied state expressed in this document's rig, plus the skeletons that came along. */
interface CarriedRig {
  readonly scene: SvgScene;
  readonly rig: RigState;
  readonly bindings: RigidBindings;
  readonly weightedBindings: WeightedBindings;
  /** Copied bone ID → its new bone. Shared bones are absent. */
  readonly bones: ReadonlyMap<string, string>;
  /** False when an attachment was dropped because its skeleton is only partly covered by the copy. */
  readonly complete: boolean;
}
interface BoneGesture {
  readonly kind: 'bone';
  readonly label: string;
  readonly before: Snapshot;
  readonly id: string;
  readonly mode: RigMode;
}
interface WeightGesture {
  readonly frame?: WeightedEvaluation;
  readonly kind: 'weight';
  readonly label: string;
  readonly before: Snapshot;
  readonly nodeId: string;
  readonly boneId: string;
}
/** Artwork as it looks with one shape key at full strength. */
export interface ShapeView {
  readonly scene: SvgScene;
  readonly weightedBindings: WeightedBindings;
}
interface PathGesture {
  readonly kind: 'path';
  readonly label: string;
  readonly before: Snapshot;
  readonly node: PathNode;
  readonly world: Affine;
}
interface ClipGesture {
  readonly kind: 'clip';
  readonly label: string;
  readonly before: Snapshot;
  readonly original: AnimationClip;
}

const HISTORY_LIMIT = 100;
const EMPTY_SELECTION: readonly string[] = Object.freeze([]);
const EMPTY_CLIPS: readonly AnimationClip[] = Object.freeze([]);

function sameEasing(a: Easing | undefined, b: Easing | undefined): boolean {
  a ??= 'linear';
  b ??= 'linear';
  return a === b || (typeof a === 'object' && typeof b === 'object'
    && a.kind === b.kind && a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2);
}

function sameClipEvents(a: readonly ClipEvent[] = [], b: readonly ClipEvent[] = []): boolean {
  return a.length === b.length && a.every((event, index) => event.time === b[index]!.time && event.name === b[index]!.name);
}

function samePivot(a: Track, b: Track): boolean {
  return a.target !== 'artwork' || b.target !== 'artwork' ||
    (a.pivot?.x === b.pivot?.x && a.pivot?.y === b.pivot?.y);
}

function sameClip(a: AnimationClip, b: AnimationClip): boolean {
  return a.id === b.id && a.name === b.name && a.duration === b.duration && a.tracks.length === b.tracks.length
    && sameClipEvents(a.events, b.events)
    && a.tracks.every((track, index) => {
      const other = b.tracks[index]!;
      return track.target === other.target && track.id === other.id && track.property === other.property
        && samePivot(track,other)
        && track.keys.length === other.keys.length && track.keys.every((key, keyIndex) => {
          const otherKey = other.keys[keyIndex]!;
          return key.time === otherKey.time && key.value === otherKey.value && sameEasing(key.easing, otherKey.easing);
        });
    });
}

function freezeClip(clip: AnimationClip): AnimationClip {
  const { events, ...settings } = clip;
  return Object.freeze({ ...settings,
    ...(events?.length ? { events: Object.freeze(events.map(event => Object.freeze({ ...event }))) } : {}),
    tracks: Object.freeze(clip.tracks.map(track => Object.freeze({
    ...track, ...(track.target === 'artwork' && track.pivot ? { pivot: Object.freeze({ ...track.pivot }) } : {}),
    keys: Object.freeze(track.keys.map(key => Object.freeze({
      time: key.time, value: key.value,
      easing: typeof key.easing === 'object' ? Object.freeze({ ...key.easing }) : key.easing ?? 'linear',
    }))),
  }))) });
}

function referencedKeys(clip: AnimationClip, references: readonly KeyReference[]): Map<number, Set<number>> {
  const selected = new Map<number, Set<number>>();
  for (const reference of references) {
    const track = Number.isInteger(reference.track) ? clip.tracks[reference.track] : undefined;
    if (!track || !track.keys.some(key => key.time === reference.time)) throw new Error('Unknown animation key');
    let times = selected.get(reference.track);
    if (!times) { times = new Set(); selected.set(reference.track, times); }
    times.add(reference.time);
  }
  return selected;
}

function sameTransform(a: Affine, b: Affine): boolean {
  return a.every((value, index) => value === b[index]);
}

function validateTransform(matrix: Affine): void {
  if (matrix.length !== 6) throw new Error('An affine transform must contain six numbers');
  // Also checks finite components, determinant and inverse overflow.
  inverse(matrix);
}

/** Filled in while binding a selection, so the outcome can be explained. */
export interface WeightedBindReport { bound: number; attached: number; readonly skipped: string[] }
function sameWeightedBinding(a: WeightedBinding, b: WeightedBinding): boolean {
  return a.spacing === b.spacing
    && (a.manual?.length ?? 0) === (b.manual?.length ?? 0)
    && (a.manual?.every((key, index) => key === b.manual?.[index]) ?? true)
    && (a.automatic === b.automatic || (!!a.automatic && !!b.automatic
      && a.automatic.preset === b.automatic.preset && a.automatic.blend === b.automatic.blend
      && a.automatic.bones.length === b.automatic.bones.length
      && a.automatic.bones.every((bone, index) => {
        const other = b.automatic!.bones[index]!;
        return bone.boneId === other.boneId && bone.range === other.range && bone.softness === other.softness;
      })))
    && a.boneIds.length === b.boneIds.length
    && a.boneIds.every((id, index) => id === b.boneIds[index])
    && a.inverseBinds.every((matrix, index) => sameTransform(matrix, b.inverseBinds[index]!))
    && a.warnings.length === b.warnings.length
    && a.warnings.every((warning, index) => warning === b.warnings[index])
    && a.parts.length === b.parts.length
    && a.parts.every((part, index) => {
      const other = b.parts[index]!;
      return part.fill === other.fill && part.opacity === other.opacity && (part.layer ?? 'fill') === (other.layer ?? 'fill')
        && (part.gradient === other.gradient || (!!part.gradient && !!other.gradient
          && part.gradient.id === other.gradient.id && part.gradient.x1 === other.gradient.x1 && part.gradient.y1 === other.gradient.y1
          && part.gradient.x2 === other.gradient.x2 && part.gradient.y2 === other.gradient.y2
          && sameTransform(part.gradient.transform, other.gradient.transform)
          && part.gradient.stops.length === other.gradient.stops.length
          && part.gradient.stops.every((stop, i) => {
            const next = other.gradient!.stops[i]!;
            return stop.offset === next.offset && stop.color === next.color && stop.opacity === next.opacity;
          })))
        && part.contours.length === other.contours.length
        && part.contours.every((contour, contourIndex) => {
          const otherContour = other.contours[contourIndex]!;
          return contour.length === otherContour.length && contour.every((sample, sampleIndex) => {
            const otherSample = otherContour[sampleIndex]!;
            return sample.point.x === otherSample.point.x && sample.point.y === otherSample.point.y
              && sample.influences.length === otherSample.influences.length
              && sample.influences.every((influence, influenceIndex) => {
                const otherInfluence = otherSample.influences[influenceIndex]!;
                return influence.bone === otherInfluence.bone && influence.weight === otherInfluence.weight;
              });
          });
        });
    });
}

/** An immutable artwork scene with selection-aware, bounded command history. */
export class ArtworkDocument {
  private currentScene: SvgScene;
  private selected: readonly string[] = EMPTY_SELECTION;
  private currentRig: RigState = EMPTY_RIG;
  private currentBindings: RigidBindings = EMPTY_BINDINGS;
  private currentWeightedBindings: WeightedBindings = EMPTY_WEIGHTED_BINDINGS;
  private selectedBone: RigSelection | null = null;
  private currentMode: RigMode = 'setup';
  private currentClips: readonly AnimationClip[] = EMPTY_CLIPS;
  private animationActive = false;
  private nextClipId = 1;
  private nextBoneId = 1;
  private nodeIndex = new Map<string, SceneNode>();
  private parents = new Map<string, string | null>();
  private readonly usedIds = new Set<string>();
  private nextId = 1;
  private readonly past: HistoryEntry[] = [];
  private readonly future: HistoryEntry[] = [];
  private gesture: Gesture | BoneGesture | WeightGesture | PathGesture | ClipGesture | null = null;
  private currentMachine: StateMachine | null = null;
  private commitValidator: ((state: ProjectDocument) => void) | null = null;

  constructor(scene: SvgScene) {
    this.currentScene = scene;
    this.install(scene);
    for (const id of this.nodeIndex.keys()) this.usedIds.add(id);
    for (const clip of scene.clipPaths) this.usedIds.add(clip.id);
    for (const gradient of scene.linearGradients ?? []) this.usedIds.add(gradient.id);
    for (const id of this.usedIds) {
      const match = /^edit-(\d+)$/.exec(id);
      if (match && Number.isSafeInteger(Number(match[1]))) this.nextId = Math.max(this.nextId,Number(match[1])+1);
    }
  }

  /** Restore validated authoring data directly, without replaying commands or importing source SVG. */
  static fromProject(project: ProjectArtboard): ArtworkDocument {
    const { document: state, editor } = project;
    const document = new ArtworkDocument(state.scene);
    document.currentRig = Object.freeze({
      bones: Object.freeze(state.rig.bones.map(bone => Object.freeze({
        ...bone, restLocal: Object.isFrozen(bone.restLocal) ? bone.restLocal : Object.freeze([...bone.restLocal]) as Affine,
      }))),
      pose: Object.freeze(Object.fromEntries(Object.entries(state.rig.pose).map(([id, local]) => [
        id, Object.isFrozen(local) ? local : Object.freeze([...local]) as Affine,
      ]))),
    });
    document.currentBindings = new Map(state.bindings.map(binding => [binding.nodeId, binding]));
    document.currentWeightedBindings = new Map(state.weightedBindings.map(binding => [binding.nodeId, binding]));
    document.currentClips = Object.freeze(state.clips.map(freezeClip));
    document.currentMachine = state.stateMachine ?? null;
    document.selected = Object.freeze([...editor.selection]);
    document.selectedBone = editor.boneSelection ? Object.freeze({ ...editor.boneSelection }) : null;
    document.currentMode = editor.mode === 'setup' ? 'setup' : 'pose';
    document.animationActive = editor.mode === 'animate';
    document.nextId = state.ids.nextNode;
    document.nextBoneId = state.ids.nextBone;
    document.nextClipId = state.ids.nextClip;
    document.usedIds.clear();
    for (const id of state.ids.usedNodeIds) document.usedIds.add(id);
    return document;
  }

  /** Capture only completed authoring state; map containers stay private. Reservations list live
   * scene/clip IDs: counters already exceed every generated `edit-N`, and history is never saved. */
  projectState(): ProjectDocument {
    this.requireIdle();
    return this.captureState();
  }

  /** Every recorded command must still produce a savable project; a rejection rolls the command back. */
  setCommitValidator(validator: ((state: ProjectDocument) => void) | null): void {
    this.commitValidator = validator;
  }

  private captureState(): ProjectDocument {
    return Object.freeze({
      scene: this.scene, rig: this.rig,
      bindings: Object.freeze([...this.bindings.values()]),
      weightedBindings: Object.freeze([...this.weightedBindings.values()]),
      clips: this.clips, ...(this.stateMachine ? { stateMachine: this.stateMachine } : {}),
      ids: Object.freeze({
        nextNode: this.nextId, nextBone: this.nextBoneId, nextClip: this.nextClipId,
        usedNodeIds: Object.freeze([...this.nodeIndex.keys(), ...this.scene.clipPaths.map(clip => clip.id),
          ...(this.scene.linearGradients ?? []).map(gradient => gradient.id)]),
      }),
    });
  }

  get scene(): SvgScene { return this.currentScene; }
  get selection(): readonly string[] { return this.selected; }
  get rig(): RigState { return this.currentRig; }
  get bindings(): RigidBindings { return this.currentBindings; }
  get weightedBindings(): WeightedBindings { return this.currentWeightedBindings; }
  get rigSelection(): RigSelection | null { return this.selectedBone; }
  get mode(): RigMode { return this.currentMode; }
  get clips(): readonly AnimationClip[] { return this.currentClips; }
  get stateMachine(): StateMachine | null { return this.currentMachine; }
  get animating(): boolean { return this.animationActive; }
  get nodes(): ReadonlyMap<string, SceneNode> { return this.nodeIndex; }
  get hasActiveGesture(): boolean { return this.gesture !== null; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  get undoLabel(): string | null { return this.past.at(-1)?.label ?? null; }
  get redoLabel(): string | null { return this.future.at(-1)?.label ?? null; }

  select(ids: readonly string[]): void {
    this.requireIdle();
    const unique = [...new Set(ids)];
    for (const id of unique) this.node(id);
    const selection = unique.length > 1 ? unique.filter(id => id !== this.scene.root.id) : unique;
    this.selected = Object.freeze(selection);
    this.selectedBone = null;
  }

  selectBone(selection: RigSelection | null): void {
    this.requireIdle();
    if (selection) {
      rigLocal(this.rig, selection.id, this.mode);
      if (!['bone', 'joint', 'tip'].includes(selection.part)) throw new Error('Unknown bone selection part');
    }
    this.selectedBone = selection ? Object.freeze({ ...selection }) : null;
    this.selected = EMPTY_SELECTION;
  }

  setMode(mode: RigMode): void {
    this.requireIdle();
    if (mode !== 'setup' && mode !== 'pose') throw new Error('Unknown rig mode');
    this.currentMode = mode;
    this.animationActive = false;
  }

  setAnimating(active: boolean): void {
    this.requireIdle();
    this.animationActive = active;
    if (active) this.currentMode = 'pose';
  }

  /** Only Import can opt into adopting the source canvas on a blank board. */
  placeScene(imported: SvgScene, name: string, adoptCanvas = false, unwrap = false,
    attach?: (nodes: ReadonlyMap<string, string>, gradients: ReadonlyMap<string, string>) => void): boolean {
    this.requireIdle();
    this.requireSetup();
    const root = this.scene.root, empty = adoptCanvas && root.children.length === 0;
    const transform = empty ? IDENTITY : multiply(inverse(root.transform), imported.root.transform);
    validateTransform(transform);
    const clipIds = new Map(imported.clipPaths.map(clip => [clip.id, this.freshId()]));
    const gradientIds = new Map((imported.linearGradients ?? []).map(gradient => [gradient.id, this.freshId()]));
    const paintReference = (value: string | null): string | null => {
      if (value === null) return null;
      const match = /^url\(#([^)]+)\)$/.exec(value), id = match ? gradientIds.get(match[1]!) : undefined;
      return id ? `url(#${id})` : value;
    };
    const nodeIds = new Map<string, string>();
    const clone = (node: SceneNode): SceneNode => {
      const id = this.freshId(), clipPath = node.clipPath === null ? null : clipIds.get(node.clipPath)!;
      nodeIds.set(node.id, id);
      const paint = { ...node.paint, fill: paintReference(node.paint.fill), stroke: paintReference(node.paint.stroke) };
      return node.kind === 'group' ? this.linked({ ...node, id, paint, clipPath, children: node.children.map(clone) }) : { ...node, id, paint, clipPath };
    };
    // Pasted layers join the artboard directly; a placed file keeps one group around its content.
    const placed = unwrap ? imported.root.children.map(child => ({ ...clone(child), transform: multiply(transform, child.transform) }))
      : [{ ...clone(imported.root), name: name.trim() || 'Placed artwork', transform }];
    // Keep the original SVG's compositing boundary around its own children only.
    const isolate = root.clipPath !== null || root.opacity !== 1 || !root.visible || root.locked;
    const children = isolate && root.children.length
      ? [{ ...root, id: this.freshId(), transform: IDENTITY }] : root.children;
    const before = this.snapshot();
    this.install({
      ...this.scene,
      ...(empty ? { width: imported.width, height: imported.height, viewBox: imported.viewBox,
        preserveAspectRatio: imported.preserveAspectRatio, title: imported.title, description: imported.description } : {}),
      root: { ...root, transform: empty ? imported.root.transform : root.transform,
        ...(isolate ? { clipPath:null, opacity:1, visible:true, locked:false, sourceId:null } : {}),
        children: [...children, ...placed] },
      clipPaths: [...this.scene.clipPaths, ...imported.clipPaths.map(clip => ({ ...clip, id: clipIds.get(clip.id)! }))],
      linearGradients: [...(this.scene.linearGradients ?? []),
        ...(imported.linearGradients ?? []).map(gradient => ({ ...gradient, id: gradientIds.get(gradient.id)! }))],
    });
    this.selected = Object.freeze(placed.map(node => node.id));
    this.selectedBone = null;
    try { attach?.(nodeIds, gradientIds); }
    catch (error) { this.restore(before); throw error; }
    this.record(unwrap ? 'Paste layers' : imported.root.component ? 'Place artboard' : 'Place SVG', before);
    return true;
  }

  /** Show another artboard of the project here. `transform` is in artboard coordinates. */
  placeComponent(component: ComponentInstance, name: string, transform: Affine): boolean {
    return this.placeScene({ ...this.scene, clipPaths: [], linearGradients: [], root: {
      id: 'component', sourceId: null, name, kind: 'group', transform, opacity: 1, visible: true, locked: false,
      paint: this.scene.root.paint, clipPath: null, children: [], component,
    } }, name);
  }

  setComponent(id: string, component: ComponentInstance): boolean {
    this.requireIdle();
    this.requireSetup();
    const node = this.groupNode(id);
    if (!node.component) throw new Error(`“${node.name}” does not show another artboard`);
    this.requireEditable([node], false);
    if ((['artboardId', 'clip', 'loop', 'speed', 'start', 'states'] as const).every(key => component[key] === node.component![key])) return false;
    return this.replace('Edit component', new Map([[id, [{ ...node, component }]]]));
  }

  /** Resize the canvas extent only: root placement, artwork, samples and rig stay untouched. */
  resizeArtboard(width: number, height: number): boolean {
    this.requireIdle();
    if (![width, height].every(value => Number.isFinite(value) && value > 0 && value <= 1e9)) {
      throw new Error('Artboard dimensions must be positive and at most 1000000000');
    }
    if (this.scene.width === width && this.scene.height === height) return false;
    const before = this.snapshot();
    this.install({ ...this.scene, width, height, viewBox: { ...this.scene.viewBox, width, height } });
    this.record('Resize artboard', before);
    return true;
  }

  private newClip(name: string): AnimationClip {
    return { id: `clip-${this.nextClipId}`, name, duration: 2, tracks: [] };
  }

  createClip(name: string, tracks: readonly Track[] = []): boolean {
    this.requireIdle();
    this.requireAnimating();
    for (const track of tracks) this.requireKeyTarget(track.target, track.id, track.property);
    const clip = { ...this.newClip(name), tracks };
    // Reserve the counter first: the commit validator must see it exceed the new clip ID.
    this.nextClipId++;
    let changed = false;
    try { changed = this.replaceClips('Create clip', [...this.clips, clip]); }
    finally { if (!changed) this.nextClipId--; }
    return changed;
  }

  /** Copy a clip with its keys, length and events, right after the original. */
  duplicateClip(id: string): boolean {
    this.requireIdle();
    this.requireAnimating();
    const source = this.clip(id), index = this.clips.indexOf(source);
    const copy = { ...source, id: `clip-${this.nextClipId}`, name: copyName(source.name, new Set(this.clips.map(clip => clip.name))) };
    this.nextClipId++;
    let changed = false;
    try { changed = this.replaceClips('Duplicate clip', [...this.clips.slice(0, index + 1), copy, ...this.clips.slice(index + 1)]); }
    finally { if (!changed) this.nextClipId--; }
    return changed;
  }

  renameClip(id: string, name: string): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    return this.replaceClip('Rename clip', { ...clip, name });
  }

  /** States that played it show the rest pose. */
  deleteClip(id: string): boolean {
    this.requireIdle();
    this.requireAnimating();
    this.clip(id);
    return this.replaceClips('Delete clip', this.clips.filter(clip => clip.id !== id), this.stateMachine && mapGraphs(this.stateMachine, graph => (
      { ...graph, states: graph.states.map(state => state.clip === id ? { ...state, clip: null } : state) })));
  }

  /** Replace or, with null, remove the artboard's state machine. The caller passes a new object; it is not copied.
   * Placed artboards connected to an input follow its new name, and let go of one that is gone. */
  setStateMachine(label: string, machine: StateMachine | null, renamed?: { readonly from: string; readonly to: string }): boolean {
    this.requireIdle();
    if (machine === this.stateMachine) return false;
    if (machine) validateStateMachine(machine, new Set(this.clips.map(clip => clip.id)), this.nodeIndex);
    const before = this.snapshot(), linked = new Map<string, readonly SceneNode[]>();
    this.currentMachine = machine;
    for (const node of this.nodeIndex.values()) {
      const next = this.linked(node, name => name === renamed?.from ? renamed.to : name);
      if (next !== node) linked.set(node.id, [next]);
    }
    if (linked.size) this.install(this.rewrite(this.scene, linked, this.ancestorsOf([...linked.keys()])));
    this.record(label, before);
    return true;
  }

  /** A placed artboard connected only to inputs that this artboard has. */
  private linked(node: SceneNode, rename = (name: string): string => name): SceneNode {
    if (node.kind !== 'group' || !node.component?.states) return node;
    const { links } = node.component.states, inputs = new Set(this.stateMachine?.inputs.map(input => input.name));
    const kept = links.map(link => { const from = rename(link.from); return from === link.from ? link : { ...link, from }; }).filter(({ from }) => inputs.has(from));
    return kept.length === links.length && kept.every((link, i) => link === links[i]) ? node : { ...node, component: { ...node.component, states: { links: kept } } };
  }

  setClipDuration(id: string, duration: number): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    if (Number.isFinite(duration) && duration > 0) {
      const late = clip.tracks.flatMap(track => track.keys.filter(key => key.time > duration).map(key => ({ id: track.id, target: track.target, time: key.time })));
      if (late.length) {
        const last = late.reduce((a, b) => b.time > a.time ? b : a);
        const name = last.target === 'bone' ? this.rig.bones.find(bone => bone.id === last.id)?.name : this.nodes.get(last.id)?.name;
        const seconds = (time: number): string => `${Number(time.toFixed(3))} s`;
        throw new Error(`${late.length} key${late.length === 1 ? ' is' : 's are'} after ${seconds(duration)}; the last is “${name ?? last.id}” at ${seconds(last.time)}. Move or delete ${late.length === 1 ? 'it' : 'them'} before shortening the clip.`);
      }
      const event = clip.events?.findLast(item => item.time > duration);
      if (event) throw new Error(`Event “${event.name}” is at ${Number(event.time.toFixed(3))} s. Remove it before shortening the clip.`);
    }
    return this.replaceClip('Change clip duration', { ...clip, duration });
  }

  addClipEvent(id: string, event: ClipEvent): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    const events = [...clip.events ?? [], { time: event.time, name: event.name.trim() }].sort((a, b) => a.time - b.time);
    return this.replaceClip('Add clip event', { ...clip, events });
  }

  removeClipEvent(id: string, index: number): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(id);
    if (!clip.events?.[index]) return false;
    return this.replaceClip('Remove clip event', { ...clip, events: clip.events.filter((_, i) => i !== index) });
  }

  insertKey(
    clipId: string, target: 'bone' | 'artwork', id: string, property: ChannelProperty,
    time: number, value: number, easing: Easing = 'linear',
  ): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(clipId);
    this.requireKeyTarget(target, id, property);
    return this.replaceClip('Insert key', keyChannel(this.scene,this.rig,clip,target,id,property,{time,value,easing}));
  }

  updateKeys(
    clipId: string, keys: readonly KeyReference[],
    change: { time?: number; value?: number; easing?: Easing }, duplicate = false,
  ): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(clipId);
    const selected = referencedKeys(clip, keys);
    if (!selected.size) return false;
    let first = Infinity;
    for (const [index, times] of selected) {
      const track = clip.tracks[index]!;
      this.requireKeyTarget(track.target, track.id, track.property);
      for (const time of times) first = Math.min(first, time);
    }
    const destination = change.time ?? first;
    const moving = !sameKeyTime(destination,first);
    if (duplicate && !moving) throw new Error('Duplicating keys requires a different time');
    const tracks = clip.tracks.map((track, index): Track => {
      const times = selected.get(index);
      if (!times) return track;
      const edited: Keyframe[] = [];
      for (const key of track.keys) {
        if (!times.has(key.time)) { edited.push(key); continue; }
        if (duplicate) edited.push(key);
        edited.push({
          time: moving ? movedTime(key.time,first,destination,clip.duration) : key.time,
          value: change.value ?? key.value,
          easing: easingFor(track.property, change.easing ?? key.easing ?? 'linear'),
        });
      }
      const next = moving ? sortMovedKeys(edited) : edited;
      return { ...track, keys: change.value === undefined ? next : stepSignChanges(track.property, next) };
    });
    return this.replaceClip(duplicate ? 'Duplicate keys' : 'Edit keys', { ...clip, tracks });
  }

  deleteKeys(clipId: string, keys: readonly KeyReference[]): boolean {
    this.requireIdle();
    this.requireAnimating();
    const clip = this.clip(clipId);
    const selected = referencedKeys(clip, keys);
    if (!selected.size) return false;
    for (const index of selected.keys()) {
      const track = clip.tracks[index]!;
      this.requireKeyTarget(track.target, track.id, track.property);
    }
    const tracks = clip.tracks.flatMap((track, index): Track[] => {
      const times = selected.get(index);
      if (!times) return [track];
      const remaining = track.keys.filter(key => !times.has(key.time));
      return remaining.length ? [{ ...track, keys: remaining }] : [];
    });
    return this.replaceClip('Delete keys', { ...clip, tracks });
  }

  /** With no clips, a null ID starts a provisional clip. Only committed keys consume its ID. */
  beginClipGesture(clipId: string | null, label: string): AnimationClip {
    this.requireIdle();
    this.requireAnimating();
    if (clipId === null && this.clips.length) throw new Error('Select an animation clip');
    const original = clipId === null ? freezeClip(this.newClip('Clip 1')) : this.clip(clipId);
    this.gesture = { kind: 'clip', label, before: this.snapshot(), original };
    return original;
  }

  previewClip(clip: AnimationClip): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'clip' || gesture.original.id !== clip.id) throw new Error('No matching clip gesture is active');
    const original = gesture.original;
    if (clip.duration !== original.duration || clip.name !== original.name || !sameClipEvents(clip.events, original.events)) {
      throw new Error('Key gestures cannot change clip settings');
    }
    for (const track of clip.tracks) {
      const before = original.tracks.find(candidate => candidate.target === track.target && candidate.id === track.id && candidate.property === track.property);
      if (!before || !samePivot(before,track) || before.keys.length !== track.keys.length || track.keys.some((key, index) => {
        const old = before.keys[index]!;
        return old.time !== key.time || old.value !== key.value || !sameEasing(old.easing, key.easing);
      })) this.requireKeyTarget(track.target, track.id, track.property);
    }
    for (const track of original.tracks) {
      if (!clip.tracks.some(candidate => candidate.target === track.target && candidate.id === track.id && candidate.property === track.property)) {
        this.requireKeyTarget(track.target, track.id, track.property);
      }
    }
    this.validateClips([clip]);
    if (sameClip(original, clip)) this.currentClips = gesture.before.clips;
    else if (!gesture.before.clips.length) this.currentClips = Object.freeze([freezeClip(clip)]);
    else this.currentClips = Object.freeze(gesture.before.clips.map(candidate => candidate.id === clip.id ? freezeClip(clip) : candidate));
  }

  setClipKeys(clip: AnimationClip, label = 'Set animation keys'): boolean {
    this.beginClipGesture(this.clips.length ? clip.id : null, label);
    try { this.previewClip(clip); return this.commitGesture(); }
    catch (error) { this.cancelGesture(); throw error; }
  }
  /** Append a validated guide and its rigid attachments as one all-domain command. */
  importRigGuide(source: string): RigGuideReport {
    this.requireIdle();
    this.requireSetup();
    const guide = readRigGuide(source, this.scene);
    for (const bone of guide.bones) if (bone.nodeId !== null) {
      if (this.bindings.has(bone.nodeId) || this.weightedBindings.has(bone.nodeId)) {
        throw new Error(`Guide target already has a binding: ${this.node(bone.nodeId).name}. Detach it before importing; existing bindings were preserved.`);
      }
      this.requireEditable([this.node(bone.nodeId)], true);
    }
    const bones = [...this.rig.bones], pose = { ...this.rig.pose };
    const imported = new Map<string, { id: string; world: Affine }>();
    let next = this.nextBoneId;
    const existing = new Set(bones.map(bone => bone.id));
    const bindings = new Map(this.bindings);
    const artwork = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    let rigidTargets = 0;
    for (const bone of guide.bones) {
      let id: string;
      do { id = `bone-${next++}`; } while (existing.has(id));
      existing.add(id);
      const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y;
      const length = Math.hypot(dx, dy), c = dx / length, s = dy / length;
      const world: Affine = [c, s, -s, c, bone.start.x, bone.start.y];
      const parent = bone.parent === null ? null : imported.get(bone.parent)!;
      const restLocal = Object.freeze(parent ? multiply(inverse(parent.world), world) : world);
      bones.push(Object.freeze({ id, name: bone.name, parentId: parent?.id ?? null, length, restLocal }));
      pose[id] = restLocal;
      imported.set(bone.name, { id, world });
      if (bone.nodeId !== null) {
        bindings.set(bone.nodeId, Object.freeze({ nodeId: bone.nodeId, boneId: id,
          inverseBind: Object.freeze(inverse(world)), bindWorld: Object.freeze(artwork.world(bone.nodeId)) }));
        rigidTargets++;
      }
    }
    const rig = Object.freeze({ bones: Object.freeze(bones), pose: Object.freeze(pose) });
    evaluateRig(rig, 'setup'); evaluateRig(rig, 'pose');
    evaluateRigid(this.scene, rig, bindings, 'setup');
    const before = this.snapshot(), previousNext = this.nextBoneId;
    this.currentRig = rig;
    this.currentBindings = bindings;
    this.nextBoneId = next;
    try { this.record('Import rig guide', before); }
    catch (error) { this.nextBoneId = previousNext; throw error; }
    return Object.freeze({ bones: guide.bones.length, rigidTargets,
      skeletonOnly: guide.bones.length - rigidTargets, notes: guide.notes });
  }


  createBone(parentId: string | null, start: Point, end: Point): boolean {
    this.requireIdle();
    this.requireSetup();
    const id = `bone-${this.nextBoneId}`;
    const rig = createRigBone(this.rig, id, parentId, start, end);
    this.nextBoneId++;
    return this.replaceRig('Create bone', rig, { id, part: 'bone' });
  }

  renameBone(id: string, name: string): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Rename bone', renameRigBone(this.rig, id, name));
  }

  /** Steer a bone and its parent with a new target bone at its tip. The bone stays selected. */
  addIkTarget(id: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const rig = createRigIk(this.rig, id, `bone-${this.nextBoneId}`);
    this.nextBoneId++;
    return this.replaceRig('Add IK target', rig);
  }

  setIkTarget(id: string, targetId: string): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Change IK target', setRigIk(this.rig, id, { ...this.boneIk(id), targetId }));
  }

  /** Leaves the rest skeleton alone, so it is also available in Pose, where its effect shows. */
  setIkBend(id: string, bend: IkBend): boolean {
    this.requireIdle();
    this.requireNotAnimating();
    return this.replaceRig('Change bend direction', setRigIk(this.rig, id, { ...this.boneIk(id), bend }));
  }

  /** The limb's blend wherever no clip keys it; like the bend, it shows in Pose. */
  setIkMix(id: string, mix: number): boolean {
    this.requireIdle();
    this.requireNotAnimating();
    return this.replaceRig('Change IK blend', setRigIk(this.rig, id, { ...this.boneIk(id), mix }));
  }

  /** The target bone stays; without IK it is an ordinary bone. Blend keys go with the IK. */
  removeIk(id: string): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Remove IK', setRigIk(this.rig, id, null));
  }

  /** Put the target's rest joint back on the limb's rest tip, so an unposed limb keeps its drawn shape. */
  moveIkTargetToTip(id: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const { targetId } = this.boneIk(id), bones = evaluateRig(this.rig, 'setup');
    const { end } = bones.find(bone => bone.id === id)!, { start } = bones.find(bone => bone.id === targetId)!;
    return this.replaceRig('Move IK target to tip', editRigBone(this.rig, targetId, 'setup',
      { kind: 'delta', delta: [1, 0, 0, 1, end.x - start.x, end.y - start.y] }));
  }

  private boneIk(id: string): BoneIk {
    const ik = this.rig.bones.find(bone => bone.id === id)?.ik;
    if (!ik) throw new Error('This bone has no IK target');
    return ik;
  }

  /** Explicit bone influence (null = automatic) immediately reweights bound artwork, keeping hand corrections. */
  setBoneInfluence(id: string, influence: BoneInfluence | null): boolean {
    this.requireIdle();
    this.requireSetup();
    const rig = setRigInfluence(this.rig, id, influence);
    if (rig === this.rig) return false;
    const before = this.snapshot();
    const weighted = new Map<string, WeightedBinding>();
    for (const [nodeId, binding] of this.weightedBindings) {
      weighted.set(nodeId, automaticWeightedBinding(binding, rig, automaticWeightSettings(rig, binding.spacing,
        binding.automatic?.preset ?? 'balanced', binding, binding.automatic?.blend)));
    }
    this.currentRig = rig;
    this.currentWeightedBindings = weighted;
    this.record('Set bone influence', before);
    return true;
  }

  setBoneLength(id: string, length: number): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Change bone length', setRigLength(this.rig, id, length));
  }

  reparentBone(id: string, parentId: string | null): boolean {
    this.requireIdle();
    this.requireSetup();
    return this.replaceRig('Reparent bone', reparentRigBone(this.rig, id, parentId));
  }

  /** What deleting a bone and its descendants would affect. */
  boneUse(id: string): { readonly bones: number; readonly animated: boolean; readonly rigid: number; readonly weighted: number } {
    const tree = new Set([id, ...rigDescendants(this.rig, id)]);
    return { bones: tree.size,
      animated: this.clips.some(clip => clip.tracks.some(track => track.target === 'bone' && tree.has(track.id))),
      rigid: [...this.bindings.values()].filter(binding => tree.has(binding.boneId)).length,
      weighted: [...this.weightedBindings.values()].filter(binding => [...bonesOf(binding)].some(bone => tree.has(bone))).length };
  }

  deleteBone(id: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const rig = deleteRigBone(this.rig, id);
    const selection = this.selectedBone && rig.bones.some(bone => bone.id === this.selectedBone!.id) ? this.selectedBone : null;
    return this.replaceRig('Delete bone', rig, selection);
  }

  setBoneLocal(id: string, local: Affine): boolean {
    this.requireIdle();
    this.requireNotAnimating();
    return this.replaceRig(this.mode === 'setup' ? 'Transform bone' : 'Pose bone', setRigLocal(this.rig, id, local, this.mode));
  }

  pastePose(pose: RigState['pose']): boolean {
    this.requireIdle();
    if (this.mode !== 'pose' || this.animating) throw new Error('Switch to Pose to paste a pose.');
    return this.replaceRig('Paste pose', Object.freeze({ bones:this.rig.bones, pose }));
  }

  resetPose(): boolean {
    this.requireIdle();
    this.requireNotAnimating();
    return this.replaceRig('Reset pose', resetRigPose(this.rig));
  }

  beginBoneGesture(id: string, label: string): void {
    this.requireIdle();
    this.requireNotAnimating();
    rigLocal(this.rig, id, this.mode);
    this.gesture = { kind: 'bone', label, before: this.snapshot(), id, mode: this.mode };
  }

  previewBone(edit: BoneEdit): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'bone') throw new Error('No bone gesture is active');
    const rig = editRigBone(gesture.before.rig, gesture.id, gesture.mode, edit);
    const compensated = rebindRigidRest(gesture.before.scene, gesture.before.rig, rig, gesture.before.bindings);
    const weighted = rebindWeightedRest(gesture.before.rig, rig, gesture.before.weightedBindings);
    if (compensated.scene !== this.scene) this.install(compensated.scene);
    this.currentRig = rig;
    this.currentBindings = compensated.bindings;
    this.currentWeightedBindings = weighted;
    this.currentClips = shiftWithRest(gesture.before.clips, 'bone', boneRestChanges(gesture.before.rig, rig));
  }

  bindRigid(boneId: string): boolean {
    this.requireIdle();
    this.requireSetup();
    const bone = evaluateRig(this.rig, 'setup').find(candidate => candidate.id === boneId);
    if (!bone) throw new Error(`Unknown bone: ${boneId}`);
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    let bindings: Map<string, RigidBinding> | undefined;
    let weighted: Map<string, WeightedBinding> | undefined;
    for (const node of roots) {
      if (this.bindings.get(node.id)?.boneId === boneId) continue;
      bindings ??= new Map(this.bindings);
      bindings.set(node.id, Object.freeze({
        nodeId: node.id, boneId, inverseBind: Object.freeze(inverse(bone.world)),
        bindWorld: Object.freeze(evaluation.world(node.id)),
      }));
      if (this.weightedBindings.has(node.id)) {
        weighted ??= new Map(this.weightedBindings);
        weighted.delete(node.id);
      }
    }
    return bindings ? this.replace('Bind rigidly', new Map(), this.selected, bindings, weighted ?? this.weightedBindings) : false;
  }

  unbindRigid(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const bindings = new Map(this.bindings);
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const node of roots) {
      if (!bindings.delete(node.id)) continue;
      const transform = evaluation.local(node.id);
      replacements.set(node.id, [sameTransform(transform, node.transform) ? node : { ...node, transform }]);
    }
    if (bindings.size === this.bindings.size) return false;
    return this.replace('Detach rigid binding', replacements, this.selected, bindings);
  }

  /** Without a spacing, each path gets one that suits its thickness. Artwork inside the selection that is already
   * attached to a bone keeps its attachment, and layers that cannot bend are left out; `report` says which. */
  bindWeighted(spacing?: number, report: WeightedBindReport = { bound: 0, attached: 0, skipped: [] }): boolean {
    this.requireIdle();
    this.requireSetup();
    if (spacing !== undefined && (!Number.isFinite(spacing) || spacing < MIN_WEIGHTED_SPACING || spacing > MAX_WEIGHTED_SPACING)) {
      throw new Error(`Sample spacing must be between ${MIN_WEIGHTED_SPACING} and ${MAX_WEIGHTED_SPACING}`);
    }
    const chosen = new Set(this.selected), found = this.selectedPaths(true);
    if (!found.length) return false;
    if (!this.rig.bones.length) throw new Error('Create a bone before binding artwork');
    // Attached parts count as picked for bending only when they are selected themselves, with nothing loose beside them.
    const loose: PathNode[] = [], picked: PathNode[] = [];
    for (const node of found) {
      let id: string | null | undefined = this.weightedBindings.has(node.id) ? null : node.id;
      while (id != null && !this.bindings.has(id) && !chosen.has(id)) id = this.parentId(id);
      if (id == null || !this.bindings.has(id)) loose.push(node);
      else if (chosen.has(id)) picked.push(node);
    }
    const paths = loose.length ? loose : picked;
    report.attached = found.length - paths.length;
    if (!paths.length) throw new Error('Everything here is already attached to a bone. Select only the part that should bend.');
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const replacements = new Map<string, readonly SceneNode[]>();
    let bindings: Map<string, RigidBinding> | undefined;
    let weighted: Map<string, WeightedBinding> | undefined;
    let failure: unknown;
    for (const node of paths) {
      let binding: WeightedBinding;
      try {
        this.requireUnclipped(node);
        binding = spacing === undefined ? createFittedWeightedBinding(node, evaluation.world(node.id), this.rig, this.scene)
          : createWeightedBinding(node, evaluation.world(node.id), this.rig, spacing, this.scene);
      } catch (error) {
        failure ??= error;
        report.skipped.push(node.name);
        continue;
      }
      report.bound++;
      const previous = this.weightedBindings.get(node.id);
      if (!previous || !sameWeightedBinding(previous, binding)) {
        weighted ??= new Map(this.weightedBindings);
        weighted.set(node.id, binding);
      }
      if (this.bindings.has(node.id)) {
        bindings ??= new Map(this.bindings);
        bindings.delete(node.id);
        const transform = evaluation.local(node.id);
        if (!sameTransform(transform, node.transform)) replacements.set(node.id, [{ ...node, transform }]);
      }
    }
    if (!report.bound) throw failure;
    return this.replace('Bind with automatic weights', replacements, this.selected, bindings ?? this.bindings, weighted ?? this.weightedBindings);
  }

  /** Produce a view-only candidate; existing binding topology and manual weights remain intact. */
  automaticWeightSource(nodeId: string, spacing?: number): WeightedBinding {
    this.requireIdle();
    this.requireSetup();
    const node = this.node(nodeId);
    this.requireEditable([node], false);
    if (node.kind !== 'path') throw new Error('Automatic weighting requires a path');
    if (this.ancestorFlag(nodeId, ancestor => ancestor.clipPath !== null)) throw new Error('Cannot deform clipped artwork');
    const existing = this.weightedBindings.get(nodeId);
    if (existing) return existing;
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    return spacing === undefined ? createFittedWeightedBinding(node, evaluation.world(nodeId), this.rig, this.scene)
      : createWeightedBinding(node, evaluation.world(nodeId), this.rig, spacing, this.scene);
  }

  applyAutomaticWeights(nodeId: string, settings: AutomaticWeightSettings, spacing?: number, keepManual = true): boolean {
    const source = this.automaticWeightSource(nodeId, spacing);
    const candidate = automaticWeightedBinding(source, this.rig, settings, keepManual);
    const existing = this.weightedBindings.get(nodeId);
    if (existing && sameWeightedBinding(existing, candidate)) return false;
    const weighted = new Map(this.weightedBindings);
    weighted.set(nodeId, candidate);
    const bindings = new Map(this.bindings);
    const replacements = new Map<string, readonly SceneNode[]>();
    if (bindings.delete(nodeId)) {
      const node = this.node(nodeId);
      const transform = evaluateRigid(this.scene, this.rig, this.bindings, 'setup').local(nodeId);
      if (!sameTransform(transform, node.transform)) replacements.set(nodeId, [{ ...node, transform }]);
    }
    return this.replace('Apply automatic weights', replacements, this.selected, bindings, weighted);
  }

  /** Let a bone bend the selected weighted artwork, or stop it. Null picks each layer's own limb. */
  setWeightedBone(boneId: string | null, enabled = true): boolean {
    this.requireIdle();
    this.requireSetup();
    let weighted: Map<string, WeightedBinding> | undefined;
    for (const node of this.selectedPaths()) {
      const binding = this.weightedBindings.get(node.id);
      if (!binding) continue;
      const bones = boneId === null ? new Set(suggestedBones(binding, this.rig))
        : new Set(binding.automatic?.bones.map(bone => bone.boneId) ?? this.rig.bones.map(bone => bone.id));
      if (boneId !== null) { if (enabled) bones.add(boneId); else bones.delete(boneId); }
      if (!bones.size) throw new Error('At least one bone must bend this artwork. Use Detach weights to stop it bending.');
      const next = withWeightedBones(binding, this.rig, bones);
      if (sameWeightedBinding(binding, next)) continue;
      weighted ??= new Map(this.weightedBindings);
      weighted.set(node.id, next);
    }
    const name = this.rig.bones.find(bone => bone.id === boneId)?.name;
    return weighted ? this.replace(boneId === null ? 'Use suggested bones' : `${enabled ? 'Add' : 'Remove'} bone ${name}`, new Map(), this.selected, this.bindings, weighted) : false;
  }

  unbindWeighted(): boolean {
    this.requireIdle();
    this.requireSetup();
    const paths = this.selectedPaths();
    if (!paths.length) return false;
    let weighted: Map<string, WeightedBinding> | undefined;
    for (const node of paths) {
      if (!this.weightedBindings.has(node.id)) continue;
      weighted ??= new Map(this.weightedBindings);
      weighted.delete(node.id);
    }
    return weighted ? this.replace('Detach weighted binding', new Map(), this.selected, this.bindings, weighted) : false;
  }

  setVertexWeight(nodeId: string, boneId: string, vertices: readonly WeightVertex[], weight: number): boolean {
    this.requireIdle();
    const binding = this.weightTarget(nodeId, boneId);
    const changed = setWeightedVertexWeight(binding, this.rig, boneId, vertices, weight);
    if (changed === binding) return false;
    const before = this.snapshot();
    const weighted = new Map(this.weightedBindings);
    weighted.set(nodeId, changed);
    this.currentWeightedBindings = weighted;
    this.record('Set vertex weight', before);
    return true;
  }

  beginWeightGesture(nodeId: string, boneId: string, label: string, posed = false): void {
    this.requireIdle();
    this.weightTarget(nodeId, boneId);
    this.gesture = { kind: 'weight', label, before: this.snapshot(), nodeId, boneId,
      ...(posed ? {frame:evaluateWeighted(this.weightedBindings.get(nodeId)!,this.rig,'pose')} : {}) };
  }

  previewWeightStroke(points: readonly Point[], brush: WeightBrush): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'weight') throw new Error('No weight gesture is active');
    const binding = gesture.before.weightedBindings.get(gesture.nodeId)!;
    const changed = applyWeightStroke(binding, gesture.before.rig, gesture.boneId, points, brush, gesture.frame);
    if (changed === binding) {
      this.currentWeightedBindings = gesture.before.weightedBindings;
    } else {
      const weighted = new Map(gesture.before.weightedBindings);
      weighted.set(gesture.nodeId, changed);
      this.currentWeightedBindings = weighted;
    }
  }

  parentId(id: string): string | null | undefined { return this.parents.get(id); }

  isHidden(id: string): boolean {
    return this.ancestorFlag(id, node => !node.visible);
  }

  isLocked(id: string): boolean {
    return this.ancestorFlag(id, node => node.locked);
  }

  canEditSelection(): boolean {
    if (this.mode !== 'setup' || !this.selected.length) return false;
    try {
      this.requireEditable(this.selectedRoots(), true);
      return true;
    } catch {
      return false;
    }
  }

  /** Renaming changes no geometry, so locked descendants do not protect it (unlike transforms). */
  canRename(id: string): boolean {
    try {
      this.requireEditable([this.node(id)], false);
      return true;
    } catch {
      return false;
    }
  }

  /** Root bones whose attached artwork is entirely inside the selection: moving it moves the whole character. */
  followingSkeletons(): readonly string[] {
    if (!this.rig.bones.length || !this.selected.length) return [];
    const selected = new Set(this.selected);
    const inside = (id: string): boolean => {
      for (let node: string | null | undefined = id; node != null; node = this.parents.get(node)) if (selected.has(node)) return true;
      return false;
    };
    return withIkTargets(this.rig, this.bindings, this.weightedBindings, wholeSkeletons(this.rig, this.bindings, this.weightedBindings, inside));
  }

  /** With `moveSkeleton`, bones that drive nothing but this artwork come along; stretching leaves them. */
  beginGesture(label: string, moveSkeleton = false): void {
    this.requireIdle();
    const roots = this.selectedRoots();
    if (!roots.length) throw new Error('Select artwork to transform');
    this.requireEditable(roots, true);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const targets = roots.map(node => {
      const parent = this.parents.get(node.id);
      const parentWorld = parent == null ? IDENTITY : evaluation.world(parent);
      const parentInverse = inverse(parentWorld);
      validateTransform(node.transform);
      return { node, parentInverse, world: evaluation.world(node.id) };
    });
    const ancestors = this.ancestorsOf(roots.map(node => node.id));
    const baselineNodes = new Map<string, SceneNode>();
    for (const id of ancestors) baselineNodes.set(id, this.node(id));
    for (const node of roots) baselineNodes.set(node.id, node);
    const rootIds = new Set(roots.map(node => node.id));
    const boundWorlds = new Map<string, Affine>();
    for (const id of this.bindings.keys()) {
      let ancestor: string | null | undefined = id;
      while (ancestor != null && !rootIds.has(ancestor)) ancestor = this.parents.get(ancestor);
      if (ancestor != null) boundWorlds.set(id, evaluation.world(id));
    }
    const weightedIds: string[] = [];
    for (const id of this.weightedBindings.keys()) {
      let ancestor: string | null | undefined = id;
      while (ancestor != null && !rootIds.has(ancestor)) ancestor = this.parents.get(ancestor);
      if (ancestor != null) weightedIds.push(id);
    }
    this.gesture = { kind: 'artwork', label, before: this.snapshot(), targets, ancestors, baselineNodes, boundWorlds, weightedIds,
      skeletons: moveSkeleton ? this.followingSkeletons() : [] };
  }

  previewTransform(delta: Affine): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'artwork') throw new Error('No artwork gesture is active');
    validateTransform(delta);
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const target of gesture.targets) {
      const transform = sameTransform(delta, IDENTITY) ? target.node.transform : multiply(
        multiply(target.parentInverse, delta), target.world,
      );
      validateTransform(transform);
      const node = sameTransform(transform, target.node.transform) ? target.node : { ...target.node, transform };
      replacements.set(node.id, [node]);
    }
    const updates = new Map<string, SceneNode>();
    const moved = new Map<string, RestChange>();
    for (const { node } of gesture.targets) {
      const next = replacements.get(node.id)![0]!;
      if (next !== node) moved.set(node.id, { before: node.transform, after: next.transform });
    }
    const scale = similarityScale(delta), flipped = scale !== null && gesture.skeletons.length > 0 && delta[0] * delta[3] - delta[1] * delta[2] < 0;
    // A resized character travels proportionally and a flipped one as its mirror image, including keys on these layers.
    if (gesture.skeletons.length && scale !== null) for (const { node, parentInverse } of gesture.targets) {
      const change = moved.get(node.id), local = multiply(multiply(parentInverse, delta), inverse(parentInverse));
      if (change) moved.set(node.id, { ...change, scale, ...(flipped ? { mirror: { x: local[0] < 0 ? -1 : 1, y: local[3] < 0 ? -1 : 1 } } : {}) });
    }
    const scene = this.rewrite(gesture.before.scene, replacements, gesture.ancestors, updates);
    let bindings = gesture.before.bindings;
    if (!sameTransform(delta, IDENTITY) && gesture.boundWorlds.size) {
      const changed = new Map(bindings);
      for (const [id, world] of gesture.boundWorlds) {
        const binding = bindings.get(id)!;
        changed.set(id, Object.freeze({ ...binding, bindWorld: Object.freeze(multiply(delta, world)) }));
      }
      bindings = changed;
    }
    let weighted = gesture.before.weightedBindings;
    if (!sameTransform(delta, IDENTITY) && gesture.weightedIds.length) {
      const changed = new Map(weighted);
      for (const id of gesture.weightedIds) changed.set(id, transformWeighted(weighted.get(id)!, delta));
      weighted = changed;
    }
    let rig = gesture.before.rig, clips = shiftWithRest(gesture.before.clips, 'artwork', moved);
    if (gesture.skeletons.length && scale !== null) {
      for (const root of gesture.skeletons) rig = transformRigTree(rig, root, delta);
      // The artwork already sits at its new place; only the bind matrices follow the bones.
      bindings = rebindRigidRest(scene, gesture.before.rig, rig, bindings).bindings;
      weighted = rebindWeightedRest(gesture.before.rig, rig, weighted);
      const changes = new Map<string, RestChange>();
      if (flipped) {
        // Every bone in the skeleton turns the other way, even where its rest happens to be its own mirror image.
        for (const root of gesture.skeletons) for (const id of [root, ...rigDescendants(rig, root)]) {
          changes.set(id, { before: rigLocal(gesture.before.rig, id, 'setup'), after: rigLocal(rig, id, 'setup'), scale,
            mirror: id === root ? { x: delta[0] < 0 ? -1 : 1, y: delta[3] < 0 ? -1 : 1 } : { x: 1, y: -1 } });
        }
      } else for (const [id, change] of boneRestChanges(gesture.before.rig, rig)) changes.set(id, { ...change, scale });
      clips = shiftWithRest(clips, 'bone', changes);
    }
    evaluateRigid(scene, rig, bindings, 'setup');
    // Only affected paths are replaced; geometry, clips and untouched subtrees stay shared.
    for (const [id, node] of gesture.baselineNodes) this.nodeIndex.set(id, node);
    for (const [id, node] of updates) this.nodeIndex.set(id, node);
    this.currentScene = scene;
    this.currentRig = rig;
    this.currentBindings = bindings;
    this.currentWeightedBindings = weighted;
    this.currentClips = clips;
  }

  commitGesture(): boolean {
    const gesture = this.gesture;
    if (!gesture) throw new Error('No artwork gesture is active');
    this.gesture = null;
    if (this.scene === gesture.before.scene && this.rig === gesture.before.rig
      && this.bindings === gesture.before.bindings && this.weightedBindings === gesture.before.weightedBindings
      && this.clips === gesture.before.clips) return false;
    const creatingClip = gesture.kind === 'clip' && !gesture.before.clips.length;
    if (creatingClip) this.nextClipId++;
    try { this.record(gesture.label, gesture.before); }
    catch (error) {
      if (creatingClip) this.nextClipId--;
      throw error;
    }
    return true;
  }

  cancelGesture(): void {
    const gesture = this.gesture;
    if (!gesture) return;
    this.restore(gesture.before);
    this.gesture = null;
  }

  transform(delta: Affine, label = 'Transform artwork', moveSkeleton = false): boolean {
    this.requireIdle();
    this.requireSetup();
    if (!this.selected.length) return false;
    this.beginGesture(label, moveSkeleton);
    try {
      this.previewTransform(delta);
      return this.commitGesture();
    } catch (error) {
      this.cancelGesture();
      throw error;
    }
  }

  rename(id: string, name: string): boolean {
    this.requireIdle();
    const node = this.node(id);
    this.requireEditable([node], false);
    if (!name.trim()) throw new Error('Layer name must not be empty');
    if (node.name === name) return false;
    return this.replace('Rename layer', new Map([[id, [{ ...node, name }]]]));
  }

  /** Copy the selected layers with everything needed to paste them here again, or as plain artwork elsewhere. */
  copySelection(): ArtworkCopy | null {
    const roots = this.selectedRoots();
    if (!roots.length) return null;
    return { document: this, ids: roots.map(node => node.id), name: roots.length === 1 ? roots[0]!.name : `${roots.length} layers`,
      scene: this.scene, rig: this.rig, bindings: this.bindings, weightedBindings: this.weightedBindings, clips: this.clips };
  }

  duplicate(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    return this.insertCopy('Duplicate artwork', this.copySelection()!);
  }

  /** Paste copied layers with their attachments, weights and animation. In their own artboard they return to their
   * group and stacking position ('linked'), even after the originals were deleted; elsewhere they join the artboard
   * directly ('placed'). A skeleton only comes along whole, so parts of a character arrive 'unrigged'. */
  pasteLayers(copy: ArtworkCopy): 'linked' | 'placed' | 'unrigged' {
    this.requireIdle();
    this.requireSetup();
    if (copy.document === this) {
      if (copy.ids.includes(this.scene.root.id)) throw new Error('Select layers inside the artboard to copy them. Use Duplicate for the whole artboard.');
      if (this.insertCopy('Paste layers', copy)) return 'linked';
    }
    const carried = this.carryRig(copy);
    this.placeScene(copiedScene({ ...copy, scene: carried.scene }, this.scene.root.transform), copy.name, false, true, (nodes, gradients) => {
      const bindings = new Map(this.bindings);
      const weighted = new Map(carried.rig === this.rig ? this.weightedBindings : rebindWeightedRest(this.rig, carried.rig, this.weightedBindings));
      for (const [source, id] of nodes) {
        const binding = carried.bindings.get(source), weights = carried.weightedBindings.get(source);
        if (binding) bindings.set(id, Object.freeze({ ...binding, nodeId: id }));
        // Placement gave the gradients fresh IDs; weighted material refers to them directly.
        if (weights) weighted.set(id, Object.freeze({ ...weights, nodeId: id, parts: Object.freeze(weights.parts.map(part => {
          const gradient = part.gradient && gradients.get(part.gradient.id);
          return gradient ? Object.freeze({ ...part, fill: `url(#${gradient})`, gradient: Object.freeze({ ...part.gradient!, id: gradient }) }) : part;
        })) }));
      }
      evaluateRigid(this.scene, carried.rig, bindings, 'setup');
      this.currentRig = carried.rig;
      this.currentBindings = bindings;
      this.currentWeightedBindings = weighted;
      this.currentClips = this.carryClips(copy, nodes, carried.bones, carried.rig);
    });
    return carried.complete ? 'placed' : 'unrigged';
  }

  /** Re-express copied attachments for this document. A skeleton copied with everything attached to it gets its own
   * bones, unless it is still here and free because the original artwork was cut. Other attachments keep sharing. */
  private carryRig(copy: ArtworkCopy): CarriedRig {
    const own = copy.document === this, copied = new Set<string>();
    const collect = (node: SceneNode, inside: boolean): void => {
      inside ||= copy.ids.includes(node.id);
      if (inside) copied.add(node.id);
      if (node.kind === 'group') for (const child of node.children) collect(child, inside);
    };
    collect(copy.scene.root, false);
    const present = new Set(this.rig.bones.map(bone => bone.id));
    const roots = wholeSkeletons(copy.rig, copy.bindings, copy.weightedBindings, id => copied.has(id)).filter(root => {
      if (!own || !present.has(root)) return true;
      const use = this.boneUse(root);
      return use.rigid + use.weighted > 0;
    });
    const names = new Set(this.rig.bones.map(bone => bone.name));
    const bones = copyRigTrees(copy.rig, withIkTargets(copy.rig, copy.bindings, copy.weightedBindings, roots), () => `bone-${this.nextBoneId++}`, original => {
      const name = names.has(original) ? copyName(original, names) : original;
      names.add(name);
      return name;
    });
    const rig = addRigCopy(this.rig, bones), ids = bones.ids;
    let complete = true;
    const rigid = new Map<string, RigidBinding>(), weighted = new Map<string, WeightedBinding>();
    for (const [id, binding] of copy.bindings) {
      const bone = ids.get(binding.boneId);
      if (bone) rigid.set(id, Object.freeze({ ...binding, boneId: bone }));
      else if (own) rigid.set(id, binding);
      else if (copied.has(id)) complete = false;
    }
    for (const [id, binding] of copy.weightedBindings) {
      const whole = [...bonesOf(binding)].every(bone => ids.has(bone));
      if (!own && !whole) { if (copied.has(id)) complete = false; continue; }
      // Bones of another artboard may share IDs with bones here; only copied ones keep their automatic settings.
      weighted.set(id, !ids.size ? binding : Object.freeze({ ...binding, boneIds: Object.freeze(binding.boneIds.map(bone => ids.get(bone) ?? bone)),
        ...(binding.automatic ? { automatic: Object.freeze({ ...binding.automatic, bones: Object.freeze(binding.automatic.bones
          .filter(bone => own || ids.has(bone.boneId)).map(bone => Object.freeze({ ...bone, boneId: ids.get(bone.boneId) ?? bone.boneId }))) }) } : {}) }));
    }
    // Shared bones may have moved or gone since the copy; attachments follow the same rules as artwork that stayed.
    const rebound = own ? rebindRigidRest(copy.scene, addRigCopy(copy.rig, bones), rig, rigid) : { scene: copy.scene, bindings: rigid };
    return { ...rebound, rig, bones: ids, complete,
      weightedBindings: rebindWeightedRest(ids.size ? EMPTY_RIG : copy.rig, rig, weighted) };
  }

  /** Add the copied layers' and bones' keys to the clips they came from. Another artboard uses its clip of the same
   * name and length, or receives a new one. */
  private carryClips(copy: ArtworkCopy, nodes: ReadonlyMap<string, string>, bones: ReadonlyMap<string, string>, rig: RigState): readonly AnimationClip[] {
    const limbs = new Set(rig.bones.flatMap(bone => bone.ik ? [bone.id] : []));
    const own = copy.document === this, clips = [...this.clips];
    for (const source of copy.clips) {
      const index = clips.findIndex(clip => own ? clip.id === source.id : clip.name === source.name && clip.duration === source.duration);
      if (own && index < 0) continue;
      const duration = clips[index]?.duration ?? source.duration;
      const tracks = source.tracks.flatMap((track): Track[] => {
        const id = (track.target === 'artwork' ? nodes : bones).get(track.id);
        // A limb copied without its target has no IK left to blend.
        const keys = id && (track.property !== 'ikMix' || limbs.has(id)) ? track.keys.filter(key => key.time <= duration) : [];
        return id && keys.length ? [Object.freeze({ ...track, id, keys: keys.length === track.keys.length ? track.keys : Object.freeze(keys) }) as Track] : [];
      });
      if (!tracks.length) continue;
      if (index >= 0) clips[index] = Object.freeze({ ...clips[index]!, tracks: Object.freeze([...clips[index]!.tracks, ...tracks]) });
      else {
        const names = new Set(clips.map(clip => clip.name));
        clips.push(Object.freeze({ ...source, id: `clip-${this.nextClipId++}`,
          name: names.has(source.name) ? copyName(source.name, names) : source.name, tracks: Object.freeze(tracks) }));
      }
    }
    return Object.freeze(clips);
  }

  /** False when a deleted group faded, clipped or hid the layers: only a plain placement can keep that look. */
  private insertCopy(label: string, copy: ArtworkCopy): boolean {
    const { scene, rig, bindings: copiedBindings, weightedBindings: copiedWeights, bones } = this.carryRig(copy);
    const nodes = new Map<string, SceneNode>(), parents = new Map<string, GroupNode | null>(), order: string[] = [];
    const index = (node: SceneNode, parent: GroupNode | null): void => {
      nodes.set(node.id, node); parents.set(node.id, parent); order.push(node.id);
      if (node.kind === 'group') for (const child of node.children) index(child, node);
    };
    index(scene.root, null);
    const chosen = new Set(copy.ids), roots = order.filter(id => chosen.has(id));
    for (const id of roots) {
      const parent = parents.get(id)!;
      if (this.nodeIndex.has(parent.id)) continue;
      for (let group: GroupNode | null = parent; group; group = parents.get(group.id)!) {
        if (group.id !== scene.root.id && !this.nodeIndex.has(group.id) && changesCompositing(group)) return false;
      }
    }
    const bindings = new Map(this.bindings), weighted = new Map(rebindWeightedRest(this.rig, rig, this.weightedBindings));
    const copiedIds = new Map<string, string>();
    const clone = (node: SceneNode): SceneNode => {
      const id = this.freshId();
      copiedIds.set(node.id, id);
      const binding = copiedBindings.get(node.id);
      if (binding) bindings.set(id, Object.freeze({ ...binding, nodeId: id }));
      const weightedBinding = copiedWeights.get(node.id);
      if (weightedBinding) weighted.set(id, Object.freeze({ ...weightedBinding, nodeId: id }));
      return node.kind === 'group' ? this.linked({ ...node, id, children: node.children.map(clone) }) : { ...node, id };
    };
    const names = new Set([...this.nodes.values()].map(node => node.name));
    const groups = new Map<string, SceneNode[]>(), selection = new Map<string, string>();
    for (const id of roots) {
      const node = nodes.get(id)!, home = parents.get(id)!, restored = this.nodeIndex.has(home.id);
      const parent = restored ? this.groupNode(home.id) : this.scene.root;
      if (parent.id !== this.scene.root.id) this.requireEditable([parent], false);
      else if (this.isHidden(parent.id) || this.isLocked(parent.id)) throw new Error('The artboard is hidden or locked');
      const name = names.has(node.name) ? copyName(node.name, names) : node.name;
      names.add(name);
      let result = { ...clone(node), name };
      if (!restored) {
        const world = evaluateRigid(scene, rig, copiedBindings, 'setup').world(home.id);
        result = { ...result, transform: multiply(inverse(parent.transform), multiply(world, node.transform)) };
        validateTransform(result.transform);
      }
      let children = groups.get(parent.id);
      if (!children) groups.set(parent.id, children = [...parent.children]);
      // Land right above the original, else above the nearest layer that used to sit below it.
      let at = restored ? 0 : children.length;
      if (restored) for (let sibling = home.children.findIndex(child => child.id === id); sibling >= 0; sibling--) {
        const original = home.children[sibling]!.id, pasted = selection.get(original);
        const found = children.findLastIndex(child => child.id === pasted || child.id === original);
        if (found >= 0) { at = found + 1; break; }
      }
      children.splice(at, 0, result);
      selection.set(id, result.id);
    }
    const clips = this.carryClips(copy, copiedIds, bones, rig);
    // Undoing the placement that introduced a definition removes it; a paste brings it back.
    const used = usedDefinitions(copy.scene, roots.map(id => nodes.get(id)!));
    const clipPaths = used.clipPaths.filter(clip => !this.scene.clipPaths.some(other => other.id === clip.id));
    const gradients = used.linearGradients.filter(gradient => !this.scene.linearGradients?.some(other => other.id === gradient.id));
    const base = clipPaths.length || gradients.length ? { ...this.scene, clipPaths: [...this.scene.clipPaths, ...clipPaths],
      linearGradients: [...(this.scene.linearGradients ?? []), ...gradients] } : this.scene;
    return this.replace(label, new Map([...groups].map(([id, children]) => [id, [{ ...this.groupNode(id), children }]])),
      copy.ids.map(id => selection.get(id)!), bindings, weighted, clips, base, rig);
  }

  /** Reshape one path. Placement, attachments and keys stay; weighted artwork is sampled again from the new outline. */
  beginPathGesture(id: string, label: string): void {
    this.requireIdle();
    this.requireSetup();
    const node = this.node(id);
    if (node.kind !== 'path') throw new Error('Select a single shape to edit its points');
    this.requireEditable([node], false);
    this.gesture = { kind: 'path', label, before: this.snapshot(), node, world: evaluateRigid(this.scene, this.rig, this.bindings, 'setup').world(id) };
  }

  /** Throws without changing the current preview when the outline cannot carry the shape's weights. Shape keys left out
   * of `shapes` are deleted together with their animation keys. */
  previewPath(commands: readonly PathCommand[], shapes?: readonly ShapeKey[]): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind !== 'path') throw new Error('No path gesture is active');
    const { before, node, world } = gesture;
    if (commands === node.commands && shapes === node.shapes) { this.restore(before); return; }
    if (shapes && (shapes.length > MAX_SHAPE_KEYS || !shapesMatch(commands, shapes))) {
      throw new Error(shapes.length > MAX_SHAPE_KEYS ? `A shape can have up to ${MAX_SHAPE_KEYS} shape keys` : 'Shape keys must have the same points as their base shape');
    }
    const copy = (source: readonly PathCommand[]): readonly PathCommand[] => Object.isFrozen(source) ? source : Object.freeze(source.map(command => Object.freeze({ ...command })));
    const { shapes: _, ...rest } = node;
    // An edited rectangle or circle is just a path from here on.
    const next: PathNode = { ...rest, sourceKind: 'path', commands: copy(commands),
      ...(shapes?.length ? { shapes: Object.freeze(shapes.map(shape => Object.freeze({ ...shape, commands: copy(shape.commands) }))) } : {}) };
    const scene = this.rewrite(before.scene, new Map([[node.id, [next]]]), this.ancestorsOf([node.id]));
    const binding = before.weightedBindings.get(node.id);
    // Adding a shape key can store the same outline with other command types, which needs no new samples.
    const moved = (): boolean => pathData(pathCommands(editablePaths(node.commands))) !== pathData(pathCommands(editablePaths(next.commands)));
    const weighted = binding && moved() ? new Map(before.weightedBindings).set(node.id, resampleWeightedBinding(binding, next, world, before.rig, scene)) : before.weightedBindings;
    this.install(scene);
    this.currentWeightedBindings = weighted;
    this.currentClips = before.clips;
    this.pruneClips();
  }

  setPath(id: string, commands: readonly PathCommand[], label = 'Edit path', shapes?: readonly ShapeKey[]): boolean {
    this.beginPathGesture(id, label);
    try { this.previewPath(commands, shapes); return this.commitGesture(); }
    catch (error) { this.cancelGesture(); throw error; }
  }

  /** The Setup view while one shape key is being edited: the path shows that shape at full strength. */
  showingShape(id: string, shapeId: string): ShapeView {
    const node = this.node(id) as PathNode, shape = node.shapes!.find(candidate => candidate.id === shapeId)!, binding = this.weightedBindings.get(id);
    return { scene: this.rewrite(this.scene, new Map([[id, [{ ...node, commands: shape.commands }]]]), this.ancestorsOf([id])),
      weightedBindings: binding ? new Map(this.weightedBindings).set(id, shapeWeighted(binding, node,
        () => evaluateRigid(this.scene, this.rig, this.bindings, 'setup').world(id), node.shapes!.map(candidate => Number(candidate === shape)))) : this.weightedBindings };
  }

  /** Whether deleting the selected artwork also deletes animation keys. */
  get selectionHasKeys(): boolean {
    const ids = new Set<string>();
    const visit = (node: SceneNode): void => { ids.add(node.id); if (node.kind === 'group') node.children.forEach(visit); };
    this.selectedRoots().forEach(visit);
    return this.clips.some(clip => clip.tracks.some(track => track.target === 'artwork' && ids.has(track.id)));
  }

  remove(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const bindings = new Map(this.bindings);
    const weighted = new Map(this.weightedBindings);
    const removeBindings = (node: SceneNode): void => {
      bindings.delete(node.id);
      weighted.delete(node.id);
      if (node.kind === 'group') for (const child of node.children) removeBindings(child);
    };
    for (const node of roots) removeBindings(node);
    return this.replace('Delete artwork', new Map(roots.map(node => [node.id, []])), EMPTY_SELECTION, bindings, weighted);
  }

  group(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const parentId = this.parents.get(roots[0]!.id)!;
    if (roots.some(node => this.parents.get(node.id) !== parentId)) {
      throw new Error('Group artwork requires selected siblings with the same parent');
    }
    const parent = this.groupNode(parentId!);
    const selected = new Set(roots.map(node => node.id));
    const children = parent.children.filter(node => selected.has(node.id));
    this.requireNoOrderKeys(children, 'group');
    const group: GroupNode = {
      id: this.freshId(), sourceId: null, name: 'Group', kind: 'group',
      transform: IDENTITY, opacity: 1, visible: true, locked: false,
      paint: parent.paint, clipPath: null, children,
    };
    let inserted = false;
    const grouped: SceneNode[] = [];
    for (const child of parent.children) {
      if (!selected.has(child.id)) grouped.push(child);
      else if (!inserted) { grouped.push(group); inserted = true; }
    }
    return this.replace('Group artwork', new Map([[parent.id, [{ ...parent, children: grouped }]]]), [group.id]);
  }

  ungroup(): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const replacements = new Map<string, readonly SceneNode[]>();
    const selection: string[] = [];
    const bindings = new Map(this.bindings);
    const evaluation = evaluateRigid(this.scene, this.rig, this.bindings, 'setup');
    const animated = new Map<string, boolean>();
    for (const clip of this.clips) {
      for (const track of clip.tracks) {
        if (track.target === 'artwork') animated.set(track.id, isTransformProperty(track.property) || animated.get(track.id) === true);
      }
    }
    for (const node of roots) {
      if (node.kind !== 'group') throw new Error('Ungroup requires selected groups');
      if (node.component) throw new Error(`“${node.name}” shows another artboard. Open that artboard to edit its layers.`);
      if (animated.has(node.id)) throw new Error(`Cannot ungroup “${node.name}” without losing its animation. Remove its keys first.`);
      if (this.stateMachine?.pointers?.some(action => action.node === node.id)) throw new Error(`Cannot ungroup “${node.name}” without losing its pointer actions. Remove them in the State machine window first.`);
      if (node.opacity !== 1 || node.clipPath !== null) {
        throw new Error('Cannot ungroup artwork with group opacity or a clip without changing compositing');
      }
      this.requireNoOrderKeys(node.children, 'ungroup');
      const parent = this.parents.get(node.id);
      const parentInverse = inverse(parent == null ? IDENTITY : evaluation.world(parent));
      const groupLocal = evaluation.local(node.id);
      const binding = bindings.get(node.id);
      bindings.delete(node.id);
      const children = node.children.map(child => {
        const transform = bindings.has(child.id)
          ? multiply(parentInverse, evaluation.world(child.id))
          : multiply(groupLocal, child.transform);
        if (binding && !bindings.has(child.id) && !this.weightedBindings.has(child.id)) {
          bindings.set(child.id, Object.freeze({
            ...binding, nodeId: child.id, bindWorld: Object.freeze(multiply(binding.bindWorld, child.transform)),
          }));
        }
        validateTransform(transform);
        selection.push(child.id);
        if (sameTransform(transform, child.transform)) return child;
        // Only promoted children change local frames. Deeper descendants keep their parents.
        if (animated.get(child.id)) {
          throw new Error(`Cannot ungroup “${node.name}” without changing transform animation on “${child.name}”.`);
        }
        return { ...child, transform };
      });
      replacements.set(node.id, children);
    }
    return this.replace('Ungroup artwork', replacements, selection, bindings);
  }

  /** Draw-order keys count siblings, so they mean something else under another parent. */
  private requireNoOrderKeys(nodes: readonly SceneNode[], action: string): void {
    const keyed = nodes.find(node => this.clips.some(clip => clip.tracks.some(track => track.property === 'order' && track.id === node.id)));
    if (keyed) throw new Error(`Cannot ${action} “${keyed.name}” without changing its draw-order animation. Remove its draw-order keys first.`);
  }

  reorder(direction: Direction): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selectedRoots();
    if (!roots.length) return false;
    this.requireEditable(roots, true);
    const selected = new Set(roots.map(node => node.id));
    const parentIds = new Set(roots.map(node => this.parents.get(node.id)!));
    const replacements = new Map<string, readonly SceneNode[]>();
    for (const id of parentIds) {
      const parent = this.groupNode(id!);
      let children = [...parent.children];
      if (direction === 'front' || direction === 'back') {
        const moving = children.filter(node => selected.has(node.id));
        const staying = children.filter(node => !selected.has(node.id));
        children = direction === 'front' ? [...staying, ...moving] : [...moving, ...staying];
      } else if (direction === 'forward') {
        for (let index = children.length - 2; index >= 0; index--) {
          if (selected.has(children[index]!.id) && !selected.has(children[index + 1]!.id)) {
            [children[index], children[index + 1]] = [children[index + 1]!, children[index]!];
          }
        }
      } else if (direction === 'backward') {
        for (let index = 1; index < children.length; index++) {
          if (selected.has(children[index]!.id) && !selected.has(children[index - 1]!.id)) {
            [children[index], children[index - 1]] = [children[index - 1]!, children[index]!];
          }
        }
      } else {
        throw new Error('Unknown artwork stacking direction');
      }
      if (children.some((child, index) => child !== parent.children[index])) {
        replacements.set(id!, [{ ...parent, children }]);
      }
    }
    const labels = { forward: 'Bring forward', backward: 'Send backward', front: 'Bring to front', back: 'Send to back' };
    return this.replace(labels[direction], replacements);
  }

  /** Move a layer, or the whole selection containing it, next to a sibling in the stacking order. */
  moveBeside(id: string, targetId: string, after: boolean): boolean {
    this.requireIdle();
    this.requireSetup();
    const roots = this.selected.includes(id) ? this.selectedRoots() : [this.node(id)];
    this.requireEditable(roots, true);
    const parentId = this.parents.get(targetId);
    if (parentId == null || roots.some(node => this.parents.get(node.id) !== parentId)) {
      throw new Error('Layers can be reordered only within their own group.');
    }
    const parent = this.groupNode(parentId), moving = new Set(roots.map(node => node.id));
    if (moving.has(targetId)) return false;
    const children = parent.children.filter(node => !moving.has(node.id));
    children.splice(children.findIndex(node => node.id === targetId) + (after ? 1 : 0), 0, ...parent.children.filter(node => moving.has(node.id)));
    if (children.every((child, position) => child === parent.children[position])) return false;
    return this.replace('Reorder layers', new Map([[parentId, [{ ...parent, children }]]]), roots.map(node => node.id));
  }

  setVisible(id: string, value: boolean): boolean {
    this.requireIdle();
    const node = this.managementTarget(id);
    if (node.visible === value) return false;
    return this.replace(value ? 'Show artwork' : 'Hide artwork', new Map([[id, [{ ...node, visible: value }]]]));
  }

  setLocked(id: string, value: boolean): boolean {
    this.requireIdle();
    const node = this.managementTarget(id);
    if (node.locked === value) return false;
    return this.replace(value ? 'Lock artwork' : 'Unlock artwork', new Map([[id, [{ ...node, locked: value }]]]));
  }

  undo(): boolean {
    this.requireIdle();
    const entry = this.past.at(-1);
    if (!entry) return false;
    this.restore(entry.before);
    this.past.pop();
    this.future.push(entry);
    return true;
  }

  redo(): boolean {
    this.requireIdle();
    const entry = this.future.at(-1);
    if (!entry) return false;
    this.restore(entry.after);
    this.future.pop();
    this.past.push(entry);
    return true;
  }

  private requireIdle(): void {
    if (this.gesture) throw new Error(`Finish or cancel the active ${this.gesture.kind} gesture first`);
  }

  private requireSetup(): void {
    if (this.mode !== 'setup') throw new Error('Artwork and bone structure editing requires Setup mode');
  }

  private requireAnimating(): void {
    if (!this.animating) throw new Error('Clip editing requires Animate mode');
  }

  private requireNotAnimating(): void {
    if (this.animating) throw new Error('Use timeline keys to edit animation, not the transient Pose');
  }

  private clip(id: string): AnimationClip {
    const clip = this.clips.find(candidate => candidate.id === id);
    if (!clip) throw new Error(`Unknown animation clip: ${id}`);
    return clip;
  }

  requireKeyTarget(target: 'bone' | 'artwork', id: string, property: ChannelProperty): void {
    if (target === 'bone') {
      rigLocal(this.rig, id, 'setup');
      if (property === 'opacity') throw new Error('Bones do not have animation opacity');
      if (isColorProperty(property) || isShapeProperty(property) || property === 'order') throw new Error('Only artwork has colors, shape keys and draw order');
      if (property === 'ikMix') this.boneIk(id);
      return;
    }
    if (target !== 'artwork') throw new Error('Unknown animation target type');
    const node = this.node(id);
    if (id === this.scene.root.id) throw new Error('The artwork root is context, not editable');
    if (this.isHidden(id)) throw new Error(`Artwork layer is hidden: ${node.name}`);
    if (this.isLocked(id)) throw new Error(`Artwork layer is locked: ${node.name}`);
    const checkDescendants = (candidate: SceneNode): void => {
      if (candidate.locked) throw new Error(`Artwork layer is locked: ${candidate.name}`);
      if (candidate.kind === 'group') for (const child of candidate.children) checkDescendants(child);
    };
    if (isColorProperty(property) && (node.kind !== 'path' || !solidColor(node.paint[property]))) {
      throw new Error(node.kind === 'group' ? `“${node.name}” is a group. Select the shapes inside it to animate color.`
        : `“${node.name}” has no solid ${property} color to animate.`);
    }
    if (isShapeProperty(property) && !(node.kind === 'path' && node.shapes?.some(shape => property === `shape:${shape.id}`))) {
      throw new Error(`“${node.name}” does not have this shape key.`);
    }
    if (isTransformProperty(property) && node.kind === 'group') checkDescendants(node);
  }

  private replaceClip(label: string, clip: AnimationClip): boolean {
    return this.replaceClips(label, this.clips.map(candidate => candidate.id === clip.id ? clip : candidate));
  }

  /** Evaluate clips, naming the layer or bone in evaluator errors instead of its internal ID. */
  validateClips(clips: readonly AnimationClip[]): void {
    try { compileAnimation({ artboardId: this.scene.root.id, defaults: animationDefaults(this.scene, this.rig), clips }); }
    catch (error) {
      const match = error instanceof Error ? /^(artwork|bone) (.+) scale([XY]) (at .+|crosses .+)$/s.exec(error.message) : null;
      if (!match) throw error;
      const [, target, id, axis, reason] = match;
      const name = target === 'bone' ? this.rig.bones.find(bone => bone.id === id)?.name : this.nodes.get(id!)?.name;
      throw new Error(`“${name ?? id}” Scale ${axis} ${reason}`, { cause: error });
    }
  }

  private replaceClips(label: string, clips: readonly AnimationClip[], machine = this.stateMachine): boolean {
    this.validateClips(clips);
    if (clips.length === this.clips.length && clips.every((clip, index) => sameClip(clip, this.clips[index]!))) return false;
    const before = this.snapshot();
    this.currentClips = Object.freeze(clips.map(clip => freezeClip(clip)));
    this.currentMachine = machine;
    this.record(label, before);
    return true;
  }

  private hasChannel(id: string, property: ChannelProperty): boolean {
    const node = this.nodeIndex.get(id);
    return !!node && (!isShapeProperty(property) || (node.kind === 'path' && !!node.shapes?.some(shape => property === `shape:${shape.id}`)));
  }

  private pruneClips(): void {
    if (!this.clips.length) return;
    const bones = new Set(this.rig.bones.map(bone => bone.id)), limbs = new Set(this.rig.bones.flatMap(bone => bone.ik ? [bone.id] : []));
    let changed = false;
    const clips = this.clips.map(clip => {
      const tracks = clip.tracks.filter(track => track.target === 'bone' ? (track.property === 'ikMix' ? limbs : bones).has(track.id) : this.hasChannel(track.id, track.property));
      if (tracks.length === clip.tracks.length) return clip;
      changed = true;
      return Object.freeze({ ...clip, tracks: Object.freeze(tracks) });
    });
    if (changed) this.currentClips = Object.freeze(clips);
  }

  /** Pointer actions go with their layer. */
  private prunePointers(): void {
    const machine = this.stateMachine;
    if (machine?.pointers?.some(({ node }) => node !== null && !this.nodeIndex.has(node))) {
      this.currentMachine = { ...machine, pointers: machine.pointers.filter(({ node }) => node === null || this.nodeIndex.has(node)) };
    }
  }

  private weightTarget(nodeId: string, boneId: string): WeightedBinding {
    this.requireSetup();
    rigLocal(this.rig, boneId, 'setup');
    const node = this.node(nodeId);
    this.requireEditable([node], false);
    if (node.kind !== 'path') throw new Error('Weight editing requires a path');
    if (this.ancestorFlag(nodeId, ancestor => ancestor.clipPath !== null)) {
      throw new Error(`Cannot deform clipped artwork: ${node.name}`);
    }
    const binding = this.weightedBindings.get(nodeId);
    if (!binding) throw new Error(`Artwork has no weighted binding: ${node.name}`);
    return binding;
  }

  private node(id: string): SceneNode {
    const node = this.nodeIndex.get(id);
    if (!node) throw new Error(`Unknown artwork layer: ${id}`);
    return node;
  }

  private groupNode(id: string): GroupNode {
    const node = this.node(id);
    if (node.kind !== 'group') throw new Error('Artwork parent must be a group');
    return node;
  }

  private managementTarget(id: string): SceneNode {
    this.requireSetup();
    const node = this.node(id);
    if (id === this.scene.root.id) throw new Error('The artwork root is context, not editable');
    return node;
  }

  private ancestorFlag(id: string, flag: (node: SceneNode) => boolean): boolean {
    let node = this.node(id);
    while (true) {
      if (flag(node)) return true;
      const parent = this.parents.get(node.id);
      if (parent == null) return false;
      node = this.node(parent);
    }
  }

  private selectedRoots(): SceneNode[] {
    const selected = new Set(this.selected);
    return this.selected.filter(id => {
      let parent = this.parents.get(id);
      while (parent != null) {
        if (selected.has(parent)) return false;
        parent = this.parents.get(parent);
      }
      return true;
    }).map(id => this.node(id));
  }

  private requireUnclipped(node: SceneNode): void {
    if (this.ancestorFlag(node.id, ancestor => ancestor.clipPath !== null)) throw new Error(`Cannot deform clipped artwork: ${node.name}`);
  }

  private selectedPaths(allowClipped = false): PathNode[] {
    const roots = this.selectedRoots();
    this.requireEditable(roots, true);
    const paths: PathNode[] = [];
    const visit = (node: SceneNode): void => {
      if (node.kind === 'group') for (const child of node.children) visit(child);
      else paths.push(node);
    };
    for (const node of roots) visit(node);
    this.requireEditable(paths, false);
    if (!allowClipped) for (const node of paths) this.requireUnclipped(node);
    return paths;
  }

  private requireEditable(nodes: readonly SceneNode[], protectDescendants: boolean): void {
    this.requireSetup();
    const checkDescendants = (node: SceneNode): void => {
      if (node.locked) throw new Error(`Artwork layer is locked: ${node.name}`);
      if (node.kind === 'group') for (const child of node.children) checkDescendants(child);
    };
    for (const node of nodes) {
      this.managementTarget(node.id);
      if (this.isHidden(node.id)) throw new Error(`Artwork layer is hidden: ${node.name}`);
      if (this.isLocked(node.id)) throw new Error(`Artwork layer is locked: ${node.name}`);
      if (protectDescendants && node.kind === 'group') checkDescendants(node);
    }
  }

  private ancestorsOf(ids: readonly string[]): Set<string> {
    const ancestors = new Set<string>();
    for (const id of ids) {
      let parent = this.parents.get(id);
      while (parent != null && !ancestors.has(parent)) {
        ancestors.add(parent);
        parent = this.parents.get(parent);
      }
    }
    return ancestors;
  }

  private freshId(): string {
    let id: string;
    do { id = `edit-${this.nextId++}`; } while (this.usedIds.has(id));
    this.usedIds.add(id);
    return id;
  }

  private snapshot(): Snapshot {
    return { scene: this.scene, selection: this.selected, rig: this.rig, bindings: this.bindings,
      weightedBindings: this.weightedBindings, rigSelection: this.selectedBone, clips: this.clips, stateMachine: this.stateMachine };
  }

  private restore(snapshot: Snapshot): void {
    if (snapshot.scene !== this.scene) this.install(snapshot.scene);
    this.selected = snapshot.selection;
    this.currentRig = snapshot.rig;
    this.currentBindings = snapshot.bindings;
    this.currentWeightedBindings = snapshot.weightedBindings;
    this.selectedBone = snapshot.rigSelection;
    this.currentClips = snapshot.clips;
    this.currentMachine = snapshot.stateMachine;
  }

  private replaceRig(label: string, rig: RigState, selection = this.selectedBone): boolean {
    if (rig === this.rig) return false;
    const before = this.snapshot();
    const compensated = rebindRigidRest(this.scene, this.rig, rig, this.bindings);
    const weighted = rebindWeightedRest(this.rig, rig, this.weightedBindings);
    if (compensated.scene !== this.scene) this.install(compensated.scene);
    this.currentBindings = compensated.bindings;
    this.currentWeightedBindings = weighted;
    this.currentRig = rig;
    this.pruneClips();
    this.currentClips = shiftWithRest(this.clips, 'bone', boneRestChanges(before.rig, rig));
    this.selectedBone = selection ? Object.freeze({ ...selection }) : null;
    if (selection) this.selected = EMPTY_SELECTION;
    this.record(label, before);
    return true;
  }

  private record(label: string, before: Snapshot): void {
    if (this.commitValidator) {
      try { this.commitValidator(this.captureState()); }
      catch (error) {
        this.restore(before);
        throw error;
      }
    }
    this.past.push({ label, before, after: this.snapshot() });
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future.length = 0;
  }

  private replace(
    label: string, replacements: ReadonlyMap<string, readonly SceneNode[]>,
    selection = this.selected, bindings = this.bindings, weighted = this.weightedBindings,
    clips?: readonly AnimationClip[], base = this.scene, rig = this.rig,
  ): boolean {
    if (!replacements.size && bindings === this.bindings && weighted === this.weightedBindings) return false;
    const before = this.snapshot();
    const ancestors = this.ancestorsOf([...replacements.keys()]);
    const scene = this.rewrite(base, replacements, ancestors);
    if (scene === this.scene && bindings === this.bindings && weighted === this.weightedBindings) return false;
    evaluateRigid(scene, rig, bindings, 'setup');
    this.install(scene);
    this.currentRig = rig;
    this.currentBindings = bindings;
    this.currentWeightedBindings = weighted;
    this.selected = Object.freeze([...selection]);
    if (clips) this.currentClips = clips;
    else this.pruneClips();
    this.prunePointers();
    this.record(label, before);
    return true;
  }

  private rewrite(
    scene: SvgScene,
    replacements: ReadonlyMap<string, readonly SceneNode[]>,
    ancestors: ReadonlySet<string>,
    updates?: Map<string, SceneNode>,
  ): SvgScene {
    const visit = (group: GroupNode): GroupNode => {
      let children: SceneNode[] | undefined;
      for (let index = 0; index < group.children.length; index++) {
        const child = group.children[index]!;
        let next = replacements.get(child.id);
        const candidate = next?.length === 1 ? next[0]! : child;
        if (candidate.kind === 'group' && ancestors.has(candidate.id)) next = [visit(candidate)];
        if (next && (next.length !== 1 || next[0] !== child)) {
          children ??= group.children.slice(0, index);
          children.push(...next);
          if (updates) for (const node of next) updates.set(node.id, node);
        } else if (children) children.push(child);
      }
      if (!children) return group;
      const result = { ...group, children };
      updates?.set(result.id, result);
      return result;
    };
    // Root replacement is only an internal structural operation on its children.
    const rootReplacement = replacements.get(scene.root.id);
    const root = visit(rootReplacement ? rootReplacement[0] as GroupNode : scene.root);
    return root === scene.root ? scene : { ...scene, root };
  }

  private install(scene: SvgScene): void {
    const nodes = new Map<string, SceneNode>();
    const parents = new Map<string, string | null>();
    const visit = (node: SceneNode, parent: string | null): void => {
      if (nodes.has(node.id)) throw new Error(`Artwork layer IDs must be unique: ${node.id}`);
      nodes.set(node.id, node);
      parents.set(node.id, parent);
      if (node.kind === 'group') for (const child of node.children) visit(child, node.id);
    };
    visit(scene.root, null);
    this.currentScene = scene;
    this.nodeIndex = nodes;
    this.parents = parents;
  }
}
