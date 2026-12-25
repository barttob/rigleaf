import { drawOrder, type AnimationPreview, type PreviewArtwork } from '../animation/preview.ts';
import { parsePath, pathData, type PathCommand } from '../import/path.ts';
import { isSmooth, nearestOnPaths, pathCommands, type EditablePath, type PathPosition, type PointRef } from '../geometry/path-edit.ts';
import { smoothPath } from '../geometry/svg.ts';
import { gradientTrianglePaths, pathGeometryBounds } from '../geometry/material-gradient.ts';
import { IDENTITY, inverse, transformPoint, type Affine, type Point } from '../math/affine.ts';
import { EMPTY_RIG, evaluateRig, ikLimbOf, ikMixOf, rigDescendants, type BoneEdit, type BoneInfluence, type EvaluatedRigBone, type RigMode, type RigSelection, type RigState } from '../rig/authoring.ts';
import { EMPTY_BINDINGS, evaluateRigid, type RigidBindings } from '../rig/binding.ts';
import { EMPTY_WEIGHTED_BINDINGS, evaluateWeighted, transformWeightedEvaluation, type WeightedBinding, type WeightedBindings, type WeightedEvaluation, type WeightedPart, isPoseWarning } from '../rig/weighted.ts';
import { MAX_WEIGHT_STROKE_POINTS, type WeightBrush, type WeightVertex } from '../rig/weight-edit.ts';
import { MAX_CAMERA_ZOOM, MIN_CAMERA_ZOOM } from '../project/types.ts';
import { componentSvg } from '../export/bake.ts';
import type { ComponentFrame } from '../runtime/components.ts';
import type { PaintStyle, SceneLinearGradient, SceneNode, SvgScene } from '../scene/types.ts';

export type EditorTool = 'select' | 'pan' | 'rotate' | 'scale' | 'points' | 'bone' | 'weights';
export interface BoardPreview {
  readonly id: string;
  readonly name: string;
  readonly scene: SvgScene;
  /** Its SVG when other artboards are placed in it; the scene alone does not show those. */
  readonly picture: string | null;
}
export interface PathEditing {
  /** The edited shape's outline in artboard coordinates. */
  readonly paths: readonly EditablePath[];
  readonly selected: readonly PointRef[];
}
/** Pointer edits with the Points tool; distances are in artboard units. */
export interface PointHandlers {
  select(ref: PointRef | null, additive: boolean): void;
  /** False when there is nothing to move; the press then only selects. */
  begin(ref: PointRef): boolean;
  move(dx: number, dy: number, independent: boolean): void;
  end(cancel: boolean): void;
  insert(position: PathPosition): void;
  toggle(ref: PointRef): void;
}
export interface WeightEditing {
  readonly nodeId: string;
  readonly boneId: string;
  readonly vertices: readonly WeightVertex[];
  /** Null selects vertices instead of painting. */
  readonly brush: WeightBrush | null;
}
export interface Camera { readonly x: number; readonly y: number; readonly zoom: number; readonly fitted?: boolean }
export interface SelectionBounds { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface StageOptions {
  readonly onSelect: (id: string | null, additive: boolean) => void;
  readonly onCameraChange: (camera: Camera) => void;
  /** `turn` is the unwrapped rotation of the whole drag in radians (0 for moves and scales). */
  readonly onTransform: (phase: 'start' | 'preview' | 'commit' | 'cancel', delta: Affine, turn: number) => boolean;
  readonly onSelectBone: (selection: RigSelection | null) => void;
  readonly onCreateBone: (parentId: string | null, start: Point, end: Point) => boolean;
  readonly onBoneTransform: (phase: 'start' | 'preview' | 'commit' | 'cancel', selection: RigSelection, edit: BoneEdit, turn: number) => boolean;
  readonly points: PointHandlers;
  readonly onSelectWeightVertex?: (vertex: WeightVertex | null, additive: boolean) => void;
  readonly onWeightTarget?: (nodeId: string) => void;
  /** Dragging the selected bone's influence capsule edge commits an explicit range on release. */
  readonly onBoneInfluence?: (boneId: string, influence: BoneInfluence) => void;
  /** Clicking another artboard's preview beside the active board. */
  readonly onSelectArtboard?: (id: string) => void;
  /** Dragging the active artboard's right/bottom/corner handle commits a new size on release. */
  readonly onResizeArtboard?: (width: number, height: number) => void;
  readonly onWeightStroke?: (phase: 'start' | 'preview' | 'commit' | 'cancel', points: readonly Point[], brush: WeightBrush) => boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const FIT_PADDING = 48;
let nextClipId = 0;

function svgElement<K extends keyof SVGElementTagNameMap>(document: Document, tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite`);
  return value;
}

function transformAttribute(components: readonly number[], label: string): string {
  if (components.length !== 6) throw new Error(`Invalid transform for ${label}`);
  for (const component of components) finite(component, `Transform for ${label}`);
  return `matrix(${components.join(' ')})`;
}

function transform(element: SVGElement, components: readonly number[], label: string): void {
  const value = transformAttribute(components, label);
  if (element.getAttribute('transform') !== value) element.setAttribute('transform', value);
}

function applyVisibility(element: SVGElement, node: SceneNode): void {
  if (node.visible) return;
  if (node.kind === 'path' && node.keepBoundsWhenHidden) element.setAttribute('visibility', 'hidden');
  else element.setAttribute('display', 'none');
}

function paint(element: SVGElement, style: PaintStyle, gradients: ReadonlyMap<string,string>): void {
  const resolve = (value: string | null): string => {
    if (value === null) return 'none';
    if (!value.startsWith('url(')) return value;
    const match = /^url\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)$/.exec(value);
    const id = match ? gradients.get(match[1]!) : undefined;
    if (!id) throw new Error('Unresolved local gradient paint: '+value);
    return `url(#${id})`;
  };
  element.setAttribute('fill', resolve(style.fill));
  element.setAttribute('stroke', resolve(style.stroke));
  element.setAttribute('fill-rule', style.fillRule);
  element.setAttribute('fill-opacity', String(style.fillOpacity));
  element.setAttribute('stroke-opacity', String(style.strokeOpacity));
  element.setAttribute('stroke-width', String(style.strokeWidth));
  element.setAttribute('stroke-linecap', style.lineCap);
  element.setAttribute('stroke-linejoin', style.lineJoin);
  element.setAttribute('stroke-miterlimit', String(style.miterLimit));
  element.setAttribute('stroke-dasharray', style.dashArray.length ? style.dashArray.join(' ') : 'none');
  element.setAttribute('stroke-dashoffset', String(style.dashOffset));
}

function gradientElement(document: Document, definition: SceneLinearGradient, id: string): SVGLinearGradientElement {
  const gradient = svgElement(document, 'linearGradient');
  gradient.id = id;
  gradient.setAttribute('gradientUnits', definition.units);
  gradient.setAttribute('gradientTransform', transformAttribute(definition.transform, definition.id));
  for (const name of ['x1','y1','x2','y2'] as const) {
    const coordinate = definition[name];
    gradient.setAttribute(name, String(finite(coordinate.value, name)) + (coordinate.unit === 'percent' ? '%' : ''));
  }
  for (const stop of definition.stops) {
    const element = svgElement(document, 'stop');
    element.setAttribute('offset', String(finite(stop.offset, 'Gradient stop offset')));
    element.setAttribute('stop-color', stop.color);
    element.setAttribute('stop-opacity', String(finite(stop.opacity, 'Gradient stop opacity')));
    gradient.append(element);
  }
  return gradient;
}

const previewImages = new WeakMap<SvgScene, Map<string, string>>();
type Tint = Pick<PreviewArtwork, 'fill' | 'stroke'>;
const drawnFrames = new WeakMap<SVGGElement, { readonly frame: WeightedEvaluation; readonly fill: string | undefined; readonly stroke: string | undefined }>();
const restPoints = new WeakMap<WeightedPart, readonly (readonly Point[])[]>();
function restRings(part: WeightedPart): readonly (readonly Point[])[] {
  let rings = restPoints.get(part);
  if (!rings) restPoints.set(part, rings = part.contours.map(ring => ring.map(sample => sample.point)));
  return rings;
}
/** Normalized scene → isolated SVG image document (own clip ID space, no scripts, no source metadata). */
function sceneImage(scene: SvgScene, background: string): string {
  let cached = previewImages.get(scene);
  const hit = cached?.get(background);
  if (hit) return hit;
  const document = globalThis.document.implementation.createDocument(SVG_NS, 'svg', null);
  const root = document.documentElement as unknown as SVGSVGElement;
  root.setAttribute('width', String(scene.width)); root.setAttribute('height', String(scene.height));
  root.setAttribute('viewBox', `0 0 ${scene.width} ${scene.height}`);
  const fill = svgElement(document, 'rect');
  fill.setAttribute('width', String(scene.width)); fill.setAttribute('height', String(scene.height)); fill.setAttribute('fill', background);
  const defs = svgElement(document, 'defs');
  for (const definition of scene.clipPaths) {
    const clip = svgElement(document, 'clipPath');
    clip.setAttribute('id', definition.id); clip.setAttribute('clipPathUnits', definition.units);
    if (!definition.display) clip.setAttribute('display', 'none');
    transform(clip, definition.transform, definition.id);
    for (const shape of definition.shapes) {
      const path = svgElement(document, 'path');
      transform(path, shape.transform, definition.id); path.setAttribute('d', pathData(shape.commands));
      path.setAttribute('clip-rule', shape.clipRule); if (!shape.visible) path.setAttribute('display', 'none');
      clip.append(path);
    }
    defs.append(clip);
  }
  const gradients = new Map<string,string>();
  for (const definition of scene.linearGradients ?? []) {
    const id = `preview-gradient-${gradients.size}`;
    gradients.set(definition.id, id);
    defs.append(gradientElement(document, definition, id));
  }
  const build = (node: SceneNode): SVGElement => {
    const element = svgElement(document, node.kind === 'group' ? 'g' : 'path');
    transform(element, node.transform, node.id);
    element.setAttribute('opacity', String(node.opacity));
    applyVisibility(element, node);
    if (node.clipPath !== null) element.setAttribute('clip-path', `url(#${node.clipPath})`);
    paint(element, node.paint, gradients);
    if (node.kind === 'group') for (const child of node.children) element.append(build(child));
    else element.setAttribute('d', pathData(node.commands));
    return element;
  };
  root.append(fill, defs, build(scene.root));
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(root));
  if (!cached) previewImages.set(scene, cached = new Map());
  cached.set(background, url);
  return url;
}

interface StageNode {
  /** Authored paint as rendered, restored when an animated color ends. */
  readonly fill: string;
  readonly stroke: string;
  /** Authored outline, and the one currently in `d` while shape keys change it. */
  readonly commands?: readonly PathCommand[];
  drawn?: readonly PathCommand[];
  element: SVGGraphicsElement;
  readonly visible: boolean;
  readonly locked: boolean;
  readonly parentId: string | null;
  readonly transform: Affine;
  readonly opacity: number;
  readonly path: boolean;
  readonly clipped: boolean;
}
type TransformMode = 'translate' | 'rotate' | 'scale';
/** Continue an unwrapped angle: pointer samples more than half a turn apart are ambiguous. */
function continueTurn(turn: number, pivot: Point, origin: Point, point: Point): number {
  const angle = Math.atan2(point.y - pivot.y, point.x - pivot.x) - Math.atan2(origin.y - pivot.y, origin.x - pivot.x);
  return angle - Math.round((angle - turn) / (2 * Math.PI)) * 2 * Math.PI;
}
interface BoneDrag {
  readonly selection: RigSelection;
  readonly start: Point;
  edit: BoneEdit;
}
interface BoneDraft {
  readonly parentId: string | null;
  readonly start: Point;
  end: Point;
  readonly enabled: boolean;
}
interface Drag {
  turn: number;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly camera: Camera;
  readonly pan: boolean;
  readonly id: string | null;
  readonly hitId: string | null;
  readonly additive: boolean;
  readonly selectionHandled: boolean;
  readonly handle: boolean;
  readonly mode: TransformMode;
  readonly origin: Point;
  readonly bone: BoneDrag | null;
  readonly draft: BoneDraft | null;
  pivot: Point | null;
  delta: Affine;
  attempted: boolean;
  gesture: boolean;
  moved: boolean;
}

interface WeightStroke {
  readonly pointerId: number;
  readonly nodeId: string;
  readonly boneId: string;
  readonly brush: WeightBrush;
  readonly points: Point[];
  /** False once the document gesture settled; a capped stroke then ignores moves until release. */
  started: boolean;
}

/** Artwork and rig overlays share a camera; document state and history remain outside the view. */
export class ArtworkStage {
  private readonly svg: SVGSVGElement;
  private readonly cameraElement: SVGGElement;
  private readonly artwork: SVGGElement;
  private locateGhost: {
    layer: SVGGElement;
    ancestors: Map<SVGGraphicsElement, SVGGElement>;
    targets: Map<StageNode, string>;
  } | null = null;
  private readonly background: SVGRectElement;
  private readonly clipRect: SVGRectElement;
  private readonly clipDefinitions: SVGDefsElement;
  private readonly clipIdPrefix: string;
  /** What fills each placed artboard, by node ID. */
  private placed: ReadonlyMap<string, { readonly shown: ComponentFrame; readonly content: SVGGElement }> = new Map();
  private placedCount = 0;
  private readonly outline: SVGRectElement;
  private readonly handles: SVGGElement;
  private readonly rotationStem: SVGLineElement;
  private readonly rotationHandle: SVGCircleElement;
  private readonly pivotMarker: SVGPathElement;
  private centeredPivot: boolean | null = null;
  private readonly scaleHandles: readonly SVGRectElement[];
  private readonly skeletonOverlay: SVGGElement;
  private readonly envelopeOverlay: SVGGElement;
  private readonly meshOverlay: SVGGElement;
  private readonly brushOverlay: SVGCircleElement;
  private readonly pointsOverlay: SVGGElement;
  private pathEditing: PathEditing | null = null;
  private pointDrag: { readonly pointerId: number; readonly ref: PointRef; readonly origin: Point; readonly x: number; readonly y: number; moved: boolean } | null = null;
  private readonly boardsLayer: SVGGElement;
  private readonly boardHandles: SVGGElement;
  private boards: readonly BoardPreview[] = [];
  private activeBoard: string | null = null;
  private boardResize: { pointerId: number; edge: 'right' | 'bottom' | 'corner'; width: number; height: number } | null = null;
  private weighted: WeightedBindings = EMPTY_WEIGHTED_BINDINGS;
  private weightEditing: WeightEditing | null = null;
  private weightStroke: WeightStroke | null = null;
  private pendingBrush: { event: PointerEvent; bone: RigSelection } | null = null;
  private influencePreview: { boneId: string; range: number; softness: number } | null = null;
  private influenceDrag: { pointerId: number; boneId: string; range: number; softness: number } | null = null;
  private pointer: { readonly x: number; readonly y: number } | null = null;
  private readonly touches = new Map<number, Point>();
  /** Selection before the first finger landed; a two-finger gesture must not change it. */
  private touchSelection: { ids: readonly string[]; bone: RigSelection | null } = { ids: [], bone: null };
  private pinch: { distance: number; x: number; y: number; camera: Camera } | null = null;
  private meshVisible = false;
  private weightedFrames = new Map<string, WeightedEvaluation>();
  private animationPreview: AnimationPreview | null = null;
  /** Layers and groups whose elements currently differ from the authored colors or order. */
  private readonly tinted = new Set<string>();
  private readonly restacked = new Set<string>();
  private readonly originalPaths = new Map<string, SVGGraphicsElement>();
  private readonly observer: ResizeObserver;
  private readonly window: Window & typeof globalThis;
  private readonly options: StageOptions;
  private nodes = new Map<string, StageNode>();
  private scene: SvgScene | null = null;
  private selectedIds: readonly string[] = [];
  private rig: RigState = EMPTY_RIG;
  private rigSelection: RigSelection | null = null;
  private rigMode: RigMode = 'setup';
  private rigVisible = true;
  private evaluatedRig: readonly EvaluatedRigBone[] = [];
  private bindings: RigidBindings = EMPTY_BINDINGS;
  private camera: Camera = { x: 0, y: 0, zoom: 1 };
  private tool: EditorTool = 'select';
  private fitted = true;
  private width = 0;
  private height = 0;
  private space = false;
  private drag: Drag | null = null;
  private pendingClick: { readonly id: string | null; readonly additive: boolean; readonly suppress: boolean } | null = null;
  private destroyed = false;

