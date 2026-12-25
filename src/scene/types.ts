import type { Affine } from '../math/affine.ts';
import type { PathCommand } from '../import/path.ts';

export interface PaintStyle {
  readonly fill: string | null;
  readonly stroke: string | null;
  readonly fillRule: 'nonzero' | 'evenodd';
  readonly fillOpacity: number;
  readonly strokeOpacity: number;
  readonly strokeWidth: number;
  readonly lineCap: 'butt' | 'round' | 'square';
  readonly lineJoin: 'miter' | 'round' | 'bevel';
  readonly miterLimit: number;
  readonly dashArray: readonly number[];
  readonly dashOffset: number;
}
interface NodeBase {
  readonly id: string;
  readonly sourceId: string | null;
  readonly name: string;
  /** Local to parent. Root includes authored root transform * viewBox mapping. */
  readonly transform: Affine;
  /** Local compositing opacity; never multiply group opacity into individual paints. */
  readonly opacity: number;
  /** Groups reflect local display; leaves also include inherited SVG visibility. */
  readonly visible: boolean;
  /** Editor lock; inherited locks prevent edits and stage hits. Not playback data. */
  readonly locked: boolean;
  readonly paint: PaintStyle;
  /** Normalized local clip definition ID, never a source URL. Null means no local clip. */
  readonly clipPath: string | null;
}
/** An input of the surrounding artboard that drives one of a placed artboard. */
export interface InputLink { readonly from: string; readonly to: string }
/** Shows another artboard of the same project. Editing that artboard changes every copy. */
export interface ComponentInstance {
  readonly artboardId: string;
  /** Clip of that artboard, or null for its rest pose or state machine. */
  readonly clip: string | null;
  readonly loop: boolean;
  /** Seconds of its clip per second here; positive. */
  readonly speed: number;
  /** Clip seconds shown at time 0. */
  readonly start: number;
  /** Runs that artboard's state machine in the player instead of a clip. Stills and SVG exports show its first state. */
  readonly states?: { readonly links: readonly InputLink[] };
}
export interface GroupNode extends NodeBase {
  readonly kind: 'group';
  /** Empty when `component` fills the group instead. */
  readonly children: readonly SceneNode[];
  readonly component?: ComponentInstance;
}
/** Another position for every point of a path, blended in by a 0–1 animation channel named after `id`. */
export interface ShapeKey {
  /** Unique within its path. */
  readonly id: string;
  readonly name: string;
  readonly commands: readonly PathCommand[];
}
export interface PathNode extends NodeBase {
  readonly kind: 'path';
  /** SVG visibility:hidden retains geometry for ancestor bounds; display:none does not. */
  readonly keepBoundsWhenHidden?: boolean;
  readonly sourceKind: string;
  readonly commands: readonly PathCommand[];
  /** Same command types and count as `commands`, which are then only M, L, C and Z. */
  readonly shapes?: readonly ShapeKey[];
}
export type SceneNode = GroupNode | PathNode;
export interface ClipShape {
  readonly transform: Affine;
  readonly commands: readonly PathCommand[];
  readonly clipRule: 'nonzero' | 'evenodd';
  readonly visible: boolean;
}
/** Static vector clipping supported by import/editor, not yet by the deformation proof. */
export interface SceneClipPath {
  readonly id: string;
  readonly sourceId: string;
  readonly units: 'userSpaceOnUse' | 'objectBoundingBox';
  readonly display: boolean;
  readonly transform: Affine;
  readonly shapes: readonly ClipShape[];
}
export interface GradientCoordinate {
  readonly value: number;
  readonly unit: 'number' | 'percent';
}
/** Safe local paint server; weighted bindings capture a separate material-space frame. */
export interface SceneLinearGradient {
  readonly id: string;
  readonly sourceId: string;
  readonly units: 'userSpaceOnUse' | 'objectBoundingBox';
  readonly transform: Affine;
  readonly x1: GradientCoordinate;
  readonly y1: GradientCoordinate;
  readonly x2: GradientCoordinate;
  readonly y2: GradientCoordinate;
  readonly stops: readonly { readonly offset: number; readonly color: string; readonly opacity: number }[];
}
export interface SvgScene {
  readonly width: number;
  readonly height: number;
  readonly viewBox: {readonly minX:number;readonly minY:number;readonly width:number;readonly height:number};
  readonly preserveAspectRatio: string;
  readonly root: GroupNode;
  readonly title: string;
  readonly description: string;
  readonly clipPaths: readonly SceneClipPath[];
  readonly linearGradients?: readonly SceneLinearGradient[];
}
export interface ImportIssue {
  readonly severity: 'error' | 'info';
  readonly code: string;
  readonly location: string;
  readonly message: string;
  readonly suggestion: string;
}
export type SvgImportResult =
  | {readonly status:'ready';readonly originalSource:string;readonly scene:SvgScene;readonly report:readonly ImportIssue[]}
  | {readonly status:'blocked';readonly originalSource:string;readonly scene:null;readonly report:readonly ImportIssue[]};
