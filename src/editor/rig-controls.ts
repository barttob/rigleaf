import type { Affine } from '../math/affine.ts';
import { evaluatedLocal, evaluateRig, ikLimbOf, ikMixOf, rigDescendants, rigLocal } from '../rig/authoring.ts';
import type { RigBone, RigMode, RigSelection, RigState } from '../rig/authoring.ts';
import type { ArtworkDocument } from './document.ts';

export interface RigControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly isVisible: () => boolean;
  readonly onSelect: (selection: RigSelection | null) => void;
  readonly onMode: (mode: RigMode) => void;
  readonly onVisibility: () => void;
  /** `keyboard` asks for a placed bone instead of the drawing tool, which needs a pointer. */
  readonly onRoot: (keyboard: boolean) => void;
  readonly onCommand: (label: string, command: (doc: ArtworkDocument) => boolean) => void;
  readonly onPreview: () => void;
  readonly onCommit: (preserveInspector?: boolean) => void;
  readonly onError: (error: unknown) => void;
  /** Live capsule preview while an influence field is being typed or scrubbed; null clears it. */
  readonly onInfluencePreview?: (preview: { boneId: string; range: number; softness: number } | null) => void;
}

type BoneField = 'length' | 'x' | 'y' | 'rotation';
interface BoneFieldGesture {
  readonly document: ArtworkDocument;
  readonly id: string;
  readonly input: HTMLInputElement;
  readonly field: BoneField;
  readonly local: Affine;
  valid: boolean;
}

/** Status for a bone deletion, naming everything that goes with it. Call before deleting. */
export function boneDeletionNote(doc: ArtworkDocument, id: string): string {
  const use = doc.boneUse(id), name = doc.rig.bones.find(bone => bone.id === id)!.name;
  const layers = (count: number) => count === 1 ? '1 layer' : `${count} layers`;
  // With no bone left, weighted artwork detaches; otherwise the remaining bones take over its weights.
  const removed = new Set([id, ...rigDescendants(doc.rig, id)]);
  const freed = doc.rig.bones.filter(bone => bone.ik && removed.has(bone.ik.targetId) && !removed.has(bone.id)).map(bone => `“${bone.name}”`);
  const last = use.bones === doc.rig.bones.length, detached = use.rigid + (last ? use.weighted : 0);
  return `Deleted ${name}${use.bones > 1 ? ` and ${use.bones - 1} below it` : ''}${use.animated ? ' with its keys' : ''}.`
    + (freed.length ? ` IK removed from ${freed.join(', ')}.` : '')
    + (detached ? ` ${layers(detached)} detached.` : '')
    + (use.weighted && !last ? ` ${layers(use.weighted)} reweighted to other bones.` : '');
}

function element<T extends HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error('Missing workspace element: ' + id);
  return result as T;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}

function number(value: number): string { return String(Number(value.toFixed(5))); }
function rotation(local: Affine): number { return Math.atan2(local[1], local[0]) * 180 / Math.PI; }
/** How much IK, rather than the stored pose, decides this bone's rotation. */
function ikShare(rig: RigState, id: string): number {
  const limb = ikLimbOf(rig, id);
  return limb && (limb.id === id || limb.parentId === id) ? ikMixOf(rig, limb) : 0;
}
/** Bones moved entirely by IK show the solved rotation; blended ones the authored rotation being edited. */
function shownRotation(doc: ArtworkDocument, id: string): number {
  return rotation(doc.mode === 'pose' && ikShare(doc.rig, id) === 1 ? evaluatedLocal(doc.rig, id) : rigLocal(doc.rig, id, doc.mode));
}