  constructor(host: HTMLElement, options: StageOptions) {
    this.options = options;
    const document = host.ownerDocument;
    const window = document.defaultView;
    if (!window) throw new Error('Artwork stage requires a browser window');
    this.window = window;
    this.svg = svgElement(document, 'svg');
    this.svg.id = 'stage';
    this.svg.setAttribute('tabindex', '0');
    this.svg.setAttribute('role', 'img');
    this.svg.setAttribute('aria-label', 'Artwork stage');
    this.svg.setAttribute('width', '100%');
    this.svg.setAttribute('height', '100%');
    this.svg.style.display = 'block';
    this.svg.style.touchAction = 'none';
    this.svg.dataset.tool = this.tool;

    const definitions = svgElement(document, 'defs');
    const clip = svgElement(document, 'clipPath');
    const stageId = ++nextClipId;
    this.clipIdPrefix = `stage-${stageId}-clip-`;
    clip.id = `stage-artboard-clip-${stageId}`;
    clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
    this.clipRect = svgElement(document, 'rect');
    clip.append(this.clipRect);
    definitions.append(clip);
    this.clipDefinitions = svgElement(document, 'defs');
    this.cameraElement = svgElement(document, 'g');
    this.cameraElement.id = 'stage-camera';
    this.background = svgElement(document, 'rect');
    this.background.setAttribute('fill', 'var(--color-artboard)');
    this.background.setAttribute('pointer-events', 'all');
    this.background.setAttribute('display', 'none');
    this.artwork = svgElement(document, 'g');
    this.artwork.setAttribute('clip-path', `url(#${clip.id})`);
    this.outline = svgElement(document, 'rect');
    this.outline.id = 'selection-outline';
    this.outline.setAttribute('fill', 'none');
    this.outline.setAttribute('stroke', 'var(--color-selection)');
    this.outline.setAttribute('stroke-width', '1.5');
    this.outline.setAttribute('vector-effect', 'non-scaling-stroke');
    this.outline.setAttribute('pointer-events', 'none');
    this.outline.setAttribute('display', 'none');
    this.handles = svgElement(document, 'g');
    this.handles.setAttribute('display', 'none');
    this.rotationStem = svgElement(document, 'line');
    this.rotationStem.setAttribute('stroke', 'var(--color-selection)');
    this.rotationStem.setAttribute('vector-effect', 'non-scaling-stroke');
    this.rotationStem.setAttribute('pointer-events', 'none');
    this.rotationHandle = svgElement(document, 'circle');
    this.rotationHandle.dataset.transformHandle = 'rotate';
    this.rotationHandle.style.cursor = 'crosshair';
    this.scaleHandles = Array.from({ length: 4 }, (_, index) => {
      const handle = svgElement(document, 'rect');
      handle.dataset.transformHandle = 'scale';
      return handle;
    });
    for (const handle of [this.rotationHandle, ...this.scaleHandles]) {
      handle.setAttribute('fill', 'var(--color-artboard)');
      handle.setAttribute('stroke', 'var(--color-selection)');
      handle.setAttribute('stroke-width', '1.5');
      handle.setAttribute('vector-effect', 'non-scaling-stroke');
      handle.setAttribute('pointer-events', 'all');
    }
    this.handles.append(this.rotationStem, this.rotationHandle, ...this.scaleHandles);
    this.skeletonOverlay = svgElement(document, 'g');
    this.meshOverlay = svgElement(document, 'g');
    this.meshOverlay.id = 'mesh-overlay';
    this.meshOverlay.setAttribute('pointer-events', 'none');
    this.meshOverlay.setAttribute('clip-path', `url(#${clip.id})`);
    this.skeletonOverlay.id = 'skeleton-overlay';
    this.envelopeOverlay = svgElement(document, 'g');
    this.envelopeOverlay.id = 'weight-envelope-overlay';
    this.envelopeOverlay.setAttribute('pointer-events', 'none');
    this.boardsLayer = svgElement(document, 'g');
    this.boardsLayer.setAttribute('class', 'artboard-previews');
    this.boardHandles = svgElement(document, 'g');
    this.boardHandles.setAttribute('class', 'artboard-handles');
    this.brushOverlay = svgElement(document, 'circle');
    this.brushOverlay.setAttribute('class', 'weight-brush');
    this.brushOverlay.setAttribute('fill', 'none');
    this.brushOverlay.setAttribute('stroke', 'var(--color-weight-selected)');
    this.brushOverlay.setAttribute('stroke-width', '1');
    this.brushOverlay.setAttribute('vector-effect', 'non-scaling-stroke');
    this.brushOverlay.setAttribute('pointer-events', 'none');
    this.brushOverlay.setAttribute('display', 'none');
    this.pointsOverlay = svgElement(document, 'g');
    this.pointsOverlay.id = 'points-overlay';
    this.pointsOverlay.setAttribute('pointer-events', 'none');
    this.pivotMarker = svgElement(document, 'path');
    this.pivotMarker.id = 'rotation-pivot';
    this.pivotMarker.setAttribute('d', 'M-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0Z M-4 0H4 M0 -4V4');
    this.pivotMarker.setAttribute('pointer-events', 'none');
    this.pivotMarker.setAttribute('display', 'none');
    this.cameraElement.append(this.boardsLayer, this.background, this.artwork, this.meshOverlay, this.envelopeOverlay, this.outline, this.handles, this.skeletonOverlay, this.pointsOverlay, this.brushOverlay, this.boardHandles, this.pivotMarker);
    this.svg.append(definitions, this.clipDefinitions, this.cameraElement);
    host.append(this.svg);

    this.svg.addEventListener('pointerdown', this.onPointerDown);
    this.svg.addEventListener('pointermove', this.onPointerMove);
    this.svg.addEventListener('pointerup', this.onPointerUp);
    this.svg.addEventListener('pointerleave', this.onPointerLeave);
    this.svg.addEventListener('pointercancel', this.onPointerCancel);
    this.svg.addEventListener('lostpointercapture', this.onLostCapture);
    this.svg.addEventListener('click', this.onClick);
    this.svg.addEventListener('dblclick', this.onDoubleClick);
    this.svg.addEventListener('auxclick', this.onAuxClick);
    this.svg.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    this.observer = new ResizeObserver(this.onResize);
    this.observer.observe(host);
    const size = this.svg.getBoundingClientRect();
    this.width = size.width;
    this.height = size.height;
    this.renderCamera();
    this.renderCursor();
  }

  setScene(scene: SvgScene): void {
    this.replaceScene(scene, true);
  }

  updateScene(scene: SvgScene): void {
    this.replaceScene(scene, false);
  }

  setRig(rig: RigState, selection: RigSelection | null, mode: RigMode, visible: boolean, bindings: RigidBindings, weighted: WeightedBindings): void {
    this.assertAlive();
    const evaluated = evaluateRig(rig, mode);
    // Validate and evaluate every new override before touching the current view.
    const overrides = new Map<string, string>();
    if (bindings.size) {
      if (!this.scene) throw new Error('Rigid bindings require an artwork scene');
      const artwork = evaluateRigid(this.scene, rig, bindings, mode);
      for (const id of bindings.keys()) {
        if (!this.nodes.has(id)) throw new Error(`Unknown scene node: ${id}`);
        overrides.set(id, transformAttribute(artwork.local(id), id));
      }
    }
    const weightedFrames = new Map<string, WeightedEvaluation>();
    const weightedElements = new Map<string, SVGGElement>();
    if (weighted.size) {
      if (!this.scene) throw new Error('Weighted bindings require an artwork scene');
      const artwork = evaluateRigid(this.scene, rig, bindings, mode);
      for (const [id, binding] of weighted) {
        const node = this.nodes.get(id);
        if (!node || bindings.has(id)) throw new Error(`Invalid weighted artwork layer: ${id}`);
        const frame = evaluateWeighted(binding, rig, mode);
        const toLocal = inverse(artwork.world(id));
        const group = svgElement(this.svg.ownerDocument, 'g');
        const source = this.originalPaths.get(id) ?? node.element;
        for (const name of ['data-node-id', 'opacity', 'display', 'visibility', 'pointer-events']) {
          const value = source.getAttribute(name);
          if (value !== null) group.setAttribute(name, value);
        }
        transform(group, artwork.local(id), id);
        group.dataset.weighted = 'true';
        // Corners come from the bound outline here too, so a shape key looks the same as when it plays.
        this.renderWeightedParts(group, transformWeightedEvaluation(frame, toLocal), binding.unshaped ?? binding);
        weightedFrames.set(id, frame);
        weightedElements.set(id, group);
      }
    }
    const drag = this.drag;
    const activeBoneId = drag?.bone?.selection.id;
    const activeParentId = drag?.draft?.parentId;
    const cancel = drag !== null && (
      ((drag.bone !== null || drag.draft !== null) &&
        (!visible || mode !== this.rigMode ||
          (activeBoneId !== undefined && !evaluated.some(bone => bone.id === activeBoneId)) ||
          (activeParentId != null && !evaluated.some(bone => bone.id === activeParentId)))) ||
      (mode === 'pose' && this.animationPreview === null && drag.gesture && drag.bone === null));
    const stroke = this.weightStroke;
    const cancelStroke = stroke !== null && (mode !== this.rigMode || this.animationPreview !== null ||
      selection?.id !== stroke.boneId || !evaluated.some(bone => bone.id === stroke.boneId) ||
      !weighted.has(stroke.nodeId) || !this.editableWeightTarget(stroke.nodeId));
    if (selection || mode !== this.rigMode) this.clearLocateGhost();
    this.rig = rig;
    this.rigSelection = selection;
    this.rigMode = mode;
    this.rigVisible = visible;
    this.evaluatedRig = evaluated;
    for (const id of this.bindings.keys()) {
      if (bindings.has(id)) continue;
      // A scene refresh may already have removed an old bound node.
      const node = this.nodes.get(id);
      if (node) transform(node.element, node.transform, id);
    }
    for (const [id, value] of overrides) {
      const element = this.nodes.get(id)!.element;
      if (element.getAttribute('transform') !== value) element.setAttribute('transform', value);
    }
    this.bindings = bindings;
    for (const [id, original] of this.originalPaths) {
      if (weighted.has(id)) continue;
      const node = this.nodes.get(id);
      if (node) {
        node.element.replaceWith(original); node.element = original;
        const override = overrides.get(id);
        if (override) original.setAttribute('transform', override);
        else transform(original, node.transform, id);
      }
      this.originalPaths.delete(id);
    }
    for (const [id, group] of weightedElements) {
      const node = this.nodes.get(id)!;
      if (!this.originalPaths.has(id)) {
        if (this.locateGhost?.targets.has(node)) node.element.removeAttribute('id');
        this.originalPaths.set(id, node.element);
      }
      node.element.replaceWith(group);
      node.element = group;
    }
    this.weightedFrames = weightedFrames;
    this.weighted = weighted;
    this.renderMesh();
    // Publish overrides before cancellation too: rollback can synchronously refresh scene and rig.
    if (cancel || cancelStroke) {
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishDrag(true);
    }
    this.renderRig();
    this.renderSelection();
  }

  /** Apply a shared read-only frame after setRig/setWeightEditing. */
  setAnimationPreview(frame: AnimationPreview | null): void {
    this.assertAlive();
    const previous = this.animationPreview;
    this.animationPreview = frame;
    if (frame === null) {
      if (previous === null) return;
      // Rebuild weighted baseline contours and binding overrides, not authored paths.
      this.setRig(this.rig, this.rigSelection, this.rigMode, this.rigVisible, this.bindings, this.weighted);
      if (this.scene) {
        const artwork = evaluateRigid(this.scene, this.rig, this.bindings, this.rigMode);
        for (const [id, node] of this.nodes) {
          transform(node.element, artwork.local(id), id);
          node.element.setAttribute('opacity', String(node.opacity));
          this.tint(id, node, {});
          this.reshape(node, node.commands);
        }
        this.restack(new Map());
      }
    } else {
      if (previous === null && (this.drag || this.weightStroke)) {
        this.pendingClick = { id: null, additive: false, suppress: true };
        this.finishDrag(true);
      }
      for (const [id, value] of frame.artwork) {
        const node = this.nodes.get(id);
        if (!node) throw new Error(`Unknown animation artwork layer: ${id}`);
        transform(node.element, value.transform, id);
        node.element.setAttribute('opacity', String(value.opacity));
        this.tint(id, node, value);
        this.reshape(node, value.commands ?? node.commands);
      }
      this.restack(frame.artwork);
      for (const [id, evaluation] of frame.weightedLocal) {
        const element = this.nodes.get(id)?.element;
        if (!element || element.dataset.weighted !== 'true' || element.children.length !== evaluation.parts.length) {
          throw new Error(`Invalid animation weighted layer: ${id}`);
        }
        this.renderWeightedParts(element as SVGGElement, evaluation, this.weighted.get(id)!, frame.artwork.get(id));
      }
      this.weightedFrames = new Map(frame.weighted);
    }
    this.renderMesh();
    this.renderSelection();
    this.renderCursor();
  }

