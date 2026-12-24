import {
  deleteAnchors, editablePaths, insertAnchor, isSmooth, movePoints, pathCommands, setSmooth, transformPaths,
  type EditablePath, type PathPosition, type PointRef,
} from '../geometry/path-edit.ts';
import type { PathCommand } from '../import/path.ts';
import { inverse, type Affine } from '../math/affine.ts';
import { evaluateRigid } from '../rig/binding.ts';
import type { PathNode } from '../scene/types.ts';
import type { ArtworkDocument } from './document.ts';
import type { PathEditing, PointHandlers } from './stage.ts';

export interface PathControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly isActive: () => boolean;
  readonly onActivate: () => void;
  readonly onCommand: (label: string, command: (doc: ArtworkDocument) => boolean) => boolean;
  readonly onGestureState: (active: boolean) => void;
  /** Redraw the stage only. */
  readonly onPreview: () => void;
  /** Redraw everything after a finished edit or a changed point selection. */
  readonly onCommit: () => void;
  readonly onMessage: (text: string) => void;
  readonly onError: (error: unknown) => void;
}

const editable = new WeakMap<readonly PathCommand[], readonly EditablePath[]>();
function pathsOf(node: PathNode): readonly EditablePath[] {
  let paths = editable.get(node.commands);
  if (!paths) editable.set(node.commands, paths = editablePaths(node.commands));
  return paths;
}
const samePoint = (a: PointRef, b: PointRef): boolean => a.path === b.path && a.anchor === b.anchor;

/** Point selection and edits for one shape. The selection is view state; every edit is a document command. */
export class PathControls implements PointHandlers {
  private readonly options: PathControlsOptions;
  /** Anchors only; dragging a handle never selects it. */
  private selected: readonly PointRef[] = [];
  private nodeId: string | null = null;
  private gesture: { readonly original: readonly PathCommand[]; readonly paths: readonly EditablePath[]; readonly refs: readonly PointRef[]; readonly toLocal: Affine; problem: string | null } | null = null;

  constructor(options: PathControlsOptions) { this.options = options; }

  /** The selected shape when its points can be edited. */
  private node(): PathNode | null {
    const doc = this.options.getDocument();
    if (!doc || doc.mode !== 'setup' || doc.animating || doc.selection.length !== 1 || !doc.canEditSelection()) return null;
    const node = doc.nodes.get(doc.selection[0]!);
    return node?.kind === 'path' ? node : null;
  }

