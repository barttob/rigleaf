import {
  curvedSegments, deleteAnchors, editablePaths, followBase, insertAnchor, isSmooth, matchingPosition, movePoints, outlineCommands, pathCommands,
  setSmooth, transformPaths, type EditablePath, type PathPosition, type PointRef,
} from '../geometry/path-edit.ts';
import { MAX_SHAPE_KEYS } from '../geometry/shape-keys.ts';
import type { PathCommand } from '../import/path.ts';
import { inverse, type Affine } from '../math/affine.ts';
import { evaluateRigid } from '../rig/binding.ts';
import type { WeightedBindings } from '../rig/weighted.ts';
import type { PathNode, ShapeKey, SvgScene } from '../scene/types.ts';
import type { ArtworkDocument, ShapeView } from './document.ts';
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

interface Outlines { readonly commands: readonly PathCommand[]; readonly shapes?: readonly ShapeKey[] }
const editable = new WeakMap<readonly PathCommand[], readonly EditablePath[]>();
/** The base outline, then every shape key. */
function outlinesOf(node: PathNode): readonly (readonly EditablePath[])[] {
  return [node, ...(node.shapes ?? [])].map(({ commands }) => {
    let paths = editable.get(commands);
    if (!paths) editable.set(commands, paths = editablePaths(commands));
    return paths;
  });
}
function stored(node: PathNode, outlines: readonly (readonly EditablePath[])[]): Outlines {
  if (!node.shapes) return { commands: pathCommands(outlines[0]!) };
  const [commands, ...shapes] = outlineCommands(outlines);
  return { commands: commands!, shapes: node.shapes.map((shape, index) => ({ ...shape, commands: shapes[index]! })) };
}
const samePoint = (a: PointRef, b: PointRef): boolean => a.path === b.path && a.anchor === b.anchor;

/** Point selection and edits for one shape. The selection is view state; every edit is a document command. */
export class PathControls implements PointHandlers {
  private readonly options: PathControlsOptions;
  /** Anchors only; dragging a handle never selects it. */
  private selected: readonly PointRef[] = [];
  /** The shape key being edited, or null for the base. View state, like the point selection. */
  private shape: string | null = null;
  private shown: { readonly scene: SvgScene; readonly weighted: WeightedBindings; readonly shape: string; readonly view: ShapeView } | null = null;
  private nodeId: string | null = null;
  private gesture: { readonly node: PathNode; readonly refs: readonly PointRef[]; readonly toLocal: Affine; problem: string | null } | null = null;

  constructor(options: PathControlsOptions) { this.options = options; }

  /** The selected shape when its points can be edited. */
  private node(): PathNode | null {
    const doc = this.options.getDocument();
    if (!doc || doc.mode !== 'setup' || doc.animating || doc.selection.length !== 1 || !doc.canEditSelection()) return null;
    const node = doc.nodes.get(doc.selection[0]!);
    return node?.kind === 'path' ? node : null;
  }

  private world(doc: ArtworkDocument, id: string): Affine { return evaluateRigid(doc.scene, doc.rig, doc.bindings, 'setup').world(id); }

  /** Position of the edited outline: 0 is the base, then the shape keys in order. */
  private active(node: PathNode): number { return (node.shapes?.findIndex(shape => shape.id === this.shape) ?? -1) + 1; }
  private outline(node: PathNode): readonly EditablePath[] { return outlinesOf(node)[this.active(node)]!; }

  /** What the stage shows instead of the base while a shape key is edited. */
  display(): ShapeView | null {
    const doc = this.options.getDocument(), node = this.options.isActive() ? this.node() : null;
    if (!node || node.id !== this.nodeId || !this.active(node)) this.shape = null;
    if (!doc || !node || !this.shape) return this.shown = null;
    if (this.shown?.scene !== doc.scene || this.shown.weighted !== doc.weightedBindings || this.shown.shape !== this.shape) {
      this.shown = { scene: doc.scene, weighted: doc.weightedBindings, shape: this.shape, view: doc.showingShape(node.id, this.shape) };
    }
    return this.shown.view;
  }