  /** Weighted layers paint their own parts; see `renderWeightedParts`. */
  private tint(id: string, node: StageNode, look: Tint): void {
    if (!node.path || node.element.dataset.weighted === 'true' || !(look.fill || look.stroke || this.tinted.has(id))) return;
    node.element.setAttribute('fill', look.fill ?? node.fill);
    node.element.setAttribute('stroke', look.stroke ?? node.stroke);
    if (look.fill || look.stroke) this.tinted.add(id); else this.tinted.delete(id);
  }

  private reshape(node: StageNode, commands: readonly PathCommand[] | undefined): void {
    if (!commands || commands === node.drawn || node.element.dataset.weighted === 'true') return;
    node.element.setAttribute('d', pathData(commands));
    node.drawn = commands;
  }

  private restack(artwork: AnimationPreview['artwork']): void {
    const visit = (group: SceneNode): void => {
      if (group.kind !== 'group') return;
      const children = drawOrder(group.children, artwork), moved = children !== group.children;
      if (moved || this.restacked.has(group.id)) {
        const parent = this.nodes.get(group.id)!.element, elements = children.map(child => this.nodes.get(child.id)!.element);
        if (elements.some((element, index) => parent.children[index] !== element)) parent.append(...elements);
        if (moved) this.restacked.add(group.id); else this.restacked.delete(group.id);
      }
      group.children.forEach(visit);
    };
    if (this.scene) visit(this.scene.root);
  }

  /** Fill placed artboards, after updateScene. Unchanged frames keep their elements. */
  setComponents(frames: ReadonlyMap<string, ComponentFrame>): void {
    this.assertAlive();
    const placed = new Map<string, { readonly shown: ComponentFrame; readonly content: SVGGElement }>();
    let changed = false;
    for (const [id, shown] of frames) {
      const element = this.nodes.get(id)?.element, last = this.placed.get(id);
      if (!element) throw new Error(`Unknown placed artboard: ${id}`);
      const entry = last?.shown === shown ? last : { shown, content: this.placedContent(shown) };
      placed.set(id, entry);
      if (entry.content.parentNode !== element) { element.replaceChildren(entry.content); changed = true; }
    }
    this.placed = placed;
    if (changed) this.renderSelection();
  }
  private placedContent(shown: ComponentFrame): SVGGElement {
    const document = this.svg.ownerDocument, content = svgElement(document, 'g'), area = svgElement(document, 'rect'), { width, height } = shown.board.scene;
    // Empty parts of the artboard belong to the layer too: they select and drag it.
    area.setAttribute('width', String(width)); area.setAttribute('height', String(height));
    area.setAttribute('fill', 'none'); area.setAttribute('stroke', 'none'); area.setAttribute('class', 'placed-area');
    // The baker writes this markup from validated geometry and paint, never from imported source.
    const parsed = new DOMParser().parseFromString(componentSvg(shown, `${this.clipIdPrefix}placed-${this.placedCount++}`), 'image/svg+xml');
    content.append(area, document.importNode(parsed.documentElement, true));
    return content;
  }

  /** Layers whose current pose deforms badly. Bind-time notes stay beside the binding controls. */
  get deformationWarnings(): readonly { readonly nodeId: string; readonly message: string }[] {
    return [...this.weightedFrames].flatMap(([nodeId, frame]) => {
      const problems = frame.warnings.filter(isPoseWarning);
      return problems.length ? [{ nodeId, message: problems.join(' ') }] : [];
    });
  }

  get isMeshVisible(): boolean { return this.meshVisible; }

  setMeshVisible(visible: boolean): void {
    this.meshVisible = visible;
    this.renderMesh();
  }

  /** Inactive artboards render as clickable static previews in a row beside the active one. */
  setBoardPreviews(boards: readonly BoardPreview[], activeId: string | null): void {
    if (activeId !== this.activeBoard) this.clearLocateGhost();
    this.boards = boards;
    this.activeBoard = activeId;
    this.renderBoards();
  }

  private renderBoards(): void {
    const document = this.svg.ownerDocument;
    this.boardsLayer.replaceChildren();
    this.boardHandles.replaceChildren();
    const index = this.boards.findIndex(board => board.id === this.activeBoard);
    if (index < 0 || !this.scene) return;
    const gap = 80, label = 13 / this.camera.zoom;
    const background = this.window.getComputedStyle(this.svg).getPropertyValue('--color-artboard').trim() || '#ffffff';
    const title = (x: number, text: string, active: boolean): SVGTextElement => {
      const element = svgElement(document, 'text');
      element.setAttribute('x', String(x)); element.setAttribute('y', String(-label * 0.6));
      element.setAttribute('font-size', String(label));
      element.setAttribute('class', active ? 'artboard-label is-active' : 'artboard-label');
      element.textContent = text;
      return element;
    };
    // Boards keep their own coordinates; previews are only laid out around the active origin.
    let left = 0;
    for (let i = index - 1; i >= 0; i--) { left -= gap + this.boards[i]!.scene.width; this.boardsLayer.append(this.boardPreview(this.boards[i]!, left, background, title)); }
    let right = this.scene.width + gap;
    for (let i = index + 1; i < this.boards.length; i++) { this.boardsLayer.append(this.boardPreview(this.boards[i]!, right, background, title)); right += this.boards[i]!.scene.width + gap; }
    this.boardsLayer.append(title(0, this.boards[index]!.name, true));
    if (this.animationPreview !== null || !this.options.onResizeArtboard) return;
    const width = this.boardResize?.width ?? this.scene.width, height = this.boardResize?.height ?? this.scene.height, size = 8 / this.camera.zoom;
    if (this.boardResize) {
      const outline = svgElement(document, 'rect');
      outline.setAttribute('width', String(width)); outline.setAttribute('height', String(height));
      outline.setAttribute('class', 'artboard-resize-outline');
      this.boardHandles.append(outline);
    }
    for (const [edge, x, y] of [['right', width, height / 2], ['bottom', width / 2, height], ['corner', width, height]] as const) {
      const handle = svgElement(document, 'rect');
      handle.setAttribute('x', String(x - size / 2)); handle.setAttribute('y', String(y - size / 2));
      handle.setAttribute('width', String(size)); handle.setAttribute('height', String(size));
      handle.setAttribute('class', `artboard-handle is-${edge}`);
      handle.dataset.artboardHandle = edge;
      this.boardHandles.append(handle);
    }
  }

  private boardPreview(board: BoardPreview, x: number, background: string,
    title: (x: number, text: string, active: boolean) => SVGTextElement): SVGGElement {
    const document = this.svg.ownerDocument;
    const group = svgElement(document, 'g');
    group.dataset.artboardPreview = board.id;
    const image = svgElement(document, 'image');
    image.setAttribute('x', String(x)); image.setAttribute('width', String(board.scene.width)); image.setAttribute('height', String(board.scene.height));
    image.setAttribute('href', board.picture === null ? sceneImage(board.scene, background) : 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(board.picture));
    image.setAttribute('preserveAspectRatio', 'none');
    const frame = svgElement(document, 'rect');
    frame.setAttribute('x', String(x)); frame.setAttribute('width', String(board.scene.width)); frame.setAttribute('height', String(board.scene.height));
    frame.setAttribute('class', 'artboard-preview-frame');
    const name = title(x, board.name, false);
    if (board.picture !== null) {
      const paper = svgElement(document, 'rect');
      paper.setAttribute('x', String(x)); paper.setAttribute('width', String(board.scene.width)); paper.setAttribute('height', String(board.scene.height));
      paper.setAttribute('fill', background);
      group.append(paper);
    }
    group.append(image, frame, name);
    return group;
  }

  /** Inspector scrubbing previews the capsule without touching the document. */
  setInfluencePreview(preview: { boneId: string; range: number; softness: number } | null): void {
    this.influencePreview = preview;
    this.renderRig();
  }

  /** Explicit bone influence, else the widest stored automatic envelope for the bone. */
  private selectedInfluence(): { boneId: string; range: number; softness: number; automatic: boolean } | null {
    const id = this.rigSelection?.id;
    if (!id || this.rigMode !== 'setup' || this.animationPreview !== null) return null;
    const live = this.influenceDrag ?? this.influencePreview;
    if (live?.boneId === id) return { ...live, automatic: false };
    const explicit = this.rig.bones.find(bone => bone.id === id)?.influence;
    if (explicit) return { boneId: id, ...explicit, automatic: false };
    let best: { range: number; softness: number } | null = null;
    for (const binding of this.weighted.values()) for (const envelope of binding.automatic?.bones ?? []) {
      if (envelope.boneId === id && (!best || envelope.range > best.range)) best = envelope;
    }
    return best ? { boneId: id, range: best.range, softness: best.softness, automatic: true } : null;
  }

  private capsule(bone: EvaluatedRigBone, radius: number): string {
    const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y, length = Math.hypot(dx, dy);
    const ux = length ? dx / length : 1, uy = length ? dy / length : 0, nx = -uy * radius, ny = ux * radius;
    const { start: a, end: b } = bone;
    return `M${a.x + nx} ${a.y + ny}L${b.x + nx} ${b.y + ny}A${radius} ${radius} 0 0 0 ${b.x - nx} ${b.y - ny}`
      + `L${a.x - nx} ${a.y - ny}A${radius} ${radius} 0 0 0 ${a.x + nx} ${a.y + ny}Z`;
  }

  setWeightEditing(editing: WeightEditing | null): void {
    this.assertAlive();
    const stroke = this.weightStroke;
    const brush = editing?.brush;
    const cancel = stroke !== null && (editing === null || editing.nodeId !== stroke.nodeId ||
      editing.boneId !== stroke.boneId || !brush ||
      brush.operation !== stroke.brush.operation || brush.radius !== stroke.brush.radius ||
      brush.strength !== stroke.brush.strength || brush.autoSmooth !== stroke.brush.autoSmooth || !this.editableWeightTarget(stroke.nodeId));
    this.weightEditing = editing === null ? null : {
      nodeId: editing.nodeId, boneId: editing.boneId,
      vertices: [...editing.vertices], brush: editing.brush === null ? null : { ...editing.brush },
    };
    if (cancel) {
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishWeightStroke(true);
    }
    this.renderMesh();
    this.renderCursor();
  }

  /** Automatic-weight ranges are read-only, rest-space capsules, never authored geometry. */
  setWeightEnvelopes(envelopes: readonly {boneId: string; range: number; softness: number}[]): void {
    this.envelopeOverlay.replaceChildren();
    if (!this.rigVisible || !envelopes.length) return;
    const bones = new Map(evaluateRig(this.rig, 'setup').map(bone => [bone.id,bone]));
    for (const envelope of envelopes) {
      const bone = bones.get(envelope.boneId);
      if (!bone || !Number.isFinite(envelope.range) || envelope.range <= 0) continue;
      const length = Math.hypot(bone.end.x-bone.start.x,bone.end.y-bone.start.y);
      const angle = Math.atan2(bone.end.y-bone.start.y,bone.end.x-bone.start.x)*180/Math.PI;
      for (const [radius,soft] of [[envelope.range,false],[envelope.range*(1-envelope.softness),true]] as const) {
        if (radius <= 0) continue;
        const capsule = svgElement(this.svg.ownerDocument,'rect');
        capsule.dataset.envelopeBoneId = bone.id;
        capsule.setAttribute('class',soft ? 'weight-envelope weight-envelope-soft' : 'weight-envelope');
        capsule.setAttribute('x',String(-radius)); capsule.setAttribute('y',String(-radius));
        capsule.setAttribute('width',String(length+2*radius)); capsule.setAttribute('height',String(2*radius));
        capsule.setAttribute('rx',String(radius));
        capsule.setAttribute('transform',`translate(${bone.start.x} ${bone.start.y}) rotate(${angle})`);
        this.envelopeOverlay.append(capsule);
      }
    }
  }

  /** Artboard navigation cancels captured pointers before the owning document changes. */
  cancelInteractions(): void {
    this.pendingClick = {id:null,additive:false,suppress:true};
    this.finishDrag(true);
  }