/** Skeleton UI using the document's shared command and gesture history. */
export class RigControls {
  private readonly abort = new AbortController();
  private readonly options: RigControlsOptions;
  private inspectorAbort = new AbortController();
  private readonly tree = element('skeleton-tree');
  private readonly setup = element<HTMLButtonElement>('mode-setup');
  private readonly pose = element<HTMLButtonElement>('mode-pose');
  private readonly boneTool = element<HTMLButtonElement>('tool-bone');
  private readonly root = element<HTMLButtonElement>('new-root-bone');
  private readonly reset = element<HTMLButtonElement>('reset-pose');
  private readonly visibility = element<HTMLButtonElement>('toggle-skeleton');
  private readonly count = element('skeleton-count');
  private gesture: BoneFieldGesture | null = null;
  private inspectorRoot: HTMLElement | null = null;
  private inspectorDocument: ArtworkDocument | null = null;
  private inspectorSelection: RigSelection | null = null;
  private inspectorMode: RigMode = 'setup';
  private treeBones: readonly RigBone[] | null = null;
  private treeSelection: string | null = null;
  private treeMode: RigMode | null = null;
  private treeDocument: ArtworkDocument | null = null;

  constructor(options: RigControlsOptions) {
    this.options = options;
    const { signal } = this.abort;
    for (const [button, mode] of [[this.setup, 'setup'], [this.pose, 'pose']] as const) {
      button.addEventListener('click', () => {
        if (!this.options.getDocument() || button.disabled) return;
        this.finishGesture();
        this.options.onMode(mode);
      }, { signal });
    }
    this.root.addEventListener('click', event => {
      if (!this.structural()) return;
      this.finishGesture();
      const keyboard = event.detail === 0;
      this.options.onRoot(keyboard);
      if (keyboard) this.focusSelected();
    }, { signal });
    this.reset.addEventListener('click', () => {
      const doc = this.options.getDocument();
      if (!doc || doc.mode !== 'pose' || !doc.rig.bones.length) return;
      this.finishGesture();
      this.options.onCommand('Every bone is back in its rest pose.', current => current.resetPose());
    }, { signal });
    this.visibility.addEventListener('click', () => {
      if (!this.options.getDocument()) return;
      this.finishGesture();
      this.options.onVisibility();
    }, { signal });
    this.tree.addEventListener('click', event => {
      const item = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
      if (!item || !this.tree.contains(item)) return;
      this.select(item.dataset.boneId!);
    }, { signal });
    this.tree.addEventListener('keydown', event => this.treeKey(event), { signal });
    window.addEventListener('blur', () => this.finishGesture(), { signal });
    this.render();
  }

