import type { AnimationClip } from '../animation/clips.ts';
import type { StateMachine } from '../animation/state-machine.ts';
import type { RigSelection, RigState } from '../rig/authoring.ts';
import type { RigidBinding } from '../rig/binding.ts';
import type { WeightedBinding } from '../rig/weighted.ts';
import type { SvgScene } from '../scene/types.ts';

export const PROJECT_FORMAT = 'rigleaf-project';
export const PROJECT_VERSION = 2;
export const MIN_CAMERA_ZOOM = 0.01;
export const MAX_CAMERA_ZOOM = 64;

/** Allocator reservations survive save/open, including IDs removed on undo branches. */
export interface ProjectIds {
  readonly nextNode: number;
  readonly nextBone: number;
  readonly nextClip: number;
  readonly usedNodeIds: readonly string[];
}
export interface ProjectDocument {
  readonly scene: SvgScene;
  readonly rig: RigState;
  readonly bindings: readonly RigidBinding[];
  readonly weightedBindings: readonly WeightedBinding[];
  readonly clips: readonly AnimationClip[];
  readonly stateMachine?: StateMachine;
  readonly ids: ProjectIds;
}
export interface ProjectTimeline {
  readonly clipId: string | null;
  readonly seconds: number;
  readonly fps: number;
  readonly speed: number;
  readonly loop: boolean;
}
/** Relevant edit context, not history, evaluated geometry, or a running playback clock. */
export interface ProjectEditor {
  readonly mode: 'setup' | 'pose' | 'animate';
  readonly selection: readonly string[];
  readonly boneSelection: RigSelection | null;
  readonly rigVisible: boolean;
  readonly meshVisible: boolean;
  readonly expanded: readonly string[];
  /** Zoom is within MIN_CAMERA_ZOOM–MAX_CAMERA_ZOOM. */
  readonly camera: { readonly x: number; readonly y: number; readonly zoom: number; readonly fitted?: boolean };
  readonly timeline: ProjectTimeline;
}
/** One independent artboard and its paused editor context. */
export interface ProjectArtboard {
  readonly id: string;
  readonly name: string;
  readonly source: { readonly filename: string; readonly originalSource: string };
  readonly document: ProjectDocument;
  readonly editor: ProjectEditor;
}
/** Editable multi-artboard authoring format, distinct from playback assets. */
export interface ProjectFile {
  readonly format: typeof PROJECT_FORMAT;
  readonly version: typeof PROJECT_VERSION;
  readonly name: string;
  readonly activeArtboardId: string;
  readonly nextArtboard: number;
  readonly artboards: readonly ProjectArtboard[];
}