  /** Definitions live inside their owning override, so unbind, replacement, scene
   * reset and disposal remove every patch/clip ID without a second resource registry. */
  private renderWeightedParts(group: SVGGElement, frame: WeightedEvaluation, binding: WeightedBinding, look: Tint = {}): void {
    // Artwork that did not move comes back as the same frame.
    const drawn = drawnFrames.get(group);
    if (drawn?.frame === frame && drawn.fill === look.fill && drawn.stroke === look.stroke) return;
    drawnFrames.delete(group);
    const document = this.svg.ownerDocument;
    const elements: SVGElement[] = [];
    let colorParser: CanvasRenderingContext2D | null = null;
    for (const [index, part] of frame.parts.entries()) {
      // Corners come from the binding's rest samples so they stay put across poses.
      const rest = restRings(binding.parts[index]!), data = smoothPath(part.contours, rest);
      if (!part.gradient) {
        const path = svgElement(document, 'path');
        path.setAttribute('d', data);
        path.setAttribute('fill', look[part.layer ?? 'fill'] ?? part.fill);
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('fill-opacity', String(part.opacity));
        path.setAttribute('stroke', 'none');
        elements.push(path);
        continue;
      }
      const layer = svgElement(document, 'g');
      layer.dataset.paintLayer = part.layer ?? 'fill';
      const defs = svgElement(document, 'defs');
      const clip = svgElement(document, 'clipPath');
      clip.id = `stage-material-clip-${++nextClipId}`;
      clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
      const outline = svgElement(document, 'path');
      outline.setAttribute('d', data);
      outline.setAttribute('clip-rule', 'evenodd');
      clip.append(outline);
      defs.append(clip);
      layer.append(defs);
      const clipped = svgElement(document, 'g');
      clipped.setAttribute('clip-path', `url(#${clip.id})`);
      const patches = svgElement(document, 'g');
      clipped.append(patches);
      const paths = gradientTrianglePaths(part.contours, rest, part.gradient.patches);
      // Crisp rasterization can cover a shared mesh junction more than once.
      // Opaque color patches are last-wins there. Alpha is painted just once:
      // a native gradient for spatially constant alpha, otherwise a last-wins
      // opaque grayscale mesh. Only the final outer clip smooths the boundary.
      // The context only parses safe CSS colors; no pixels or raster artwork are
      // produced. Strip stop-color alpha into the separately interpolated field.
      const parser = colorParser ??= document.createElement('canvas').getContext('2d')!;
      const stops = part.gradient.stops.map(stop => {
        parser.fillStyle = stop.color;
        const normalized = parser.fillStyle;
        const components = normalized.startsWith('#')
          ? [parseInt(normalized.slice(1,3),16),parseInt(normalized.slice(3,5),16),parseInt(normalized.slice(5,7),16),1]
          : normalized.match(/[\d.]+/g)!.map(Number);
        return { offset: stop.offset, red: components[0]!, green: components[1]!, blue: components[2]!,
          alpha: (components[3] ?? 1)*stop.opacity*part.opacity };
      });
      const zeroVector = part.gradient.x1 === part.gradient.x2 && part.gradient.y1 === part.gradient.y2;
      const uniformAlpha = zeroVector || stops.every(stop => Math.abs(stop.alpha-stops[0]!.alpha) <= Number.EPSILON);
      const constantAlpha = zeroVector ? stops[stops.length-1]!.alpha : stops[0]!.alpha;
      const mask = uniformAlpha && constantAlpha === 1 ? null : svgElement(document, 'mask');
      if (mask) {
        mask.id = `stage-material-alpha-${++nextClipId}`;
        mask.setAttribute('maskUnits', 'userSpaceOnUse');
        mask.setAttribute('maskContentUnits', 'userSpaceOnUse');
        mask.setAttribute('mask-type', uniformAlpha ? 'alpha' : 'luminance');
        mask.setAttribute('color-interpolation', 'sRGB');
        mask.setAttribute('color-interpolation-filters', 'sRGB');
        const bounds = pathGeometryBounds(parsePath(data));
        // Resource padding preserves outer AA without inflating painted geometry.
        mask.setAttribute('x', String(bounds.x-1));
        mask.setAttribute('y', String(bounds.y-1));
        mask.setAttribute('width', String(bounds.width+2));
        mask.setAttribute('height', String(bounds.height+2));
        defs.append(mask);
        patches.setAttribute('mask', `url(#${mask.id})`);
        if (uniformAlpha) {
          // Keep the native gradient shader's opacity precision. Encoding a
          // constant alpha as an RGB gray introduces a different byte rounding.
          const gradient = svgElement(document, 'linearGradient');
          gradient.id = `stage-material-uniform-alpha-${++nextClipId}`;
          gradient.setAttribute('gradientUnits', 'userSpaceOnUse');
          gradient.setAttribute('color-interpolation', 'sRGB');
          gradient.setAttribute('x1', '0');
          gradient.setAttribute('y1', '0');
          gradient.setAttribute('x2', zeroVector ? '0' : '1');
          gradient.setAttribute('y2', '0');
          const firstPatch = part.gradient.patches[0];
          if (firstPatch) gradient.setAttribute('gradientTransform', transformAttribute(firstPatch.transform, 'Material alpha'));
          for (const stop of part.gradient.stops) {
            const element = svgElement(document, 'stop');
            element.setAttribute('offset', String(stop.offset));
            element.setAttribute('stop-color', stop.color);
            element.setAttribute('stop-opacity', String(stop.opacity));
            gradient.append(element);
          }
          defs.append(gradient);
          const area = svgElement(document, 'rect');
          area.setAttribute('x', String(bounds.x-1));
          area.setAttribute('y', String(bounds.y-1));
          area.setAttribute('width', String(bounds.width+2));
          area.setAttribute('height', String(bounds.height+2));
          area.setAttribute('fill', `url(#${gradient.id})`);
          area.setAttribute('fill-opacity', String(part.opacity));
          mask.append(area);
        }
      }
      const colorTemplate = svgElement(document, 'linearGradient');
      colorTemplate.id = `stage-material-colors-${++nextClipId}`;
      colorTemplate.setAttribute('color-interpolation', 'sRGB');
      const alphaTemplate = mask && !uniformAlpha ? svgElement(document, 'linearGradient') : null;
      if (alphaTemplate) {
        alphaTemplate.id = `stage-material-opacity-${++nextClipId}`;
        alphaTemplate.setAttribute('color-interpolation', 'sRGB');
      }
      for (const stop of stops) {
        const color = svgElement(document, 'stop');
        color.setAttribute('offset', String(stop.offset));
        color.setAttribute('stop-color', `rgb(${stop.red},${stop.green},${stop.blue})`);
        colorTemplate.append(color);
        if (alphaTemplate) {
          const alpha = svgElement(document, 'stop'), gray = 255*stop.alpha;
          alpha.setAttribute('offset', String(stop.offset));
          alpha.setAttribute('stop-color', `rgb(${gray},${gray},${gray})`);
          alphaTemplate.append(alpha);
        }
      }
      defs.append(colorTemplate);
      if (alphaTemplate) defs.append(alphaTemplate);
      for (const [patchIndex, patch] of part.gradient.patches.entries()) {
        const gradient = svgElement(document, 'linearGradient'), alphaGradient = alphaTemplate ? svgElement(document, 'linearGradient') : null;
        gradient.id = `stage-material-gradient-${++nextClipId}`;
        if (alphaGradient) alphaGradient.id = `stage-material-gradient-${++nextClipId}`;
        for (const field of alphaGradient ? [gradient,alphaGradient] : [gradient]) {
          field.setAttribute('gradientUnits', 'userSpaceOnUse');
          field.setAttribute('gradientTransform', transformAttribute(patch.transform, 'Material gradient'));
          field.setAttribute('color-interpolation', 'sRGB');
          field.setAttribute('x1', '0');
          field.setAttribute('y1', '0');
          field.setAttribute('x2', patch.constant === undefined ? '1' : '0');
          field.setAttribute('y2', '0');
        }
        if (patch.constant === undefined) {
          gradient.setAttribute('href', `#${colorTemplate.id}`);
          if (alphaGradient && alphaTemplate) alphaGradient.setAttribute('href', `#${alphaTemplate.id}`);
        } else {
          let left = stops[0]!, right = left;
          for (const stop of stops) {
            if (stop.offset <= patch.constant) left = right = stop;
            else { right = stop; break; }
          }
          const amount = right.offset === left.offset ? 0
            : Math.max(0, Math.min(1, (patch.constant-left.offset)/(right.offset-left.offset)));
          const color = svgElement(document, 'stop');
          color.setAttribute('offset', '1');
          color.setAttribute('stop-color', `rgb(${left.red+(right.red-left.red)*amount},${left.green+(right.green-left.green)*amount},${left.blue+(right.blue-left.blue)*amount})`);
          gradient.append(color);
          if (alphaGradient) {
            const alpha = svgElement(document, 'stop'), gray = 255*(left.alpha+(right.alpha-left.alpha)*amount);
            alpha.setAttribute('offset', '1');
            alpha.setAttribute('stop-color', `rgb(${gray},${gray},${gray})`);
            alphaGradient.append(alpha);
          }
        }
        defs.append(gradient);
        if (alphaGradient) defs.append(alphaGradient);
        const path = svgElement(document, 'path'), alphaPath = alphaTemplate ? svgElement(document, 'path') : null;
        path.dataset.materialTriangle = String(patchIndex);
        for (const field of alphaPath ? [path,alphaPath] : [path]) {
          field.setAttribute('d', paths[patchIndex]!);
          field.setAttribute('stroke', 'none');
          field.setAttribute('shape-rendering', 'crispEdges');
        }
        path.setAttribute('fill', `url(#${gradient.id})`);
        patches.append(path);
        if (mask && alphaPath && alphaGradient) {
          alphaPath.setAttribute('fill', `url(#${alphaGradient.id})`);
          mask.append(alphaPath);
        }
      }
      if (!part.gradient.patches.length && !part.triangles.length) {
        // A folded mesh has no truthful material interpolation. Keep the actual
        // contour visible as a diagnostic, never invent a flat replacement paint.
        const invalid = svgElement(document, 'path');
        invalid.dataset.invalidMaterial = 'true';
        invalid.setAttribute('d', data);
        invalid.setAttribute('fill', 'none');
        invalid.setAttribute('stroke', '#e6a14a');
        invalid.setAttribute('stroke-opacity', String(part.opacity));
        invalid.setAttribute('stroke-width', '1');
        invalid.setAttribute('vector-effect', 'non-scaling-stroke');
        layer.append(invalid);
      }
      layer.append(clipped);
      elements.push(layer);
    }
    group.replaceChildren(...elements);
    drawnFrames.set(group, { frame, fill: look.fill, stroke: look.stroke });
  }


  private renderMesh(): void {
    this.meshOverlay.replaceChildren();
    const editing = this.weightEditing;
    const forceTarget = editing !== null;
    if (!this.meshVisible && !forceTarget) return;
    const boneId = editing?.boneId ?? this.rigSelection?.id;
    for (const [id, frame] of this.weightedFrames) {
      const node = this.nodes.get(id);
      const binding = this.weighted.get(id);
      if (!node?.visible || !binding) continue;
      const target = editing?.nodeId === id;
      if (!this.meshVisible && !(forceTarget && target)) continue;
      const bone = boneId === undefined ? -1 : binding.boneIds.indexOf(boneId);
      if (boneId !== undefined) {
        const influenced = bone >= 0 && binding.parts.some(part =>
          part.contours.some(ring => ring.some(sample => sample.influences.some(influence => influence.bone === bone && influence.weight > 0))));
        if (!target && !influenced) continue;
      } else {
        let ancestor: string | null = id;
        while (ancestor !== null && !this.selectedIds.includes(ancestor)) ancestor = this.nodes.get(ancestor)?.parentId ?? null;
        if (ancestor === null && !(forceTarget && target)) continue;
      }
      const manual = new Set(binding.manual ?? []);
      for (let partIndex = 0; partIndex < frame.parts.length; partIndex++) {
        const part = frame.parts[partIndex]!;
        const points = part.contours.flat();
        const edges: string[] = [];
        for (let index = 0; index < part.triangles.length; index += 3) {
          const a = points[part.triangles[index]!]!, b = points[part.triangles[index + 1]!]!, c = points[part.triangles[index + 2]!]!;
          edges.push(`M${a.x} ${a.y}L${b.x} ${b.y}L${c.x} ${c.y}Z`);
        }
        const mesh = svgElement(this.svg.ownerDocument, 'path');
        mesh.setAttribute('d', edges.join(' '));
        mesh.setAttribute('class', 'mesh-edges');
        this.meshOverlay.append(mesh);
        for (let contour = 0; contour < part.contours.length; contour++) {
          const ring = part.contours[contour]!;
          for (let index = 0; index < ring.length; index++) {
            const point = ring[index]!;
            const sample = binding.parts[partIndex]!.contours[contour]![index]!;
            const weight = bone < 0 ? 0 : sample.influences.reduce((sum, influence) =>
              sum + (influence.bone === bone ? influence.weight : 0), 0);
            const selected = target && !!editing?.vertices.some(vertex =>
              vertex.part === partIndex && vertex.contour === contour && vertex.vertex === index);
            const vertex = svgElement(this.svg.ownerDocument, 'circle');
            vertex.setAttribute('cx', String(point.x)); vertex.setAttribute('cy', String(point.y));
            vertex.setAttribute('r', String((selected ? 4 : 2.5) / this.camera.zoom));
            vertex.setAttribute('class', boneId === undefined ? 'mesh-vertex' : 'mesh-vertex weight-vertex');
            vertex.dataset.weightNode = id;
            vertex.dataset.weightPart = String(partIndex);
            vertex.dataset.weightContour = String(contour);
            vertex.dataset.weightVertex = String(index);
            vertex.dataset.weight = String(weight);
            if (selected) vertex.dataset.weightSelected = 'true';
            // Hand-corrected samples stay marked whichever bone is shown, so edits visibly persist.
            if (manual.has(`${partIndex}:${contour}:${index}`)) { vertex.dataset.weightManual = 'true'; vertex.classList.add('is-manual'); }
            if (boneId !== undefined) {
              vertex.style.fill = selected ? 'var(--color-weight-selected)'
                : `color-mix(in srgb, var(--color-weight-high) ${weight * 100}%, var(--color-weight-low))`;
            }
            this.meshOverlay.append(vertex);
          }
        }
      }
    }
  }

  private replaceScene(scene: SvgScene, reset: boolean): void {
    this.assertAlive();
    if (!(finite(scene.width, 'Artboard width') > 0) || !(finite(scene.height, 'Artboard height') > 0)) {
      throw new Error('Artboard dimensions must be positive');
    }
    const nodes = new Map<string, StageNode>();
    const definitions = this.svg.ownerDocument.createDocumentFragment();
    const clipIds = new Map<string, string>();
    for (const definition of scene.clipPaths) {
      if (!definition.id || clipIds.has(definition.id)) {
        throw new Error(`Duplicate or empty clip definition ID: ${definition.id}`);
      }
      if (definition.units !== 'userSpaceOnUse' && definition.units !== 'objectBoundingBox') {
        throw new Error(`Invalid clip units for ${definition.id}`);
      }
      const clip = svgElement(this.svg.ownerDocument, 'clipPath');
      clip.id = `${this.clipIdPrefix}${clipIds.size}`;
      clipIds.set(definition.id, clip.id);
      clip.setAttribute('clipPathUnits', definition.units);
      if (!definition.display) clip.setAttribute('display', 'none');
      transform(clip, definition.transform, definition.id);
      for (const shape of definition.shapes) {
        const path = svgElement(this.svg.ownerDocument, 'path');
        transform(path, shape.transform, definition.id);
        path.setAttribute('d', pathData(shape.commands));
        path.setAttribute('clip-rule', shape.clipRule);
        if (!shape.visible) path.setAttribute('display', 'none');
        clip.append(path);
      }
      definitions.append(clip);
    }
    const gradientIds = new Map<string,string>();
    for (const definition of scene.linearGradients ?? []) {
      if (!definition.id || gradientIds.has(definition.id)) throw new Error(`Duplicate or empty gradient definition ID: ${definition.id}`);
      const id = `${this.clipIdPrefix}gradient-${gradientIds.size}`;
      gradientIds.set(definition.id, id);
      definitions.append(gradientElement(this.svg.ownerDocument, definition, id));
    }
    const build = (node: SceneNode, parentVisible: boolean, parentLocked: boolean, parentId: string | null, parentClipped: boolean): SVGGraphicsElement => {
      if (!node.id || nodes.has(node.id)) throw new Error(`Duplicate or empty scene node ID: ${node.id}`);
      if (node.clipPath !== null && !clipIds.has(node.clipPath)) {
        throw new Error(`Unknown clip definition for ${node.id}: ${node.clipPath}`);
      }
      finite(node.opacity, `Opacity for ${node.id}`);
      const element = node.kind === 'group'
        ? svgElement(this.svg.ownerDocument, 'g')
        : svgElement(this.svg.ownerDocument, 'path');
      element.dataset.nodeId = node.id;
      transform(element, node.transform, node.id);
      if (node.clipPath !== null) element.setAttribute('clip-path', `url(#${clipIds.get(node.clipPath)!})`);
      element.setAttribute('opacity', String(node.opacity));
      applyVisibility(element, node);
      paint(element, node.paint, gradientIds);
      const visible = parentVisible && node.visible;
      const locked = parentLocked || node.locked;
      if (locked) element.setAttribute('pointer-events', 'none');
      const clipped = parentClipped || node.clipPath !== null;
      const commands = node.kind === 'path' ? node.commands : undefined;
      nodes.set(node.id, { element, visible, locked, parentId, transform: node.transform, opacity: node.opacity, path: node.kind === 'path', clipped, ...(commands ? { commands, drawn: commands } : {}),
        fill: element.getAttribute('fill')!, stroke: element.getAttribute('stroke')! });
      if (node.kind === 'group') {
        for (const child of node.children) element.append(build(child, visible, locked, node.id, clipped));
      } else {
        element.setAttribute('d', pathData(node.commands));
      }
      return element;
    };
    // Build off-DOM first: invalid data leaves the previous scene intact.
    const root = build(scene.root, true, false, null, false);
    if (reset) {
      const hadDrag = this.drag !== null || this.weightStroke !== null;
      this.finishDrag(true);
      this.pendingClick = hadDrag ? { id: null, additive: false, suppress: true } : null;
      this.rig = EMPTY_RIG;
      this.rigSelection = null;
      this.rigMode = 'setup';
      this.evaluatedRig = [];
      this.bindings = EMPTY_BINDINGS;
      this.weightedFrames.clear();
      this.weighted = EMPTY_WEIGHTED_BINDINGS;
      this.weightEditing = null;
      this.meshOverlay.replaceChildren();
      this.renderRig();
    }
    // Import and its undo/redo replace the canvas as well as the artwork. A plain
    // extent edit keeps the zoom stable so resize handles stay under the pointer.
    const replacedCanvas = this.fitted && this.scene && this.scene.root.children !== scene.root.children &&
      (this.scene.width !== scene.width || this.scene.height !== scene.height);
    this.clearLocateGhost();
    this.tinted.clear();
    this.restacked.clear();
    this.scene = scene;
    this.animationPreview = null;
    this.selectedIds = reset ? [] : this.selectedIds.filter(id => nodes.has(id));
    this.originalPaths.clear();
    this.nodes = nodes;
    this.clipDefinitions.replaceChildren(definitions);
    this.artwork.replaceChildren(root);
    if (this.weightStroke && !this.editableWeightTarget(this.weightStroke.nodeId)) {
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishWeightStroke(true);
    }
    for (const rect of [this.background, this.clipRect]) {
      rect.setAttribute('width', String(scene.width));
      rect.setAttribute('height', String(scene.height));
    }
    this.background.dataset.nodeId = scene.root.id;
    this.background.removeAttribute('display');
    this.renderSelection();
    if (reset || replacedCanvas) this.fit();
  }