  render(): void {
    const doc = this.options.getDocument(), visible = this.options.isVisible();
    const setup = doc?.mode === 'setup';
    this.setup.disabled = !doc;
    this.pose.disabled = !doc;
    this.setup.setAttribute('aria-pressed', String(!doc || setup));
    this.pose.setAttribute('aria-pressed', String(doc?.mode === 'pose' && !doc.animating));
    this.boneTool.disabled = !doc || !setup || !visible;
    this.root.disabled = !doc || !setup || !visible;
    this.reset.disabled = !doc || setup || doc.animating || !doc.rig.bones.length;
    this.visibility.disabled = !doc;
    this.visibility.setAttribute('aria-pressed', String(visible));
    this.visibility.textContent = visible ? 'Hide skeleton' : 'Show skeleton';
    this.count.textContent = String(doc?.rig.bones.length ?? 0);
    this.tree.setAttribute('aria-disabled', String(!doc));
    if (this.treeDocument === doc && this.treeBones === (doc?.rig.bones ?? null)
      && this.treeSelection === (doc?.rigSelection?.id ?? null) && this.treeMode === (doc?.mode ?? null)) return;
    const focused = this.tree.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).closest<HTMLElement>('[role="treeitem"]')?.dataset.boneId : undefined;
    this.treeDocument = doc;
    this.treeBones = doc?.rig.bones ?? null;
    this.treeSelection = doc?.rigSelection?.id ?? null;
    this.treeMode = doc?.mode ?? null;
    this.tree.replaceChildren();
    if (!doc || !doc.rig.bones.length) {
      this.tree.append(make('p', 'sidebar-empty', !doc ? 'Import an SVG, then draw your first bone.'
        : doc.mode === 'pose' ? 'No bones yet. Switch to Setup, choose New root, and drag on the canvas.'
        : 'Choose New root, then drag on the canvas. Select a bone to draw its child.'));
      return;
    }
    const children = new Map<string | null, RigBone[]>();
    for (const bone of doc.rig.bones) {
      const siblings = children.get(bone.parentId);
      if (siblings) siblings.push(bone); else children.set(bone.parentId, [bone]);
    }
    const append = (parent: HTMLElement, parentId: string | null, depth: number): void => {
      for (const bone of children.get(parentId) ?? []) {
        const item = make('div', 'tree-item skeleton-item');
        item.setAttribute('role', 'treeitem');
        item.setAttribute('aria-label', bone.name);
        item.setAttribute('aria-level', String(depth + 1));
        item.setAttribute('aria-selected', String(doc.rigSelection?.id === bone.id));
        item.dataset.boneId = bone.id;
        item.tabIndex = doc.rigSelection?.id === bone.id ? 0 : -1;
        const row = make('div', 'tree-row');
        row.style.setProperty('--depth', String(depth));
        const icon = make('span', 'bone-tree-icon'); icon.setAttribute('aria-hidden', 'true');
        const label = make('span', 'tree-label', bone.name); label.title = bone.name;
        row.append(icon, label); item.append(row);
        if (children.has(bone.id)) {
          item.setAttribute('aria-expanded', 'true');
          const group = make('div'); group.setAttribute('role', 'group');
          append(group, bone.id, depth + 1); item.append(group);
        }
        parent.append(item);
      }
    };
    append(this.tree, null, 0);
    if (!this.tree.querySelector('[tabindex="0"]')) this.tree.querySelector<HTMLElement>('[role="treeitem"]')!.tabIndex = 0;
    if (focused) this.item(focused)?.focus();
  }

  inspector(): HTMLElement | null {
    const doc = this.options.getDocument(), selected = doc?.rigSelection;
    const bone = doc?.rig.bones.find(candidate => candidate.id === selected?.id);
    if (!doc || !selected || !bone) return null;
    if (this.gesture && this.inspectorDocument === doc && this.inspectorSelection?.id === selected.id
      && this.inspectorSelection.part === selected.part && this.inspectorMode === doc.mode) return this.inspectorRoot;
    this.inspectorAbort.abort(); this.inspectorAbort = new AbortController();
    this.inspectorDocument = doc; this.inspectorSelection = selected; this.inspectorMode = doc.mode;
    const container = make('div', 'bone-inspector'); this.inspectorRoot = container;
    const identity = make('section', 'inspector-section'), heading = make('div', 'selection-heading');
    const name = make('h3', '', bone.name); name.id = 'selection-name';
    heading.append(name, make('span', 'node-kind', 'Bone')); identity.append(heading);
    identity.append(make('p', 'selection-note', `${selected.part === 'joint' ? 'Joint' : selected.part === 'tip' ? 'Tip' : 'Bone'} selected · ${doc.mode === 'setup' ? 'Setup / rest' : 'Pose / local pose'}`));
    const hidden = !this.options.isVisible(), structural = doc.mode === 'setup' && !hidden;
    const nameLabel = make('label', 'edit-field', 'Bone name'), nameInput = make('input');
    nameInput.type = 'text'; nameInput.id = 'bone-name'; nameInput.value = bone.name; nameInput.disabled = !structural;
    nameInput.setAttribute('aria-label', 'Bone name'); nameLabel.append(nameInput); identity.append(nameLabel);
    const rename = () => {
      if (!this.structural() || nameInput.value === doc.rig.bones.find(candidate => candidate.id === bone.id)?.name) return;
      this.options.onCommand(`Bone renamed to “${nameInput.value.trim()}”.`, current => current.renameBone(bone.id, nameInput.value));
      nameInput.value = doc.rig.bones.find(candidate => candidate.id === bone.id)?.name ?? bone.name;
    };
    const { signal } = this.inspectorAbort;
    nameInput.addEventListener('change', rename, { signal });
    nameInput.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Enter') rename();
      else nameInput.value = doc.rig.bones.find(candidate => candidate.id === bone.id)?.name ?? bone.name;
      this.focusSelected();
    }, { signal });
    const local = rigLocal(doc.rig, bone.id, doc.mode);
    const displayedLength = doc.mode === 'setup' ? bone.length : bone.length * Math.hypot(local[0], local[1]);
    const structure = make('section', 'inspector-section'); structure.append(make('h3', '', 'Bone length / parent'));
    structure.append(this.field(bone.id, 'length', 'Length', displayedLength, hidden || doc.animating));
    if (doc.mode === 'pose') structure.append(make('p', 'selection-note', 'Length is measured in parent coordinates. Pose stretches the bone without changing its rest length.'));
    const parentLabel = make('label', 'edit-field', 'Parent'), parent = make('select');
    parent.id = 'bone-parent'; parent.setAttribute('aria-label', 'Bone parent'); parent.disabled = !structural;
    const rootOption = make('option', '', 'Root / no parent'); rootOption.value = ''; parent.append(rootOption);
    const descendants = rigDescendants(doc.rig, bone.id);
    for (const candidate of doc.rig.bones) {
      const self = candidate.id === bone.id, descendant = descendants.has(candidate.id);
      const option = make('option', '', candidate.name + (self ? ' (this bone)' : descendant ? ' (descendant — would create a cycle)' : ''));
      option.value = candidate.id; option.disabled = self || descendant; parent.append(option);
    }
    parent.value = bone.parentId ?? '';
    parent.addEventListener('change', () => {
      const owner = doc.rig.bones.find(candidate => candidate.id === parent.value);
      if (this.structural()) this.options.onCommand(owner ? `“${bone.name}” now follows “${owner.name}”.` : `“${bone.name}” is now a root bone.`,
        current => current.reparentBone(bone.id, parent.value || null));
    }, { signal });
    parentLabel.append(parent); structure.append(parentLabel, make('p', 'selection-note', 'A parent cannot be this bone or any of its descendants. Disabled choices would create a cycle.'));
    const child = make('button', 'quiet-button', 'Add child bone');
    child.id = 'add-child-bone'; child.type = 'button'; child.disabled = !structural;
    child.title = 'Continue the chain with a bone of the same length and direction';
    child.addEventListener('click', () => {
      if (!this.structural()) return;
      const { start, end } = evaluateRig(doc.rig, 'setup').find(candidate => candidate.id === bone.id)!;
      this.options.onCommand('Child bone added. Adjust its length and rotation in the Inspector.',
        current => current.createBone(bone.id, end, { x: 2 * end.x - start.x, y: 2 * end.y - start.y }));
      this.focusSelected();
    }, { signal }); structure.append(child);
    const remove = make('button', 'quiet-button bone-delete', 'Delete bone and descendants');
    remove.id = 'delete-bone'; remove.type = 'button'; remove.disabled = !structural;
    remove.addEventListener('click', () => {
      if (this.structural()) this.options.onCommand(boneDeletionNote(doc, bone.id), current => current.deleteBone(bone.id));
    }, { signal }); structure.append(remove);
    const placement = make('section', 'inspector-section');
    placement.append(make('h3', '', doc.mode === 'setup' ? 'Local rest transform' : 'Local pose transform'));
    const grid = make('div', 'edit-grid');
    grid.append(this.field(bone.id, 'x', 'Local X', local[4], hidden), this.field(bone.id, 'y', 'Local Y', local[5], hidden));
    const share = doc.mode === 'pose' ? ikShare(doc.rig, bone.id) : 0;
    placement.append(grid, this.field(bone.id, 'rotation', 'Local rotation (degrees)', shownRotation(doc, bone.id), hidden || share === 1));
    if (share > 0) placement.append(make('p', 'selection-note', share === 1 ? 'IK sets this rotation. Move the target instead.'
      : 'This is the rotation before IK is blended in.'));
    placement.append(make('p', 'selection-note', hidden ? 'Show the skeleton to edit its bones.'
      : 'Coordinates are relative to the parent bone. Enter / blur applies; Escape cancels.'));
    if (doc.mode === 'pose') placement.append(make('p', 'selection-note', 'Pose leaves the rest skeleton unchanged. Rigidly attached artwork follows its bone without bending.'));
    const ik = this.ikSection(doc, bone, structural);
    container.append(identity, structure, ...(ik ? [ik] : []), placement, this.influenceSection(doc, bone.id, structural));
    return container;
  }

  /** Two-bone IK, reachable from either bone of the limb and from its target. Null when the bone cannot use it. */
  private ikSection(doc: ArtworkDocument, bone: RigBone, structural: boolean): HTMLElement | null {
    const lower = ikLimbOf(doc.rig, bone.id);
    if (!lower && bone.parentId === null) return null;
    const { signal } = this.inspectorAbort, bones = new Map(doc.rig.bones.map(item => [item.id, item]));
    const section = make('section', 'inspector-section bone-ik'); section.id = 'bone-ik';
    section.append(make('h3', '', 'Inverse kinematics'));
    const button = (id: string, label: string, title: string, enabled: boolean, run: () => void): void => {
      const result = make('button', 'quiet-button', label);
      result.type = 'button'; result.id = id; result.title = title; result.disabled = !enabled;
      result.addEventListener('click', () => { if (this.structural()) run(); }, { signal });
      section.append(result);
    };
    if (!lower) {
      const upper = bones.get(bone.parentId!)!;
      section.append(make('p', 'selection-note', `Move the tip of “${bone.name}” and let “${upper.name}” bend to follow. Use it on a forearm or shin.`));
      button('ik-add', 'Add IK target', 'Add a target bone at this bone’s tip', structural, () => {
        const keyed = doc.clips.some(clip => clip.tracks.some(track => track.target === 'bone' && track.property === 'rotation'
          && (track.id === bone.id || track.id === upper.id)));
        this.options.onCommand('IK target added. Switch to Pose and drag the tip.'
          + (keyed ? ' Lower IK blend to let the existing rotation keys show through.' : ''), current => current.addIkTarget(bone.id));
      });
      return section;
    }
    const upper = bones.get(lower.parentId!)!, { targetId, bend } = lower.ik!;
    section.append(make('p', 'selection-note', `“${bones.get(targetId)!.name}” moves “${upper.name}” and “${lower.name}”.`));
    const choose = (id: string, label: string, options: readonly (readonly [string, string])[], value: string, enabled: boolean, run: (value: string) => void): void => {
      const wrapper = make('label', 'edit-field', label), select = make('select');
      select.id = id; select.setAttribute('aria-label', label); select.disabled = !enabled;
      for (const [key, text] of options) { const option = make('option', '', text); option.value = key; select.append(option); }
      select.value = value;
      select.addEventListener('change', () => run(select.value), { signal });
      wrapper.append(select); section.append(wrapper);
    };
    choose('ik-bend', 'Bend direction', [['1', 'Clockwise'], ['-1', 'Counterclockwise']], String(bend), this.options.isVisible() && !doc.animating,
      value => this.options.onCommand('Bend direction changed.', current => current.setIkBend(lower.id, value === '1' ? 1 : -1)));
    const blendLabel = make('label', 'edit-field', 'IK blend (%)'), blend = make('input');
    blend.type = 'number'; blend.id = 'ik-mix'; blend.min = '0'; blend.max = '100'; blend.step = 'any'; blend.dataset.scrubStep = '1';
    blend.value = String(Number(((lower.ik!.mix ?? 1) * 100).toFixed(2))); blend.disabled = !this.options.isVisible() || doc.animating;
    blend.title = '0% follows the bones’ own rotations, 100% follows the target';
    blend.addEventListener('change', () => {
      const value = blend.valueAsNumber;
      if (!(value >= 0 && value <= 100)) { this.options.onError(new Error('IK blend must be between 0 and 100%')); blend.value = String((lower.ik!.mix ?? 1) * 100); return; }
      this.options.onCommand('IK blend changed.', current => current.setIkMix(lower.id, value / 100));
    }, { signal });
    blendLabel.append(blend); section.append(blendLabel);
    if (doc.clips.some(clip => clip.tracks.some(track => track.property === 'ikMix' && track.id === lower.id))) {
      section.append(make('p', 'selection-note', 'Clips with IK blend keys use those instead.'));
    }
    const limb = rigDescendants(doc.rig, upper.id);
    choose('ik-target', 'Target', doc.rig.bones.filter(item => item.id !== upper.id && !limb.has(item.id)).map(item => [item.id, item.name] as const),
      targetId, structural, value => {
        if (this.structural()) this.options.onCommand(`“${bones.get(value)!.name}” now moves this limb.`, current => current.setIkTarget(lower.id, value));
        const select = section.querySelector<HTMLSelectElement>('#ik-target')!;
        if (select.isConnected) select.value = targetId; // Rejected.
      });
    const rest = evaluateRig(doc.rig, 'setup'), tip = rest.find(item => item.id === lower.id)!.end, goal = rest.find(item => item.id === targetId)!.start;
    const apart = Math.hypot(tip.x - goal.x, tip.y - goal.y) > 1e-6 * Math.max(1, Math.abs(tip.x), Math.abs(tip.y));
    button('ik-snap', 'Move target to tip', 'Line the target up with the limb as drawn in Setup', structural && apart,
      () => this.options.onCommand('Target moved to the limb’s tip.', current => current.moveIkTargetToTip(lower.id)));
    button('ik-remove', 'Remove IK', 'Pose these two bones by rotation again', structural,
      () => this.options.onCommand('IK removed. The target bone is still there; delete it if you no longer need it.', current => current.removeIk(lower.id)));
    if (apart) section.append(make('p', 'selection-note', 'The target is not on the limb’s tip in Setup, so the limb reaches for it in Pose even at rest.'));
    return section;
  }

  /** Range/softness of the bone's automatic-weighting reach; empty range = recommended automatic value. */
  private influenceSection(doc: ArtworkDocument, id: string, structural: boolean): HTMLElement {
    const { signal } = this.inspectorAbort;
    const section = make('section', 'inspector-section bone-influence'); section.id = 'bone-influence';
    section.append(make('h3', '', 'Influence'));
    const explicit = doc.rig.bones.find(bone => bone.id === id)?.influence;
    let automatic: { range: number; softness: number } | undefined;
    for (const binding of doc.weightedBindings.values()) for (const envelope of binding.automatic?.bones ?? []) {
      if (envelope.boneId === id && (!automatic || envelope.range > automatic.range)) automatic = envelope;
    }
    const field = (label: string, fieldId: string, value: string, placeholder: string, min: string, max: string, step: string): HTMLInputElement => {
      const wrapper = make('label', 'edit-field', label), input = make('input');
      input.type = 'number'; input.id = fieldId; input.value = value; input.placeholder = placeholder;
      input.min = min; if (max) input.max = max; input.step = 'any'; input.dataset.scrubStep = step; input.disabled = !structural;
      wrapper.append(input); grid.append(wrapper); return input;
    };
    const grid = make('div', 'edit-grid');
    const autoRange = automatic ? Number(automatic.range.toFixed(2)) : undefined;
    const range = field('Range', 'bone-influence-range', explicit ? String(Number(explicit.range.toFixed(4))) : '',
      autoRange === undefined ? 'Auto' : `Auto · ${autoRange}`, '0.5', '', '1');
    const softness = field('Softness (%)', 'bone-influence-softness', String(Number((((explicit ?? automatic)?.softness ?? 0.5) * 100).toFixed(2))),
      '', '0', '100', '1');
    const read = (input: HTMLInputElement): { range: number; softness: number } | null | undefined => {
      if (range.validity.badInput) return undefined;
      if (input === range && !range.value) return null;
      const r = range.value ? Number(range.value) : autoRange ?? NaN, soft = Number(softness.value) / 100;
      return Number.isFinite(r) && r > 0 && softness.value.trim() !== '' && Number.isFinite(soft) && soft >= 0 && soft <= 1 ? { range: r, softness: soft } : undefined;
    };
    const resetInfluence = () => {
      if (this.structural()) this.options.onCommand('Bone influence set to automatic.', current => current.setBoneInfluence(id, null));
    };
    for (const input of [range, softness]) {
      input.addEventListener('input', () => {
        const value = read(input);
        input.setAttribute('aria-invalid', String(value === undefined));
        this.options.onInfluencePreview?.(value ? { boneId: id, ...value } : null);
      }, { signal });
      input.addEventListener('change', () => {
        this.options.onInfluencePreview?.(null);
        const value = read(input);
        if (value === null) { resetInfluence(); return; }
        if (!value) { this.options.onError(new Error('Range must be positive and softness between 0 and 100%')); return; }
        if (this.structural()) this.options.onCommand('Bone influence updated; weighted artwork reweighted.', current => current.setBoneInfluence(id, value));
      }, { signal });
    }
    section.append(grid);
    const reset = make('button', 'quiet-button', 'Use automatic range'); reset.type = 'button'; reset.id = 'bone-influence-auto';
    reset.disabled = !structural || !explicit;
    reset.addEventListener('click', resetInfluence, { signal });
    section.append(reset, make('p', 'selection-note', doc.mode === 'pose' ? 'Switch to Setup to change influence range and softness.' : explicit
      ? 'Softness fades the pull toward the edge. Drag the capsule edge to resize it, or clear Range to restore automatic weighting. Hand-corrected weights are kept.'
      : 'Automatic: the bone reaches just past the artwork nearest to it. Type, scrub, or drag the dashed capsule edge to set an explicit range.'));
    return section;
  }

  finishGesture(cancel = false): void {
    const gesture = this.gesture;
    if (!gesture) return;
    this.gesture = null;
    try {
      if (cancel || !gesture.valid) gesture.document.cancelGesture(); else gesture.document.commitGesture();
      this.syncFields();
      this.options.onCommit(true);
      if (!cancel && !gesture.valid) this.options.onError(new Error(gesture.field === 'length'
        ? 'Bone length must be greater than zero. Previous length kept.' : 'Enter a number. Previous value kept.'));
    } catch (error) {
      gesture.document.cancelGesture(); this.syncFields(); this.options.onCommit(true); this.options.onError(error);
    }
  }

  destroy(): void {
    this.finishGesture(true);
    this.abort.abort(); this.inspectorAbort.abort();
    this.inspectorRoot = null;
  }

  private structural(): boolean {
    return this.options.getDocument()?.mode === 'setup' && this.options.isVisible();
  }

  private item(id: string): HTMLElement | undefined {
    return Array.from(this.tree.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(item => item.dataset.boneId === id);
  }

  /** Back to the selected bone's row, where arrows browse bones; on the stage they would move one. */
  private focusSelected(): void {
    const id = this.options.getDocument()?.rigSelection?.id, item = id === undefined ? undefined : this.item(id);
    item?.focus();
    if (document.activeElement !== item) document.getElementById('stage')?.focus();
  }

  private select(id: string): void {
    const doc = this.options.getDocument();
    if (!doc?.rig.bones.some(bone => bone.id === id)) return;
    this.finishGesture();
    this.options.onSelect({ id, part: 'bone' });
    this.item(id)?.focus();
  }

  private treeKey(event: KeyboardEvent): void {
    const current = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
    if (!current) return;
    const items = Array.from(this.tree.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    const index = items.indexOf(current);
    let target: HTMLElement | undefined;
    if (event.key === 'ArrowDown') target = items[Math.min(items.length - 1, index + 1)];
    else if (event.key === 'ArrowUp') target = items[Math.max(0, index - 1)];
    else if (event.key === 'Home') target = items[0];
    else if (event.key === 'End') target = items[items.length - 1];
    else if (event.key === 'ArrowRight') target = current.querySelector<HTMLElement>('[role="group"] > [role="treeitem"]') ?? current;
    else if (event.key === 'ArrowLeft') target = current.parentElement?.closest<HTMLElement>('[role="treeitem"]') ?? current;
    else if (event.key === 'Enter' || event.key === ' ') target = current;
    else return;
    event.preventDefault(); event.stopPropagation();
    if (target) this.select(target.dataset.boneId!);
  }

  private field(id: string, field: BoneField, label: string, value: number, disabled: boolean): HTMLElement {
    const wrapper = make('label', 'edit-field', label), input = make('input');
    input.type = 'number'; input.id = 'bone-' + field; input.value = number(value); input.step = '1'; input.disabled = disabled;
    input.setAttribute('aria-label', label);
    if (field === 'length') input.min = '0.00001';
    const { signal } = this.inspectorAbort;
    input.addEventListener('focus', () => this.beginField(id, input, field), { signal });
    input.addEventListener('input', () => {
      if (!this.gesture) this.beginField(id, input, field);
      this.previewField();
    }, { signal });
    input.addEventListener('blur', () => this.finishGesture(), { signal });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation(); this.finishGesture(event.key === 'Escape');
      document.getElementById('stage')?.focus();
    }, { signal });
    wrapper.append(input); return wrapper;
  }

  private beginField(id: string, input: HTMLInputElement, field: BoneField): void {
    const doc = this.options.getDocument();
    if (!doc || input.disabled || !this.options.isVisible()) return;
    this.finishGesture();
    try {
      doc.beginBoneGesture(id, field === 'length' ? 'Change bone length' : field === 'rotation' ? 'Rotate bone' : 'Move bone');
      this.gesture = { document: doc, id, input, field, local: rigLocal(doc.rig, id, doc.mode), valid: true };
    } catch (error) { this.options.onError(error); }
  }

  private previewField(): void {
    const gesture = this.gesture;
    if (!gesture) return;
    const { input, field, local } = gesture, value = input.valueAsNumber;
    gesture.valid = input.value.trim() !== '' && Number.isFinite(value) && (field !== 'length' || value > 0);
    input.setAttribute('aria-invalid', String(!gesture.valid));
    if (!gesture.valid) return;
    try {
      if (field === 'length') gesture.document.previewBone({ kind: 'length', length: value });
      else {
        let next: Affine;
        if (field === 'x') next = [local[0], local[1], local[2], local[3], value, local[5]];
        else if (field === 'y') next = [local[0], local[1], local[2], local[3], local[4], value];
        else {
          const delta = (value % 360) * Math.PI / 180 - Math.atan2(local[1], local[0]);
          const c = Math.cos(delta), s = Math.sin(delta);
          next = [c * local[0] - s * local[1], s * local[0] + c * local[1],
            c * local[2] - s * local[3], s * local[2] + c * local[3], local[4], local[5]];
        }
        gesture.document.previewBone({ kind: 'local', local: next });
      }
      this.options.onPreview();
    } catch (error) { this.finishGesture(true); this.options.onError(error); }
  }

  private syncFields(): void {
    const doc = this.options.getDocument(), selected = doc?.rigSelection;
    if (!doc || !selected || this.inspectorDocument !== doc || this.inspectorSelection?.id !== selected.id || !this.inspectorRoot) return;
    const bone = doc.rig.bones.find(candidate => candidate.id === selected.id);
    if (!bone) return;
    const local = rigLocal(doc.rig, bone.id, doc.mode);
    const displayedLength = doc.mode === 'setup' ? bone.length : bone.length * Math.hypot(local[0], local[1]);
    for (const [field, value] of [['length', displayedLength], ['x', local[4]], ['y', local[5]], ['rotation', shownRotation(doc, bone.id)]] as const) {
      const input = this.inspectorRoot.querySelector<HTMLInputElement>('#bone-' + field);
      if (input) { input.value = number(value); input.removeAttribute('aria-invalid'); }
    }
  }
}