  context(): PathEditing | null {
    const doc = this.options.getDocument(), node = this.node();
    if (!doc || !node) { this.selected = []; this.nodeId = null; return null; }
    const paths = this.outline(node);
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
    this.selected = this.outline(node).flatMap((path, p) => path.anchors.map((_, anchor) => ({ path: p, anchor, part: 'anchor' as const })));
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
      this.gesture = { node, refs, toLocal, problem: null };
      this.options.onGestureState(true);
      return true;
    } catch (error) { this.options.onError(error); return false; }
  }

  move(dx: number, dy: number, independent: boolean): void {
    const gesture = this.gesture, doc = this.options.getDocument();
    if (!gesture || !doc) return;
    const m = gesture.toLocal;
    try {
      const { node, refs } = gesture;
      const { commands, shapes } = dx || dy ? this.changed(node, paths => movePoints(paths, refs, m[0] * dx + m[2] * dy, m[1] * dx + m[3] * dy, independent)) : node;
      doc.previewPath(commands, shapes);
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
    const node = this.node();
    if (!node) return;
    const outlines = outlinesOf(node), curved = curvedSegments(outlines), place = matchingPosition(this.outline(node), curved, position);
    if (this.apply('Point added.', 'Add point', () => stored(node, outlines.map(paths => insertAnchor(paths, place, curved[place.path]![place.segment]))))) {
      this.selected = [{ path: position.path, anchor: position.segment + 1, part: 'anchor' }];
      this.options.onCommit();
    }
  }

  toggle(ref: PointRef): void {
    const node = this.node();
    if (node) this.setSmooth([ref], !isSmooth(this.outline(node)[ref.path]!.anchors[ref.anchor]!));
  }

  remove(): void {
    const refs = this.selected;
    if (!refs.length) { this.options.onMessage('Select points to delete them. Press V, then Delete, to delete the layer.'); return; }
    if (this.apply(refs.length > 1 ? `${refs.length} points deleted.` : 'Point deleted.', 'Delete points', node => stored(node, outlinesOf(node).map(paths => deleteAnchors(paths, refs))))) {
      this.selected = [];
      this.options.onCommit();
    }
  }

  private setSmooth(refs: readonly PointRef[], smooth: boolean): void {
    this.apply(smooth ? 'Smooth point.' : 'Corner point.', smooth ? 'Smooth points' : 'Corner points', node => this.changed(node, paths => setSmooth(paths, refs, smooth)));
  }

  /** Edits only the outline on show. Shape keys follow their base, so each keeps its difference from it. */
  private changed(node: PathNode, change: (paths: readonly EditablePath[]) => readonly EditablePath[]): Outlines {
    const outlines = outlinesOf(node), active = this.active(node), before = outlines[active]!, after = change(before);
    return stored(node, outlines.map((paths, index) => index === active ? after : active === 0 ? followBase(before, after, paths) : paths));
  }

  private apply(message: string, label: string, change: (node: PathNode) => Outlines): boolean {
    const node = this.node();
    return !!node && this.options.onCommand(message, doc => { const { commands, shapes } = change(node); return doc.setPath(node.id, commands, label, shapes); });
  }

  private showShape(id: string | null): void {
    if (!this.options.isActive()) { this.options.onActivate(); this.context(); }
    this.shape = id;
    this.options.onCommit();
    const name = this.shapeOf()?.name;
    this.options.onMessage(name ? `Editing shape key “${name}”. Drag its points; the base shape stays as it is.` : 'Editing the base shape. Its shape keys follow.');
  }
  private shapeOf(): ShapeKey | undefined { return this.node()?.shapes?.find(shape => shape.id === this.shape); }

  private addShape(): void {
    const node = this.node();
    if (!node) return;
    const shapes = node.shapes ?? [], names = new Set(shapes.map(shape => shape.name));
    let count = 1, number = 1;
    while (shapes.some(shape => shape.id === `s${count}`)) count++;
    while (names.has(`Shape ${number}`)) number++;
    const id = `s${count}`, outlines = outlinesOf(node), all = outlineCommands([...outlines, this.outline(node)]);
    const next = [...shapes, { id, name: `Shape ${number}` }].map((shape, index) => ({ id: shape.id, name: shape.name, commands: all[index + 1]! }));
    if (this.apply('Shape key added.', 'Add shape key', () => ({ commands: all[0]!, shapes: next }))) this.showShape(id);
  }

  private shapeKeys(node: PathNode): HTMLElement {
    const section = document.createElement('section'), heading = document.createElement('h3'), list = document.createElement('div');
    section.className = 'inspector-section shape-keys'; section.id = 'shape-keys'; heading.textContent = 'Shape keys';
    list.className = 'shape-key-list'; list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Outline to edit');
    const active = this.options.isActive(), shown = active ? this.active(node) : -1;
    const button = (label: string, className: string, run: () => void): HTMLButtonElement => {
      const item = document.createElement('button'); item.type = 'button'; item.className = className; item.textContent = label;
      item.addEventListener('click', run); return item;
    };
    const shapes = node.shapes ?? [];
    if (shapes.length) list.append(...[{ id: null, name: 'Base' }, ...shapes].map(({ id, name }, index) => {
      const item = button(name, 'quiet-button shape-key', () => this.showShape(id));
      item.dataset.shapeId = id ?? ''; item.setAttribute('aria-pressed', String(index === shown)); return item;
    }));
    const add = button('Add shape key', 'quiet-button', () => this.addShape()); add.id = 'add-shape'; add.disabled = shapes.length >= MAX_SHAPE_KEYS;
    const actions = document.createElement('div'); actions.className = 'binding-actions'; actions.append(add);
    const note = document.createElement('p'); note.className = 'selection-note';
    note.textContent = shapes.length ? 'Pick one, then move its points. Blend shape keys in Animate.' : 'Store another position for these points, such as a closed eye or a smile, and blend to it in Animate.';
    section.append(heading, note, list);
    const current = shapes[shown - 1];
    if (current) {
      const label = document.createElement('label'), input = document.createElement('input');
      label.className = 'edit-field'; label.textContent = 'Name'; input.type = 'text'; input.id = 'shape-name'; input.value = current.name; input.maxLength = 160;
      const rename = (name: string): void => { this.apply('Shape key renamed.', 'Rename shape key', ({ commands }) => ({ commands, shapes: shapes.map(shape => shape === current ? { ...shape, name } : shape) })); };
      input.addEventListener('change', () => { const name = input.value.trim(); if (name && name !== current.name) rename(name); else input.value = current.name; });
      input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); });
      label.append(input); section.append(label);
      const remove = button('Delete shape key', 'quiet-button', () => {
        this.apply(`Shape key “${current.name}” and its animation keys deleted.`, 'Delete shape key', ({ commands }) => ({ commands, shapes: shapes.filter(shape => shape !== current) }));
      });
      remove.id = 'delete-shape'; actions.append(remove);
    }
    section.append(actions);
    return section;
  }

  inspector(): readonly HTMLElement[] {
    const node = this.node();
    return node ? [this.points(node), this.shapeKeys(node)] : [];
  }

  private points(node: PathNode): HTMLElement {
    const section = document.createElement('section'), heading = document.createElement('h3');
    section.className = 'inspector-section path-points'; section.id = 'path-points'; heading.textContent = 'Points'; section.append(heading);
    const note = (text: string): void => { const p = document.createElement('p'); p.className = 'selection-note'; p.textContent = text; section.append(p); };
    const actions = document.createElement('div'); actions.className = 'binding-actions';
    const button = (id: string, label: string, enabled: boolean, run: () => void): void => {
      const item = document.createElement('button'); item.type = 'button'; item.id = id; item.className = 'quiet-button'; item.textContent = label;
      item.disabled = !enabled; item.addEventListener('click', run); actions.append(item);
    };
    const paths = this.outline(node), total = paths.reduce((sum, path) => sum + path.anchors.length, 0);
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