  select(ids: readonly string[]): void {
    this.assertAlive();
    for (const id of ids) {
      if (!this.nodes.has(id)) throw new Error(`Unknown scene node: ${id}`);
    }
    const selected = [...new Set(ids)];
    if (this.locateGhost && (selected.length !== this.selectedIds.length || selected.some((id, i) => id !== this.selectedIds[i]))) {
      this.clearLocateGhost();
    }
    this.selectedIds = selected;
    this.renderSelection();
    this.renderMesh();
  }

  setTool(tool: EditorTool): void {
    this.assertAlive();
    if (tool !== 'select' && tool !== 'pan' && tool !== 'rotate' && tool !== 'scale' && tool !== 'points' && tool !== 'bone' && tool !== 'weights') {
      throw new Error(`Unknown editor tool: ${tool}`);
    }
    if (this.tool !== tool && (this.drag || this.weightStroke || this.pointDrag)) {
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishDrag(true);
    }
    this.tool = tool;
    this.svg.dataset.tool = tool;
    this.renderCursor();
    this.renderSelection();
    this.renderMesh();
  }

  /** Points of the edited shape, shown and picked while the Points tool is active. */
  setPathEditing(editing: PathEditing | null): void {
    this.assertAlive();
    if (editing === null && this.pathEditing === null) return;
    this.pathEditing = editing;
    this.renderPoints();
  }

  private isPointSelected(path: number, anchor: number): boolean {
    return !!this.pathEditing?.selected.some(ref => ref.path === path && ref.anchor === anchor);
  }

  private renderPoints(): void {
    this.pointsOverlay.replaceChildren();
    const editing = this.pathEditing;
    if (!editing) return;
    const document = this.svg.ownerDocument, unit = 1 / this.camera.zoom;
    const line = (className: string, data: string): SVGPathElement => {
      const element = svgElement(document, 'path');
      element.setAttribute('class', className); element.setAttribute('d', data);
      return element;
    };
    const handles = svgElement(document, 'g'), anchors = svgElement(document, 'g');
    editing.paths.forEach((path, p) => path.anchors.forEach((anchor, index) => {
      const selected = this.isPointSelected(p, index), smooth = isSmooth(anchor);
      const mark = (part: PointRef['part'], point: Point, element: SVGElement): void => {
        element.dataset.pathPoint = `${p}:${index}:${part}`;
        element.dataset.selected = String(selected && part === 'anchor');
        element.setAttribute('class', part === 'anchor' ? 'path-anchor' : 'path-handle');
        if (element.tagName === 'circle') {
          element.setAttribute('cx', String(point.x)); element.setAttribute('cy', String(point.y));
          element.setAttribute('r', String((part === 'anchor' ? 4.5 : 3.5) * unit));
        } else {
          element.setAttribute('x', String(point.x - 4 * unit)); element.setAttribute('y', String(point.y - 4 * unit));
          element.setAttribute('width', String(8 * unit)); element.setAttribute('height', String(8 * unit));
        }
      };
      if (selected) for (const part of ['in', 'out'] as const) {
        const handle = anchor[part];
        if (!handle) continue;
        handles.append(line('path-handle-line', `M ${anchor.x} ${anchor.y} L ${handle.x} ${handle.y}`));
        const dot = svgElement(document, 'circle');
        mark(part, handle, dot); handles.append(dot);
      }
      const shape = svgElement(document, smooth ? 'circle' : 'rect');
      mark('anchor', anchor, shape); anchors.append(shape);
    }));
    this.pointsOverlay.append(line('path-outline', pathData(pathCommands(editing.paths))), handles, anchors);
  }

  /** The nearest point within reach. Shown handles win ties, because they start on top of their anchor's neighborhood. */
  private pickPoint(event: MouseEvent): PointRef | null {
    const editing = this.pathEditing;
    if (!editing) return null;
    const { x, y } = this.artboardPoint(event.clientX, event.clientY);
    let nearest: PointRef | null = null, distance = 8 / this.camera.zoom;
    editing.paths.forEach((path, p) => path.anchors.forEach((anchor, index) => {
      for (const part of this.isPointSelected(p, index) ? ['in', 'out', 'anchor'] as const : ['anchor'] as const) {
        const point = part === 'anchor' ? anchor : anchor[part];
        const reach = point ? Math.hypot(point.x - x, point.y - y) : Infinity;
        if (reach < distance) { distance = reach; nearest = { path: p, anchor: index, part }; }
      }
    }));
    return nearest;
  }

  private pressPoint(event: PointerEvent): void {
    const ref = this.pickPoint(event), additive = event.shiftKey || event.ctrlKey || event.metaKey;
    if (ref) {
      this.options.points.select(ref, additive);
      this.pointDrag = { pointerId: event.pointerId, ref, origin: this.artboardPoint(event.clientX, event.clientY), x: event.clientX, y: event.clientY, moved: false };
      this.svg.setPointerCapture(event.pointerId);
      return;
    }
    // Half of the outline's reach lies outside the shape; pressing there must not pick or drop a layer.
    const outline = this.nearOutline(event) !== null, id = this.hit(event.target);
    if (!outline && id !== null && !this.selectedIds.includes(id)) this.options.onSelect(id, false);
    else if (this.pathEditing?.selected.length) this.options.points.select(null, additive);
    else if (!outline && id === null) this.options.onSelect(null, false);
  }

  private nearOutline(event: MouseEvent): PathPosition | null {
    const position = this.pathEditing && nearestOnPaths(this.pathEditing.paths, this.artboardPoint(event.clientX, event.clientY));
    return position && position.distance * this.camera.zoom <= 8 ? position : null;
  }