  private world(doc: ArtworkDocument, id: string): Affine { return evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup').world(id); }

  context(): PathEditing | null {
    const doc = this.options.getDocument(), node = this.node();
    if (!doc || !node) { this.selected = []; this.nodeId = null; return null; }
    const paths = pathsOf(node);
    // Another shape, or an undo that changed the number of points.
    if (node.id !== this.nodeId) this.selected = [];
    this.nodeId = node.id;
    if (this.selected.some(ref => !paths[ref.path]?.anchors[ref.anchor])) this.selected = [];
    return { paths: transformPaths(paths, this.world(doc, node.id)), selected: this.selected };
  }

  select(ref: PointRef | null, additive: boolean): void {
    if (ref?.part === 'in' || ref?.part === 'out') return;
    const held = ref !== null && this.selected.some(item => samePoint(item, ref));
    if (ref === null) { if (!this.selected.length || additive) return; this.selected = []; }
    else if (additive) this.selected = held ? this.selected.filter(item => !samePoint(item, ref)) : [...this.selected, ref];
    else if (held) return;
    else this.selected = [ref];
    this.options.onCommit();
  }

  /** False when no point was selected. */
  clear(): boolean {
    if (!this.selected.length) return false;
    this.select(null, false);
    return true;
  }

  selectAll(): void {
    const node = this.node();
    if (!node) return;
    this.selected = pathsOf(node).flatMap((path, p) => path.anchors.map((_, anchor) => ({ path: p, anchor, part: 'anchor' as const })));
    this.options.onCommit();
    this.options.onMessage(`${this.selected.length} points selected.`);
  }

  /** Null moves the selected points, as the arrow keys do. */
  begin(ref: PointRef | null): boolean {
    const doc = this.options.getDocument(), node = this.node();
    const refs = ref && ref.part !== 'anchor' ? [ref] : this.selected;
    if (!doc || !node || !refs.length || (ref?.part === 'anchor' && !refs.some(item => samePoint(item, ref)))) return false;
    try {
      const toLocal = inverse(this.world(doc, node.id));
      doc.beginPathGesture(node.id, ref && ref.part !== 'anchor' ? 'Bend path' : refs.length > 1 ? 'Move points' : 'Move point');
      this.gesture = { original: node.commands, paths: pathsOf(node), refs, toLocal, problem: null };
      this.options.onGestureState(true);
      return true;
    } catch (error) { this.options.onError(error); return false; }
  }

  move(dx: number, dy: number, independent: boolean): void {
    const gesture = this.gesture, doc = this.options.getDocument();
    if (!gesture || !doc) return;
    const m = gesture.toLocal;
    try {
      doc.previewPath(dx || dy ? pathCommands(movePoints(gesture.paths, gesture.refs, m[0] * dx + m[2] * dy, m[1] * dx + m[3] * dy, independent)) : gesture.original);
      gesture.problem = null;
    } catch (error) {
      // Weighted artwork cannot cross itself. Hold the last shape that worked and let the drag continue.
      gesture.problem = error instanceof Error ? error.message : String(error);
      this.options.onMessage(`${gesture.problem}. Showing the last shape that works.`);
      return;
    }
    this.options.onPreview();
  }

  end(cancel: boolean): void {
    const gesture = this.gesture, doc = this.options.getDocument();
    if (!gesture || !doc) return;
    this.gesture = null;
    let changed = false, failure: unknown = null;
    try { if (cancel) doc.cancelGesture(); else changed = doc.commitGesture(); }
    catch (error) { failure = error; }
    this.options.onGestureState(false);
    this.options.onCommit();
    if (failure) this.options.onError(failure);
    else if (gesture.problem) this.options.onMessage(`${changed ? 'Kept the last shape that works' : 'Shape unchanged'}. ${gesture.problem}.`);
    else this.options.onMessage(cancel ? 'Point edit cancelled.' : changed ? 'Shape updated.' : 'No change.');
  }

  insert(position: PathPosition): void {
    if (this.apply('Point added.', 'Add point', paths => insertAnchor(paths, position))) {
      this.selected = [{ path: position.path, anchor: position.segment + 1, part: 'anchor' }];
      this.options.onCommit();
    }
  }

  toggle(ref: PointRef): void {
    const node = this.node();
    if (node) this.setSmooth([ref], !isSmooth(pathsOf(node)[ref.path]!.anchors[ref.anchor]!));
  }

  remove(): void {
    const refs = this.selected;
    if (!refs.length) { this.options.onMessage('Select points to delete them. Press V, then Delete, to delete the layer.'); return; }
    if (this.apply(refs.length > 1 ? `${refs.length} points deleted.` : 'Point deleted.', 'Delete points', paths => deleteAnchors(paths, refs))) {
      this.selected = [];
      this.options.onCommit();
    }
  }

  private setSmooth(refs: readonly PointRef[], smooth: boolean): void {
    this.apply(smooth ? 'Smooth point.' : 'Corner point.', smooth ? 'Smooth points' : 'Corner points', paths => setSmooth(paths, refs, smooth));
  }

  private apply(message: string, label: string, change: (paths: readonly EditablePath[]) => readonly EditablePath[]): boolean {
    const node = this.node();
    return !!node && this.options.onCommand(message, doc => doc.setPath(node.id, pathCommands(change(pathsOf(node))), label));
  }

  inspector(): HTMLElement | null {
    const node = this.node();
    if (!node) return null;
    const section = document.createElement('section'), heading = document.createElement('h3');
    section.className = 'inspector-section path-points'; section.id = 'path-points'; heading.textContent = 'Points'; section.append(heading);
    const note = (text: string): void => { const p = document.createElement('p'); p.className = 'selection-note'; p.textContent = text; section.append(p); };
    const actions = document.createElement('div'); actions.className = 'binding-actions';
    const button = (id: string, label: string, enabled: boolean, run: () => void): void => {
      const item = document.createElement('button'); item.type = 'button'; item.id = id; item.className = 'quiet-button'; item.textContent = label;
      item.disabled = !enabled; item.addEventListener('click', run); actions.append(item);
    };
    const paths = pathsOf(node), total = paths.reduce((sum, path) => sum + path.anchors.length, 0);
    if (!this.options.isActive()) {
      note(`${total} points shape this outline.`);
      button('edit-points', 'Edit points', true, this.options.onActivate);
      section.append(actions);
      return section;
    }
    const chosen = this.selected.map(ref => paths[ref.path]!.anchors[ref.anchor]!);
    note(chosen.length ? `${chosen.length} of ${total} points selected.` : `${total} points. Click one to select it, or double-click the outline to add one.`);
    button('points-smooth', 'Smooth', chosen.some(item => !isSmooth(item)), () => this.setSmooth(this.selected, true));
    button('points-corner', 'Corner', chosen.some(item => item.in || item.out), () => this.setSmooth(this.selected, false));
    button('points-delete', 'Delete points', chosen.length > 0, () => this.remove());
    section.append(actions);
    if (this.options.getDocument()?.weightedBindings.has(node.id)) note('Weights are recalculated as the shape changes. Hand-painted weights stay with the nearest part of the outline.');
    return section;
  }
}