  private dragPoint(event: PointerEvent): void {
    const drag = this.pointDrag!;
    event.preventDefault();
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 3) return;
      if (!this.options.points.begin(drag.ref)) { this.finishPointDrag(true); return; }
      drag.moved = true;
    }
    const point = this.artboardPoint(event.clientX, event.clientY);
    this.options.points.move(point.x - drag.origin.x, point.y - drag.origin.y, event.altKey);
  }

  private finishPointDrag(cancel: boolean): void {
    const drag = this.pointDrag;
    if (!drag) return;
    this.pointDrag = null;
    if (this.svg.hasPointerCapture(drag.pointerId)) this.svg.releasePointerCapture(drag.pointerId);
    if (drag.moved) this.options.points.end(cancel);
  }

  /** Double-click a point to switch it between corner and smooth, or the outline to add a point there. */
  private readonly onDoubleClick = (event: MouseEvent): void => {
    if (this.tool !== 'points' || event.button !== 0 || this.space || !this.pathEditing || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const ref = this.pickPoint(event);
    if (ref) { if (ref.part === 'anchor') this.options.points.toggle(ref); return; }
    const position = this.nearOutline(event);
    if (position) this.options.points.insert(position);
  };

  get projectCamera(): Camera { return this.fitted ? { ...this.camera, fitted:true } : { ...this.camera }; }

  restoreCamera(camera: Camera): void {
    this.assertAlive();
    if (camera.fitted) { this.fit(); return; }
    const x = finite(camera.x, 'Camera x'), y = finite(camera.y, 'Camera y');
    if (!(finite(camera.zoom, 'Camera zoom') > 0)) throw new Error('Camera zoom must be positive');
    const size = this.svg.getBoundingClientRect();
    this.width = size.width;
    this.height = size.height;
    this.fitted = false;
    this.updateCamera(x, y, Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM, camera.zoom)));
  }

  fit(): void {
    this.assertAlive();
    this.clearLocateGhost();
    this.fitted = true;
    if (this.scene) this.fitBounds(0, 0, this.scene.width, this.scene.height);
  }

  /** Middle of the visible part of the artboard, or of the whole artboard while none of it shows. */
  get viewCenter(): Point {
    const scene = this.scene;
    if (!scene) return { x: 0, y: 0 };
    const middle = (offset: number, size: number, extent: number): number => {
      const from = Math.max(0, -offset / this.camera.zoom), to = Math.min(extent, (size - offset) / this.camera.zoom);
      return from < to ? (from + to) / 2 : extent / 2;
    };
    return { x: middle(this.camera.x, this.width, scene.width), y: middle(this.camera.y, this.height, scene.height) };
  }

  /** Frames the selection. Returns true when offboard artwork is shown as a ghost. */
  locateSelection(): boolean {
    const bounds = this.selectionBounds();
    if (!bounds || !this.scene) return false;
    this.fitted = false;
    this.fitBounds(bounds.x, bounds.y, bounds.width, bounds.height);
    if (this.locateGhost) return true;
    if (bounds.x >= 0 && bounds.y >= 0 &&
      bounds.x + bounds.width <= this.scene.width && bounds.y + bounds.height <= this.scene.height) return false;

    // Reference only normalized stage geometry. Keep the original artboard clip and
    // put the ghost behind its opaque background so on-board pixels never double up.
    const document = this.svg.ownerDocument;
    const layer = svgElement(document, 'g');
    layer.setAttribute('class', 'locate-ghost');
    layer.setAttribute('aria-hidden', 'true');
    layer.setAttribute('pointer-events', 'none');
    const targets = new Map<StageNode, string>();
    const ancestors = new Map<SVGGraphicsElement, SVGGElement>();
    const selected = new Set(this.selectedIds);
    const branches = new Set<string>();
    for (const id of selected) {
      let parent = this.nodes.get(id)!.parentId;
      while (parent !== null && !branches.has(parent)) {
        branches.add(parent);
        parent = this.nodes.get(parent)!.parentId;
      }
    }
    const append = (node: SceneNode, parent: SVGGElement): void => {
      const source = this.nodes.get(node.id)!;
      if (!source.visible) return;
      if (selected.has(node.id)) {
        const use = svgElement(document, 'use');
        const id = `${this.clipIdPrefix}locate-${targets.size}`;
        targets.set(source, id);
        use.setAttribute('href', `#${id}`);
        parent.append(use);
      } else if (node.kind === 'group' && branches.has(node.id)) {
        // Retain ancestor clips and compositing without copying unrelated geometry.
        const group = source.element.cloneNode(false) as SVGGElement;
        group.removeAttribute('data-node-id');
        ancestors.set(source.element, group);
        parent.append(group);
        for (const child of node.children) append(child, group);
      }
    };
    append(this.scene.root, layer);
    if (!targets.size) return false;
    this.locateGhost = { layer, ancestors, targets };
    this.syncLocateGhost();
    this.background.before(layer);
    return true;
  }

  private syncLocateGhost(): void {
    if (!this.locateGhost) return;
    // Weighted geometry may replace a target, and animated parents move independently.
    for (const [node, id] of this.locateGhost.targets) {
      if (node.element.id !== id) node.element.id = id;
    }
    for (const [source, group] of this.locateGhost.ancestors) {
      for (const name of ['transform', 'opacity']) {
        const value = source.getAttribute(name)!;
        if (group.getAttribute(name) !== value) group.setAttribute(name, value);
      }
    }
  }

  private clearLocateGhost(): void {
    if (!this.locateGhost) return;
    this.locateGhost.layer.remove();
    for (const node of this.locateGhost.targets.keys()) node.element.removeAttribute('id');
    this.locateGhost = null;
  }

  private fitBounds(x: number, y: number, width: number, height: number): void {
    const size = this.svg.getBoundingClientRect();
    this.width = size.width;
    this.height = size.height;
    if (!this.width || !this.height) return;
    const zoom = Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM,
      Math.max(1, this.width - 2 * FIT_PADDING) / width,
      Math.max(1, this.height - 2 * FIT_PADDING) / height));
    this.updateCamera((this.width - width * zoom) / 2 - x * zoom,
      (this.height - height * zoom) / 2 - y * zoom, zoom);
  }

  zoomBy(factor: number): void {
    this.assertAlive();
    if (!(finite(factor, 'Zoom factor') > 0)) throw new Error('Zoom factor must be positive');
    if (!this.scene) return;
    this.zoomAt(factor, this.width / 2, this.height / 2);
  }

  /** Artboard coordinates. The center covers the whole artwork selection; the origin needs a single layer. */
  rotationPivot(center: boolean): Point | null {
    this.assertAlive();
    return this.resolvePivot(center);
  }

  setRotationPivot(center: boolean | null): void {
    this.assertAlive();
    if (this.centeredPivot === center) return;
    this.centeredPivot = center;
    this.renderPivot();
  }

  private resolvePivot(center: boolean, bounds?: SelectionBounds | null): Point | null {
    if (this.rigSelection || !this.selectedIds.length || (!center && this.selectedIds.length !== 1)) return null;
    if (this.selectedIds.some(id => !this.nodes.get(id)?.visible || id === this.scene?.root.id)) return null;
    const id = this.selectedIds[0]!;
    const node = this.nodes.get(id)!;
    if (center) {
      if (bounds === undefined) bounds = this.selectionBounds();
      return bounds && { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    }
    const world = this.animationPreview?.artwork.get(id)?.world;
    if (world) return { x: world[4], y: world[5] };
    const camera = this.cameraElement.getCTM();
    const matrix = node.element.getCTM();
    if (!camera || !matrix) return null;
    const relative = camera.inverse().multiply(matrix);
    return { x: relative.e, y: relative.f };
  }

  private renderPivot(bounds?: SelectionBounds | null): void {
    const pivot = this.centeredPivot === null ? null : this.resolvePivot(this.centeredPivot, bounds);
    if (!pivot) {
      this.pivotMarker.setAttribute('display', 'none');
      return;
    }
    this.pivotMarker.setAttribute('transform', `translate(${pivot.x} ${pivot.y}) scale(${1 / this.camera.zoom})`);
    this.pivotMarker.removeAttribute('display');
  }

  selectionBounds(): SelectionBounds | null {
    this.assertAlive();
    if (!this.scene || !this.selectedIds.length) return null;
    const cameraMatrix = this.cameraElement.getCTM();
    if (!cameraMatrix) throw new Error('Cannot measure selection outside a rendered SVG viewport');
    const inverseCamera = cameraMatrix.inverse();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of this.selectedIds) {
      const node = this.nodes.get(id);
      if (!node?.visible) continue;
      if (id === this.scene.root.id) {
        minX = Math.min(minX, 0);
        minY = Math.min(minY, 0);
        maxX = Math.max(maxX, this.scene.width);
        maxY = Math.max(maxY, this.scene.height);
        continue;
      }
      const nodeMatrix = node.element.getCTM();
      if (!nodeMatrix) throw new Error('Cannot measure selection outside a rendered SVG viewport');
      const relative = inverseCamera.multiply(nodeMatrix);
      const scene = this.placed.get(id)?.shown.board.scene;
      const box = scene ? { x: 0, y: 0, width: scene.width, height: scene.height } : node.element.getBBox();
      const corners = [[box.x, box.y], [box.x + box.width, box.y],
        [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]] as const;
      for (const [x, y] of corners) {
        const px = finite(relative.a * x + relative.c * y + relative.e, 'Selection x');
        const py = finite(relative.b * x + relative.d * y + relative.f, 'Selection y');
        minX = Math.min(minX, px);
        minY = Math.min(minY, py);
        maxX = Math.max(maxX, px);
        maxY = Math.max(maxY, py);
      }
    }
    if (minX === Infinity) return null;
    return {
      x: minX, y: minY,
      width: finite(maxX - minX, 'Selection width'), height: finite(maxY - minY, 'Selection height'),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.finishDrag(true);
    this.observer.disconnect();
    this.svg.removeEventListener('pointerdown', this.onPointerDown);
    this.svg.removeEventListener('pointermove', this.onPointerMove);
    this.svg.removeEventListener('pointerup', this.onPointerUp);
    this.svg.removeEventListener('pointerleave', this.onPointerLeave);
    this.svg.removeEventListener('pointercancel', this.onPointerCancel);
    this.svg.removeEventListener('lostpointercapture', this.onLostCapture);
    this.svg.removeEventListener('click', this.onClick);
    this.svg.removeEventListener('auxclick', this.onAuxClick);
    this.svg.removeEventListener('wheel', this.onWheel);
    this.window.removeEventListener('keydown', this.onKeyDown, true);
    this.window.removeEventListener('keyup', this.onKeyUp);
    this.window.removeEventListener('blur', this.onBlur);
    this.svg.remove();
    this.nodes.clear();
    this.scene = null;
    this.destroyed = true;
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error('Artwork stage has been destroyed');
  }

  private renderCamera(): void {
    this.cameraElement.setAttribute('transform', `translate(${this.camera.x} ${this.camera.y}) scale(${this.camera.zoom})`);
  }

  private updateCamera(x: number, y: number, zoom: number): void {
    finite(x, 'Camera x');
    finite(y, 'Camera y');
    finite(zoom, 'Camera zoom');
    if (x === this.camera.x && y === this.camera.y && zoom === this.camera.zoom) return;
    this.camera = { x, y, zoom };
    this.renderCamera();
    this.renderSelection();
    this.renderRig();
    this.renderBoards();
    this.renderMesh();
    this.renderPoints();
    this.renderBrush();
    this.options.onCameraChange({ ...this.camera });
  }

  private zoomAt(factor: number, x: number, y: number): void {
    const zoom = Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM, this.camera.zoom * factor));
    const ratio = zoom / this.camera.zoom;
    this.fitted = false;
    this.updateCamera(x - (x - this.camera.x) * ratio, y - (y - this.camera.y) * ratio, zoom);
  }

  private renderSelection(): void {
    this.syncLocateGhost();
    const bounds = this.selectionBounds();
    if (this.centeredPivot !== null) this.renderPivot(bounds);
    if (!bounds) {
      this.outline.setAttribute('display', 'none');
      this.handles.setAttribute('display', 'none');
      return;
    }
    const padding = 3 / this.camera.zoom;
    const left = bounds.x - padding, top = bounds.y - padding;
    const right = bounds.x + bounds.width + padding, bottom = bounds.y + bounds.height + padding;
    this.outline.setAttribute('x', String(left));
    this.outline.setAttribute('y', String(top));
    this.outline.setAttribute('width', String(bounds.width + 2 * padding));
    this.outline.setAttribute('height', String(bounds.height + 2 * padding));
    this.outline.removeAttribute('display');
    if (!this.editableSelection() || this.tool === 'pan' || this.tool === 'bone' || this.tool === 'weights' || this.tool === 'points' || this.space) {
      if (this.tool === 'points') this.outline.setAttribute('display', 'none');
      this.handles.setAttribute('display', 'none');
      return;
    }
    const centerX = bounds.x + bounds.width / 2;
    const rotateY = top - 22 / this.camera.zoom;
    this.rotationStem.setAttribute('x1', String(centerX));
    this.rotationStem.setAttribute('y1', String(top));
    this.rotationStem.setAttribute('x2', String(centerX));
    this.rotationStem.setAttribute('y2', String(rotateY));
    this.rotationHandle.setAttribute('cx', String(centerX));
    this.rotationHandle.setAttribute('cy', String(rotateY));
    this.rotationHandle.setAttribute('r', String(5 / this.camera.zoom));
    const size = 8 / this.camera.zoom;
    const corners = [[left, top], [right, top], [left, bottom], [right, bottom]] as const;
    this.scaleHandles.forEach((handle, index) => {
      const [x, y] = corners[index]!;
      handle.style.cursor = this.tool === 'rotate' ? 'crosshair' : index === 1 || index === 2 ? 'nesw-resize' : 'nwse-resize';
      handle.setAttribute('x', String(x - size / 2));
      handle.setAttribute('y', String(y - size / 2));
      handle.setAttribute('width', String(size));
      handle.setAttribute('height', String(size));
    });
    this.handles.removeAttribute('display');
  }

  private renderRig(): void {
    this.skeletonOverlay.replaceChildren();
    this.skeletonOverlay.setAttribute('display', this.rigVisible ? 'inline' : 'none');
    this.skeletonOverlay.setAttribute('pointer-events', this.rigVisible ? 'auto' : 'none');
    if (!this.rigVisible) return;
    const document = this.svg.ownerDocument;
    const influenced = this.rigSelection ? rigDescendants(this.rig, this.rigSelection.id) : new Set<string>();
    const bodies = svgElement(document, 'g');
    const joints = svgElement(document, 'g');
    const selectedJoints = svgElement(document, 'g');
    for (const bone of this.evaluatedRig) {
      const selected = bone.id === this.rigSelection?.id;
      const affected = influenced.has(bone.id);
      const color = selected ? 'var(--color-bone-selected)' : affected ? 'var(--color-bone-influenced)' : 'var(--color-bone)';
      const decorate = (element: SVGElement, part: RigSelection['part']): void => {
        element.dataset.boneId = bone.id;
        element.dataset.bonePart = part;
        element.dataset.selected = String(selected);
        element.dataset.influenced = String(affected);
        element.setAttribute('stroke', color);
        element.setAttribute('stroke-width', '1.5');
        element.setAttribute('vector-effect', 'non-scaling-stroke');
        element.setAttribute('pointer-events', 'all');
      };
      const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y;
      const length = Math.hypot(dx, dy);
      const halfWidth = Math.min(7 / this.camera.zoom, length / 4);
      const nx = length ? -dy / length * halfWidth : 0;
      const ny = length ? dx / length * halfWidth : 0;
      const shoulder = { x: bone.start.x + dx * 0.2, y: bone.start.y + dy * 0.2 };
      const body = svgElement(document, 'path');
      body.setAttribute('d', `M ${bone.start.x} ${bone.start.y} L ${shoulder.x + nx} ${shoulder.y + ny} L ${bone.end.x} ${bone.end.y} L ${shoulder.x - nx} ${shoulder.y - ny} Z`);
      body.setAttribute('fill', selected ? 'var(--color-bone-selected-fill)' : 'var(--color-bone-fill)');
      decorate(body, 'bone');
      bodies.append(body);
      for (const part of ['joint', 'tip'] as const) {
        const point = part === 'joint' ? bone.start : bone.end;
        const circle = svgElement(document, 'circle');
        circle.setAttribute('cx', String(point.x));
        circle.setAttribute('cy', String(point.y));
        circle.setAttribute('r', String((part === 'joint' ? 5 : 4) / this.camera.zoom));
        circle.setAttribute('fill', 'var(--color-bone-joint)');
        decorate(circle, part);
        (selected ? selectedJoints : joints).append(circle);
      }
    }
    const guides = svgElement(document, 'g');
    for (const { id, ik } of this.rig.bones) if (ik) {
      const tip = this.evaluatedRig.find(bone => bone.id === id)!.end;
      const goal = this.evaluatedRig.find(bone => bone.id === ik.targetId)!.start;
      const ring = svgElement(document, 'circle');
      ring.setAttribute('class', 'ik-target');
      ring.dataset.ikTarget = ik.targetId;
      ring.setAttribute('cx', String(goal.x));
      ring.setAttribute('cy', String(goal.y));
      ring.setAttribute('r', String(9 / this.camera.zoom));
      guides.append(ring);
      // Out of reach, partly blended, or moved off the tip in Setup.
      if (Math.hypot(goal.x - tip.x, goal.y - tip.y) * this.camera.zoom > 1) {
        const gap = svgElement(document, 'path');
        gap.setAttribute('class', 'ik-gap');
        gap.setAttribute('d', `M ${tip.x} ${tip.y} L ${goal.x} ${goal.y}`);
        guides.append(gap);
      }
    }
    const influence = this.selectedInfluence();
    const owner = influence && this.evaluatedRig.find(bone => bone.id === influence.boneId);
    if (influence && owner) {
      const group = svgElement(document, 'g');
      group.dataset.influenceBone = owner.id;
      group.dataset.influenceRange = String(influence.range);
      group.dataset.influenceSoftness = String(influence.softness);
      const outer = svgElement(document, 'path');
      outer.setAttribute('d', this.capsule(owner, influence.range));
      outer.setAttribute('class', influence.automatic ? 'influence-range is-automatic' : 'influence-range');
      outer.setAttribute('pointer-events', 'none');
      const inner = svgElement(document, 'path');
      inner.setAttribute('d', this.capsule(owner, Math.max(0, influence.range * (1 - influence.softness))));
      inner.setAttribute('class', 'influence-core');
      inner.setAttribute('pointer-events', 'none');
      // A wide invisible stroke makes the capsule edge easy to grab at any zoom.
      const handle = svgElement(document, 'path');
      handle.setAttribute('d', outer.getAttribute('d')!);
      handle.setAttribute('class', 'influence-handle');
      handle.dataset.influenceHandle = owner.id;
      handle.setAttribute('fill', 'none');
      handle.setAttribute('stroke', 'transparent');
      handle.setAttribute('stroke-width', String(12 / this.camera.zoom));
      handle.setAttribute('pointer-events', 'stroke');
      group.append(outer, inner, handle);
      this.skeletonOverlay.append(group);
    }
    this.skeletonOverlay.append(bodies, joints, selectedJoints, guides);
    const draft = this.drag?.draft;
    if (draft?.enabled && this.drag?.moved) {
      const line = svgElement(document, 'path');
      line.dataset.boneDraft = 'true';
      line.setAttribute('d', `M ${draft.start.x} ${draft.start.y} L ${draft.end.x} ${draft.end.y}`);
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', 'var(--color-bone-draft)');
      line.setAttribute('stroke-width', '2');
      line.setAttribute('stroke-dasharray', '5 3');
      line.setAttribute('vector-effect', 'non-scaling-stroke');
      line.setAttribute('pointer-events', 'none');
      this.skeletonOverlay.append(line);
    }
  }

  private editableSelection(): boolean {
    return (this.animationPreview !== null || this.rigMode === 'setup') && this.selectedIds.length > 0 && this.selectedIds.every(id => {
      const node = this.nodes.get(id);
      return id !== this.scene?.root.id && node?.visible && !node.locked;
    });
  }

  private editableWeightTarget(id: string): boolean {
    const node = this.nodes.get(id);
    return this.animationPreview === null && !!node?.path && node.visible && !node.locked && !node.clipped;
  }

  private pickWeightVertex(clientX: number, clientY: number): WeightVertex | null {
    const editing = this.weightEditing;
    if (!editing || !this.editableWeightTarget(editing.nodeId)) return null;
    const frame = this.weightedFrames.get(editing.nodeId);
    if (!frame) return null;
    const point = this.artboardPoint(clientX, clientY);
    let distance = (8 / this.camera.zoom) ** 2;
    let nearest: WeightVertex | null = null;
    for (let part = 0; part < frame.parts.length; part++) {
      const contours = frame.parts[part]!.contours;
      for (let contour = 0; contour < contours.length; contour++) {
        const ring = contours[contour]!;
        for (let vertex = 0; vertex < ring.length; vertex++) {
          const sample = ring[vertex]!;
          const squared = (point.x - sample.x) ** 2 + (point.y - sample.y) ** 2;
          if (squared <= distance) {
            distance = squared;
            nearest = { part, contour, vertex };
          }
        }
      }
    }
    return nearest;
  }

  private renderBrush(): void {
    const brush = this.weightEditing?.brush;
    if (this.tool !== 'weights' || !brush || !this.pointer || this.space || this.drag?.pan ||
      !Number.isFinite(brush.radius) || brush.radius <= 0) {
      this.brushOverlay.setAttribute('display', 'none');
      return;
    }
    const point = this.artboardPoint(this.pointer.x, this.pointer.y);
    this.brushOverlay.setAttribute('cx', String(point.x));
    this.brushOverlay.setAttribute('cy', String(point.y));
    this.brushOverlay.setAttribute('r', String(brush.radius));
    this.brushOverlay.dataset.weightRadius = String(brush.radius);
    this.brushOverlay.removeAttribute('display');
  }

  private renderCursor(): void {
    this.svg.style.cursor = this.drag?.pan ? 'grabbing'
      : this.space || this.tool === 'pan' ? 'grab'
      : this.tool === 'rotate' || this.tool === 'bone' || this.tool === 'weights' ? 'crosshair'
      : this.tool === 'scale' ? 'nwse-resize' : 'default';
    this.renderBrush();
  }

  /** What a right-click at this target refers to, resolved like a left click: a bone, an artwork node (the selected
   * ancestor when the hit is inside the selection), an inactive artboard preview, or the empty canvas. */
  contextTarget(target: EventTarget | null): { kind: 'bone'; selection: RigSelection } | { kind: 'node'; id: string }
    | { kind: 'artboard'; id: string } | { kind: 'canvas' } | null {
    if (!(target instanceof this.window.Element) || !this.svg.contains(target)) return null;
    const preview = target.closest<SVGElement>('[data-artboard-preview]')?.dataset.artboardPreview;
    if (preview) return { kind: 'artboard', id: preview };
    const bone = this.hitBone(target);
    if (bone) return { kind: 'bone', selection: bone };
    const hit = this.hit(target);
    if (hit) return { kind: 'node', id: this.selectedAncestor(hit) ?? hit };
    return { kind: 'canvas' };
  }

  private hit(target: EventTarget | null): string | null {
    if (!(target instanceof this.window.Element)) return null;
    const element = target.closest('[data-node-id]');
    if (!element || !this.svg.contains(element)) return null;
    const id = element.getAttribute('data-node-id');
    const node = id === null ? undefined : this.nodes.get(id);
    return node?.visible && !node.locked ? id : null;
  }

  private hitBone(target: EventTarget | null): RigSelection | null {
    if (!this.rigVisible || !(target instanceof this.window.Element)) return null;
    const element = target.closest('[data-bone-id][data-bone-part]');
    if (!element || !this.skeletonOverlay.contains(element)) return null;
    const id = element.getAttribute('data-bone-id');
    const part = element.getAttribute('data-bone-part');
    return id !== null && (part === 'bone' || part === 'joint' || part === 'tip') &&
      this.evaluatedRig.some(bone => bone.id === id) ? { id, part } : null;
  }

  /** A joint sitting on its parent's tip bends the parent; dragging it off would tear the limb. Alt grabs the joint. */
  private grabbedBone(event: PointerEvent): RigSelection | null {
    const hit = this.hitBone(event.target);
    if (!hit || event.altKey || this.tool === 'bone') return hit;
    if (hit.part !== 'joint') return this.ikGrab(hit);
    const bone = this.evaluatedRig.find(candidate => candidate.id === hit.id)!;
    const parent = this.evaluatedRig.find(candidate => candidate.id === bone.parentId);
    return parent && Math.hypot(bone.start.x - parent.end.x, bone.start.y - parent.end.y) * this.camera.zoom < 1
      ? this.ikGrab({ id: parent.id, part: 'tip' }) : hit;
  }

  /** Where IK mostly decides how its limb turns, posing either bone moves the target instead. So does the target's own body. */
  private ikGrab(hit: RigSelection): RigSelection {
    if (this.rigMode !== 'pose') return hit;
    let limb = ikLimbOf(this.rig, hit.id);
    // A target can itself belong to another limb; targets never form a loop.
    while (limb && limb.ik!.targetId !== hit.id && ikMixOf(this.rig, limb) >= 0.5) {
      hit = { id: limb.ik!.targetId, part: 'joint' };
      limb = ikLimbOf(this.rig, hit.id);
    }
    return limb?.ik!.targetId === hit.id && hit.part === 'bone' ? { id: hit.id, part: 'joint' } : hit;
  }

  private selectedAncestor(id: string | null): string | null {
    let selected: string | null = null;
    while (id !== null && id !== this.scene?.root.id) {
      if (this.selectedIds.includes(id)) selected = id;
      id = this.nodes.get(id)?.parentId ?? null;
    }
    return selected;
  }

  private transformHandle(target: EventTarget | null): 'rotate' | 'scale' | null {
    if (!(target instanceof this.window.Element)) return null;
    const handle = target.closest('[data-transform-handle]');
    if (!handle || !this.handles.contains(handle)) return null;
    const mode = handle.getAttribute('data-transform-handle');
    // With the Rotate tool, the corners turn the selection too instead of resizing it.
    return mode === 'rotate' || mode === 'scale' ? (this.tool === 'rotate' ? 'rotate' : mode) : null;
  }

  private artboardPoint(clientX: number, clientY: number): Point {
    const matrix = this.cameraElement.getScreenCTM();
    if (!matrix) throw new Error('Cannot locate pointer outside a rendered SVG viewport');
    const inverse = matrix.inverse();
    return {
      x: finite(inverse.a * clientX + inverse.c * clientY + inverse.e, 'Pointer x'),
      y: finite(inverse.b * clientX + inverse.d * clientY + inverse.f, 'Pointer y'),
    };
  }

  private beginTransform(drag: Drag): void {
    drag.attempted = true;
    if (!this.editableSelection() || (!drag.handle && this.selectedAncestor(drag.id) === null)) return;
    const bounds = this.selectionBounds();
    if (!bounds) return;
    drag.pivot = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    if (drag.mode !== 'translate' &&
      Math.hypot(drag.origin.x - drag.pivot.x, drag.origin.y - drag.pivot.y) === 0) return;
    drag.gesture = true;
    if (!this.options.onTransform('start', IDENTITY, 0)) drag.gesture = false;
  }

  private previewTransform(drag: Drag, event: PointerEvent): void {
    if (!drag.gesture || !drag.pivot) return;
    const point = this.artboardPoint(event.clientX, event.clientY);
    const pivot = drag.pivot;
    let delta: Affine, turn = 0;
    if (drag.mode === 'translate') {
      delta = [1, 0, 0, 1, point.x - drag.origin.x, point.y - drag.origin.y];
    } else if (drag.mode === 'rotate') {
      if (point.x === pivot.x && point.y === pivot.y) return;
      turn = continueTurn(drag.turn, pivot, drag.origin, point);
      const c = Math.cos(turn), s = Math.sin(turn);
      delta = [c, s, -s, c, pivot.x - c * pivot.x + s * pivot.y, pivot.y - s * pivot.x - c * pivot.y];
    } else {
      const distance = Math.hypot(point.x - pivot.x, point.y - pivot.y);
      // A zero-size transform is singular; retain the last invertible preview at the pivot.
      if (distance === 0) return;
      const scale = distance / Math.hypot(drag.origin.x - pivot.x, drag.origin.y - pivot.y);
      delta = [scale, 0, 0, scale, pivot.x * (1 - scale), pivot.y * (1 - scale)];
    }
    if (turn === drag.turn && delta.every((value, index) => value === drag.delta[index])) return;
    drag.delta = delta;
    drag.turn = turn;
    if (!this.options.onTransform('preview', delta, turn)) {
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishDrag(true);
    }
  }

  private previewBoneTransform(drag: Drag, event: PointerEvent): void {
    const bone = drag.bone;
    if (!bone) return;
    if (!drag.attempted) {
      drag.attempted = true;
      drag.gesture = this.options.onBoneTransform('start', bone.selection, { kind: 'delta', delta: IDENTITY }, 0);
      if (!drag.gesture) {
        this.pendingClick = { id: null, additive: false, suppress: true };
        this.finishDrag(true);
        return;
      }
    }
    if (!drag.gesture || this.drag !== drag) return;
    const point = this.artboardPoint(event.clientX, event.clientY);
    let edit: BoneEdit;
    const pivot = bone.start;
    const turns = bone.selection.part !== 'joint' && (point.x !== pivot.x || point.y !== pivot.y) &&
      (drag.origin.x !== pivot.x || drag.origin.y !== pivot.y);
    if (turns) drag.turn = continueTurn(drag.turn, pivot, drag.origin, point);
    // Posing turns a bone at its current length; Shift opts in to stretching. Setup tips define the rest length.
    if (bone.selection.part === 'tip' && (this.rigMode === 'setup' || event.shiftKey)) {
      edit = { kind: 'endpoint', point };
    } else if (bone.selection.part === 'joint') {
      let dx = point.x - drag.origin.x, dy = point.y - drag.origin.y;
      // Dropping a joint near its parent's tip lands exactly on it, which reconnects the child.
      const parentId = this.evaluatedRig.find(candidate => candidate.id === bone.selection.id)?.parentId;
      const tip = this.evaluatedRig.find(candidate => candidate.id === parentId)?.end;
      if (tip && Math.hypot(bone.start.x + dx - tip.x, bone.start.y + dy - tip.y) * this.camera.zoom < 8) {
        dx = tip.x - bone.start.x; dy = tip.y - bone.start.y;
      }
      edit = { kind: 'delta', delta: [1, 0, 0, 1, dx, dy] };
    } else {
      if (!turns) return;
      const c = Math.cos(drag.turn), s = Math.sin(drag.turn);
      edit = { kind: 'delta', delta: [c, s, -s, c, pivot.x - c * pivot.x + s * pivot.y, pivot.y - s * pivot.x - c * pivot.y] };
    }
    bone.edit = edit;
    if (!this.options.onBoneTransform('preview', bone.selection, edit, drag.turn)) {
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishDrag(true);
    }
  }

  private beginWeightStroke(event: PointerEvent): void {
    const start = this.artboardPoint(event.clientX, event.clientY);
    const reaches = (id: string): boolean => this.weightedFrames.get(id)?.parts.some(part => part.contours.some(ring =>
      ring.some(point => Math.hypot(point.x - start.x, point.y - start.y) < this.weightEditing!.brush!.radius))) ?? false;
    // Paint the weighted mesh under the brush when the current target is out of reach.
    if (this.weightEditing?.brush && !reaches(this.weightEditing.nodeId)) {
      const other = [...this.weighted.keys()].find(id => this.editableWeightTarget(id) && reaches(id));
      if (other) this.options.onWeightTarget?.(other);
    }
    const editing = this.weightEditing;
    const callback = this.options.onWeightStroke;
    // The document owns Setup/visibility/lock rules and reports why a stroke cannot start.
    if (!editing?.brush || !callback || this.animationPreview !== null || !this.weighted.has(editing.nodeId)) return;
    const brush = editing.brush;
    if (!Number.isFinite(brush.radius) || brush.radius <= 0 ||
      !Number.isFinite(brush.strength) || brush.strength < 0 || brush.strength > 1) return;
    const stroke: WeightStroke = {
      pointerId: event.pointerId, nodeId: editing.nodeId, boneId: editing.boneId,
      brush: { ...brush }, points: [this.artboardPoint(event.clientX, event.clientY)], started: true,
    };
    this.weightStroke = stroke;
    this.svg.setPointerCapture(event.pointerId);
    if (!callback('start', [...stroke.points], stroke.brush)) {
      if (this.weightStroke === stroke) {
        stroke.started = false;
        this.finishWeightStroke(true);
      }
      return;
    }
    if (this.weightStroke === stroke && !callback('preview', [...stroke.points], stroke.brush)) {
      this.finishWeightStroke(true);
    }
  }

  private previewWeightStroke(event: PointerEvent): void {
    const stroke = this.weightStroke;
    if (!stroke?.started || stroke.pointerId !== event.pointerId) return;
    const point = this.artboardPoint(event.clientX, event.clientY);
    const previous = stroke.points[stroke.points.length - 1]!;
    // Sub-half-pixel motion adds no visible coverage, only model cost.
    if (Math.hypot(point.x - previous.x, point.y - previous.y) * this.camera.zoom < 0.5) return;
    stroke.points.push(point);
    if (!this.options.onWeightStroke?.('preview', [...stroke.points], stroke.brush)) {
      this.finishWeightStroke(true);
      return;
    }
    if (this.weightStroke === stroke && stroke.points.length >= MAX_WEIGHT_STROKE_POINTS) {
      // Keep the painted work as one history entry instead of letting the model reject the next point.
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.settleWeightStroke(stroke, false);
    }
  }

  private settleWeightStroke(stroke: WeightStroke, cancel: boolean): void {
    if (!stroke.started) return;
    stroke.started = false;
    const callback = this.options.onWeightStroke;
    const accepted = callback?.(cancel ? 'cancel' : 'commit', [...stroke.points], stroke.brush);
    if (!cancel && !accepted) callback?.('cancel', [...stroke.points], stroke.brush);
  }

  private finishWeightStroke(cancel: boolean): void {
    const stroke = this.weightStroke;
    if (!stroke) return;
    this.weightStroke = null;
    this.pendingClick = { id: null, additive: false, suppress: true };
    try {
      this.settleWeightStroke(stroke, cancel);
    } finally {
      if (this.svg.hasPointerCapture(stroke.pointerId)) this.svg.releasePointerCapture(stroke.pointerId);
      this.renderCursor();
    }
  }

  private finishDrag(cancel: boolean): void {
    this.finishWeightStroke(cancel);
    this.finishPointDrag(cancel);
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    delete this.svg.dataset.panning;
    this.renderCursor();
    try {
      if (drag.draft) {
        const draft = drag.draft;
        this.renderRig();
        if (!cancel && draft.enabled && drag.moved &&
          Math.hypot(draft.end.x - draft.start.x, draft.end.y - draft.start.y) * drag.camera.zoom > 3) {
          this.options.onCreateBone(draft.parentId, draft.start, draft.end);
        }
      } else if (drag.gesture) {
        drag.gesture = false;
        if (drag.bone) {
          const edit: BoneEdit = cancel ? { kind: 'delta', delta: IDENTITY } : drag.bone.edit;
          const accepted = this.options.onBoneTransform(cancel ? 'cancel' : 'commit', drag.bone.selection, edit, cancel ? 0 : drag.turn);
          if (!cancel && !accepted) this.options.onBoneTransform('cancel', drag.bone.selection, { kind: 'delta', delta: IDENTITY }, 0);
        } else {
          const accepted = this.options.onTransform(cancel ? 'cancel' : 'commit', cancel ? IDENTITY : drag.delta, cancel ? 0 : drag.turn);
          if (!cancel && !accepted) this.options.onTransform('cancel', IDENTITY, 0);
        }
      }
    } finally {
      if (this.svg.hasPointerCapture(drag.pointerId)) this.svg.releasePointerCapture(drag.pointerId);
    }
  }

  private pinchPoints(): { distance: number; x: number; y: number } {
    const [a, b] = [...this.touches.values()] as [Point, Point], rect = this.svg.getBoundingClientRect();
    return { distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
  }

  /** A second finger turns whatever the first one started into navigation. */
  private beginPinch(): void {
    this.pendingBrush = null;
    this.finishInfluence(true);
    this.finishBoardResize(true);
    this.finishDrag(true);
    this.pendingClick = { id: null, additive: false, suppress: true };
    const { ids, bone } = this.touchSelection;
    if (bone) { if (this.rigSelection?.id !== bone.id || this.rigSelection.part !== bone.part) this.options.onSelectBone(bone); }
    else if (this.rigSelection || ids.length !== this.selectedIds.length || ids.some((id, index) => id !== this.selectedIds[index])) {
      this.options.onSelect(ids[0] ?? null, false);
      for (const id of ids.slice(1)) this.options.onSelect(id, true);
    }
    // Capture keeps both fingers reporting here even when one leaves the canvas.
    for (const id of this.touches.keys()) this.svg.setPointerCapture(id);
    this.pinch = { ...this.pinchPoints(), camera: this.camera };
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      if (!this.touches.size) this.touchSelection = { ids: this.selectedIds, bone: this.rigSelection };
      if (this.touches.size >= 2) return;
      this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.touches.size === 2) { event.preventDefault(); this.beginPinch(); return; }
    }
    if (this.drag || this.weightStroke || this.pointDrag || this.influenceDrag || this.boardResize || this.pendingBrush || (event.button !== 0 && event.button !== 1)) return;
    const pan = event.button === 1 || this.tool === 'pan' || this.space;
    this.pointer = { x: event.clientX, y: event.clientY };
    const boardTarget = !pan && event.target instanceof this.window.Element ? event.target : null;
    const preview = boardTarget?.closest<SVGElement>('[data-artboard-preview]')?.dataset.artboardPreview;
    if (preview && event.button === 0) {
      event.preventDefault();
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.options.onSelectArtboard?.(preview);
      return;
    }
    const edge = boardTarget?.closest<SVGElement>('[data-artboard-handle]')?.dataset.artboardHandle as 'right' | 'bottom' | 'corner' | undefined;
    if (edge && this.scene && event.button === 0) {
      event.preventDefault();
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.boardResize = { pointerId: event.pointerId, edge, width: this.scene.width, height: this.scene.height };
      this.svg.setPointerCapture(event.pointerId);
      this.renderBoards();
      return;
    }
    const influenceHandle = !pan && event.target instanceof this.window.Element ? event.target.closest('[data-influence-handle]') : null;
    const influence = influenceHandle ? this.selectedInfluence() : null;
    if (influence && this.options.onBoneInfluence) {
      event.preventDefault();
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.influenceDrag = { pointerId: event.pointerId, boneId: influence.boneId, range: influence.range, softness: influence.softness };
      this.svg.setPointerCapture(event.pointerId);
      return;
    }
    if (!pan && this.tool === 'points') {
      event.preventDefault();
      this.svg.focus({ preventScroll: true });
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.pressPoint(event);
      return;
    }
    if (!pan && this.tool === 'weights') {
      event.preventDefault();
      this.svg.focus({ preventScroll: true });
      this.pendingClick = { id: null, additive: false, suppress: true };
      if (this.weightEditing?.brush) {
        // Over a bone, a click switches bones and only a drag paints, so switching never edits weights.
        const bone = this.hitBone(event.target);
        if (bone) this.pendingBrush = { event, bone };
        else this.beginWeightStroke(event);
      } else {
        const vertex = this.pickWeightVertex(event.clientX, event.clientY);
        const bone = vertex === null ? this.hitBone(event.target) : null;
        if (bone) this.options.onSelectBone(bone);
        else this.options.onSelectWeightVertex?.(vertex, event.shiftKey || event.ctrlKey || event.metaKey);
      }
      this.renderCursor();
      return;
    }
    const handle = pan ? null : this.transformHandle(event.target);
    const boneHit = pan ? null : this.grabbedBone(event);
    const rigInteraction = !pan && (boneHit !== null || this.tool === 'bone');
    const previousBone = this.rigSelection;
    const origin = this.artboardPoint(event.clientX, event.clientY);
    const hitBone = boneHit ? this.evaluatedRig.find(bone => bone.id === boneHit.id) : undefined;
    const parent = this.evaluatedRig.find(bone => bone.id === (boneHit?.id ?? previousBone?.id));
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    const hit = this.hit(event.target);
    const selected = this.selectedAncestor(hit);
    const id = additive ? hit : selected ?? hit;
    this.svg.focus({ preventScroll: true });
    this.pendingClick = null;
    const selectionHandled = rigInteraction || (!pan && handle === null && (additive || selected === null));
    if (rigInteraction) {
      if (boneHit) this.options.onSelectBone(boneHit);
    } else if (selectionHandled) this.options.onSelect(id, additive);
    const drag: Drag = {
      pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      camera: this.camera, pan, id, hitId: hit, additive, selectionHandled, handle: !rigInteraction && handle !== null,
      mode: handle ?? (this.tool === 'rotate' || this.tool === 'scale' ? this.tool : 'translate'),
      origin, pivot: null, delta: IDENTITY, turn: 0,
      bone: rigInteraction && this.tool !== 'bone' && boneHit && hitBone
        ? { selection: boneHit, start: hitBone.start, edit: { kind: 'delta', delta: IDENTITY } } : null,
      draft: this.animationPreview === null && !pan && this.tool === 'bone'
        ? { parentId: parent?.id ?? null, start: parent?.end ?? origin, end: origin,
          enabled: this.rigVisible && this.rigMode === 'setup' &&
            (!boneHit || boneHit.part === 'tip' || boneHit.id === previousBone?.id) } : null,
      attempted: false, gesture: false, moved: false,
    };
    this.drag = drag;
    this.svg.setPointerCapture(event.pointerId);
    if (pan) {
      event.preventDefault();
      this.svg.dataset.panning = 'true';
    } else if (handle && !rigInteraction) {
      event.preventDefault();
      this.beginTransform(drag);
    }
    this.renderCursor();
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (this.touches.has(event.pointerId)) this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const pinch = this.pinch;
    if (pinch) {
      if (!this.touches.has(event.pointerId) || !this.scene) return;
      event.preventDefault();
      const now = this.pinchPoints();
      const zoom = Math.max(MIN_CAMERA_ZOOM, Math.min(MAX_CAMERA_ZOOM, pinch.camera.zoom * now.distance / pinch.distance)), ratio = zoom / pinch.camera.zoom;
      this.fitted = false;
      this.updateCamera(now.x - (pinch.x - pinch.camera.x) * ratio, now.y - (pinch.y - pinch.camera.y) * ratio, zoom);
      return;
    }
    this.pointer = { x: event.clientX, y: event.clientY };
    this.renderBrush();
    const pending = this.pendingBrush;
    if (pending && pending.event.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - pending.event.clientX, event.clientY - pending.event.clientY) <= 3) return;
      this.pendingBrush = null;
      this.beginWeightStroke(pending.event);
    }
    const resize = this.boardResize;
    if (resize) {
      if (resize.pointerId !== event.pointerId) return;
      event.preventDefault();
      const point = this.artboardPoint(event.clientX, event.clientY);
      // Snap to whole units; extent changes only, artwork stays in place.
      if (resize.edge !== 'bottom') resize.width = Math.max(1, Math.round(point.x));
      if (resize.edge !== 'right') resize.height = Math.max(1, Math.round(point.y));
      this.renderBoards();
      return;
    }
    const influence = this.influenceDrag;
    if (influence) {
      if (influence.pointerId !== event.pointerId) return;
      event.preventDefault();
      const bone = this.evaluatedRig.find(candidate => candidate.id === influence.boneId);
      if (!bone) { this.finishInfluence(true); return; }
      const point = this.artboardPoint(event.clientX, event.clientY);
      const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y, length = dx * dx + dy * dy;
      const t = length ? Math.max(0, Math.min(1, ((point.x - bone.start.x) * dx + (point.y - bone.start.y) * dy) / length)) : 0;
      influence.range = Math.max(0.5, Math.hypot(point.x - bone.start.x - t * dx, point.y - bone.start.y - t * dy));
      this.renderRig();
      return;
    }
    if (this.pointDrag) {
      if (this.pointDrag.pointerId === event.pointerId) this.dragPoint(event);
      return;
    }
    if (this.weightStroke) {
      if (this.weightStroke.pointerId === event.pointerId) {
        event.preventDefault();
        this.previewWeightStroke(event);
      }
      return;
    }
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (drag.pan) {
      event.preventDefault();
      if (dx || dy) this.fitted = false;
      this.updateCamera(drag.camera.x + dx, drag.camera.y + dy, drag.camera.zoom);
      return;
    }
    if (drag.draft) {
      event.preventDefault();
      drag.draft.end = this.artboardPoint(event.clientX, event.clientY);
      this.renderRig();
      return;
    }
    if (drag.bone) {
      if (drag.moved) {
        event.preventDefault();
        this.previewBoneTransform(drag, event);
      }
      return;
    }
    if (!drag.moved && !drag.handle) return;
    event.preventDefault();
    if (!drag.attempted) this.beginTransform(drag);
    if (this.drag === drag) this.previewTransform(drag, event);
  };

  private finishBoardResize(cancel: boolean): void {
    const resize = this.boardResize;
    if (!resize) return;
    this.boardResize = null;
    if (this.svg.hasPointerCapture(resize.pointerId)) this.svg.releasePointerCapture(resize.pointerId);
    this.renderBoards();
    if (!cancel && this.scene && (resize.width !== this.scene.width || resize.height !== this.scene.height)) {
      this.options.onResizeArtboard?.(resize.width, resize.height);
    }
  }

  private finishInfluence(cancel: boolean): void {
    const influence = this.influenceDrag;
    if (!influence) return;
    this.influenceDrag = null;
    if (this.svg.hasPointerCapture(influence.pointerId)) this.svg.releasePointerCapture(influence.pointerId);
    this.renderRig();
    if (!cancel) this.options.onBoneInfluence?.(influence.boneId, { range: influence.range, softness: influence.softness });
  }

  private endTouch(event: PointerEvent): boolean {
    if (!this.touches.delete(event.pointerId) || !this.pinch) return false;
    // The remaining finger does nothing until it lifts, so ending a pinch never nudges artwork.
    this.pinch = null;
    return true;
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (this.endTouch(event)) return;
    const pending = this.pendingBrush;
    if (pending?.event.pointerId === event.pointerId) {
      this.pendingBrush = null;
      this.options.onSelectBone(pending.bone);
      return;
    }
    if (this.influenceDrag?.pointerId === event.pointerId) { this.onPointerMove(event); this.finishInfluence(false); return; }
    if (this.boardResize?.pointerId === event.pointerId) { this.onPointerMove(event); this.finishBoardResize(false); return; }
    if (this.pointDrag?.pointerId === event.pointerId) { this.onPointerMove(event); this.finishPointDrag(false); return; }
    const stroke = this.weightStroke;
    if (stroke?.pointerId === event.pointerId) {
      this.onPointerMove(event);
      if (this.weightStroke === stroke) this.finishWeightStroke(false);
      return;
    }
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.onPointerMove(event);
    if (this.drag !== drag) return;
    this.pendingClick = {
      id: drag.hitId, additive: drag.additive,
      suppress: drag.pan || drag.moved || drag.selectionHandled || drag.handle,
    };
    this.finishDrag(false);
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (this.endTouch(event)) return;
    if (this.pendingBrush?.event.pointerId === event.pointerId) this.pendingBrush = null;
    if (this.influenceDrag?.pointerId === event.pointerId) { this.finishInfluence(true); return; }
    if (this.boardResize?.pointerId === event.pointerId) { this.finishBoardResize(true); return; }
    if (this.drag?.pointerId !== event.pointerId && this.weightStroke?.pointerId !== event.pointerId && this.pointDrag?.pointerId !== event.pointerId) return;
    this.pendingClick = { id: null, additive: false, suppress: true };
    this.finishDrag(true);
  };

  private readonly onLostCapture = (event: PointerEvent): void => {
    if (this.drag?.pointerId !== event.pointerId && this.weightStroke?.pointerId !== event.pointerId && this.pointDrag?.pointerId !== event.pointerId) return;
    this.pendingClick = { id: null, additive: false, suppress: true };
    this.finishDrag(true);
  };

  private readonly onPointerLeave = (): void => {
    this.pointer = null;
    this.renderBrush();
  };

  private readonly onClick = (event: MouseEvent): void => {
    const pending = this.pendingClick;
    this.pendingClick = null;
    if (event.button !== 0 || pending?.suppress || this.tool === 'pan' || this.tool === 'points' || this.space ||
      this.transformHandle(event.target)) return;
    if (this.tool === 'weights') {
      if (this.weightEditing?.brush) return;
      const vertex = this.pickWeightVertex(event.clientX, event.clientY);
      const bone = vertex === null ? this.hitBone(event.target) : null;
      if (bone) this.options.onSelectBone(bone);
      else this.options.onSelectWeightVertex?.(vertex, event.shiftKey || event.ctrlKey || event.metaKey);
      return;
    }
    const bone = this.hitBone(event.target);
    if (bone) {
      this.options.onSelectBone(bone);
      return;
    }
    if (this.tool === 'bone') return;
    const additive = pending?.additive ?? (event.shiftKey || event.ctrlKey || event.metaKey);
    const hit = pending ? pending.id : this.hit(event.target);
    this.options.onSelect(hit, additive);
  };

  private readonly onAuxClick = (event: MouseEvent): void => {
    if (event.button === 1) event.preventDefault();
    this.pendingClick = null;
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (!this.scene) return;
    const rect = this.svg.getBoundingClientRect();
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
    const exponent = Math.max(-4, Math.min(4, -event.deltaY * units * 0.0015));
    this.zoomAt(Math.exp(exponent), event.clientX - rect.left, event.clientY - rect.top);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.influenceDrag) { event.preventDefault(); event.stopPropagation(); this.finishInfluence(true); return; }
    if (event.key === 'Escape' && this.boardResize) { event.preventDefault(); event.stopPropagation(); this.finishBoardResize(true); return; }
    if (event.key === 'Escape' && (this.drag || this.weightStroke || this.pointDrag)) {
      event.preventDefault();
      event.stopPropagation();
      this.pendingClick = { id: null, additive: false, suppress: true };
      this.finishDrag(true);
      return;
    }
    if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof this.window.Element &&
      target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    if (target === this.svg || target === this.svg.ownerDocument.body) event.preventDefault();
    if (this.weightStroke) this.finishWeightStroke(true);
    this.space = true;
    this.renderCursor();
    this.renderSelection();
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.code !== 'Space') return;
    this.space = false;
    this.renderCursor();
    this.renderSelection();
  };

  private readonly onBlur = (): void => {
    this.space = false;
    this.touches.clear();
    this.pinch = null;
    this.pointer = null;
    this.pendingClick = { id: null, additive: false, suppress: true };
    this.finishDrag(true);
    this.renderCursor();
    this.renderSelection();
  };

  private readonly onResize = (): void => {
    if (this.destroyed) return;
    const size = this.svg.getBoundingClientRect();
    if (size.width === this.width && size.height === this.height) return;
    if (this.fitted) {
      this.fit();
      return;
    }
    const dx = (size.width - this.width) / 2;
    const dy = (size.height - this.height) / 2;
    this.width = size.width;
    this.height = size.height;
    this.updateCamera(this.camera.x + dx, this.camera.y + dy, this.camera.zoom);
  };
}
