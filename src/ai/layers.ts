import { pathGeometryBounds } from '../geometry/material-gradient.ts';
import { inverse, multiply, transformPoint } from '../math/affine.ts';
import type { Affine, Point } from '../math/affine.ts';
import type { ProjectArtboard } from '../project/types.ts';
import { evaluateRig } from '../rig/authoring.ts';
import type { RigState } from '../rig/authoring.ts';
import { evaluateRigid } from '../rig/binding.ts';
import type { RigidBinding, RigidEvaluation } from '../rig/binding.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';

export interface Bounds { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function round(value: number, digits = 1): number { return Number(value.toFixed(digits)); }

/** Every recipe mistake found in one pass, so a recipe can be corrected in one go. */
export class RecipeError extends Error {
  constructor(problems: readonly string[]) { super(problems.join('\n')); }
}

// Recipe reading: small checked accessors whose messages name the offending field.
export function record(value: unknown, at: string, allowed: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${at}: expected an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${at}: unknown field "${key}"; allowed: ${allowed.join(', ')}`);
  return value as Record<string, unknown>;
}
export function list(value: unknown, at: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${at}: expected an array`);
  return value;
}
export function text(value: unknown, at: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${at}: expected nonempty text`);
  return value;
}
export function number(value: unknown, at: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${at}: expected a finite number`);
  return value;
}
export function pair(value: unknown, at: string): Point {
  const values = list(value, at);
  if (values.length !== 2) throw new Error(`${at}: expected [x, y]`);
  return { x: number(values[0], `${at}[0]`), y: number(values[1], `${at}[1]`) };
}

/** Looks up artwork and bones by the names a recipe uses, in SVG drawing coordinates.
 * Those coordinates are the ones inside the root element, so viewBox scaling never reaches a recipe. */
export class SceneMap {
  readonly nodes = new Map<string, SceneNode>();
  readonly parents = new Map<string, string | null>();
  readonly worlds: RigidEvaluation;
  /** SVG drawing coordinates → artboard coordinates. */
  readonly root: Affine;
  private readonly sources = new Map<string, string[]>();
  private readonly toDrawing: Affine;
  private readonly rig: RigState;

  constructor(scene: SvgScene, rig: RigState, bindings: readonly RigidBinding[]) {
    const visit = (node: SceneNode, parent: string | null): void => {
      this.nodes.set(node.id, node);
      this.parents.set(node.id, parent);
      if (node.sourceId) this.sources.set(node.sourceId, [...this.sources.get(node.sourceId) ?? [], node.id]);
      if (node.kind === 'group') for (const child of node.children) visit(child, node.id);
    };
    visit(scene.root, null);
    this.rig = rig;
    this.root = scene.root.transform;
    this.toDrawing = inverse(this.root);
    this.worlds = evaluateRigid(scene, rig, new Map(bindings.map(binding => [binding.nodeId, binding])), 'setup');
  }
  /** The name to write in a recipe: the SVG id when it is unique, otherwise the editor's own id. */
  ref(id: string): string {
    const source = this.nodes.get(id)!.sourceId;
    return source && this.matches(source).length === 1 ? source : id;
  }
  private matches(ref: string): readonly string[] {
    return [...new Set([...this.sources.get(ref) ?? [], ...(this.nodes.has(ref) ? [ref] : [])])];
  }
  layer(ref: string): SceneNode {
    const found = this.matches(ref);
    if (!found.length) throw new Error(`Unknown layer "${ref}". Use a name printed by "inspect".`);
    if (found.length > 1) throw new Error(`Layer "${ref}" is ambiguous; use one of ${found.map(id => id === ref ? `the parent group of "${id}"` : id).join(', ')}`);
    return this.nodes.get(found[0]!)!;
  }
  bone(ref: string): string {
    const named = this.rig.bones.filter(bone => bone.name === ref), found = named.length ? named : this.rig.bones.filter(bone => bone.id === ref);
    if (!found.length) throw new Error(`Unknown bone "${ref}". Bones: ${this.rig.bones.map(bone => bone.name).join(', ') || 'none'}`);
    if (found.length > 1) throw new Error(`Several bones are named "${ref}"; use one of ${found.map(bone => bone.id).join(', ')}`);
    return found[0]!.id;
  }
  leaves(node: SceneNode): readonly SceneNode[] {
    return node.kind === 'path' ? [node] : node.children.flatMap(child => this.leaves(child));
  }
  visible(id: string): boolean {
    for (let at: string | null = id; at !== null; at = this.parents.get(at)!) if (!this.nodes.get(at)!.visible) return false;
    return true;
  }
  /** Rest box in drawing coordinates; null for artwork without geometry. */
  bounds(node: SceneNode): Bounds | null {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const leaf of this.leaves(node)) if (leaf.kind === 'path') {
      const box = pathGeometryBounds(leaf.commands), matrix = multiply(this.toDrawing, this.worlds.world(leaf.id));
      if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) continue;
      for (const x of [box.x, box.x + box.width]) for (const y of [box.y, box.y + box.height]) {
        const p = transformPoint(matrix, { x, y });
        left = Math.min(left, p.x); right = Math.max(right, p.x); top = Math.min(top, p.y); bottom = Math.max(bottom, p.y);
      }
    }
    return left <= right ? { x: left, y: top, width: right - left, height: bottom - top } : null;
  }
  toArtboard(point: Point): Point { return transformPoint(this.root, point); }
  fromArtboard(point: Point): Point { return transformPoint(this.toDrawing, point); }
}

/** Plain-text inventory of an artboard: everything a recipe can refer to, with coordinates. */
export function describeArtboard(board: ProjectArtboard): string {
  const { scene, rig, bindings, weightedBindings, clips } = board.document;
  const map = new SceneMap(scene, rig, bindings), names = new Map(rig.bones.map(bone => [bone.id, bone.name]));
  const show = (p: Point): string => { const at = map.fromArtboard(p); return `[${round(at.x)}, ${round(at.y)}]`; };
  const { minX, minY, width, height } = scene.viewBox;
  const lines = [`Artboard "${board.name}"`, `Drawing area: x ${minX} to ${minX + width}, y ${minY} to ${minY + height} (y grows downward)`, '',
    'Layers, back to front: name | box as x y width height | notes'];
  const visit = (node: SceneNode, depth: number): void => {
    const box = map.bounds(node), ref = map.ref(node.id), notes: string[] = [node.kind];
    if (node.kind === 'path') {
      if (node.paint.fill) notes.push(`fill ${node.paint.fill}`);
      if (node.paint.stroke) notes.push(`stroke ${node.paint.stroke}`);
      if (node.paint.stroke && node.paint.dashArray.length) notes.push('dashed: cannot bend');
    }
    if (node.name !== ref) notes.push(`label "${node.name}"`);
    if (node.clipPath) notes.push('clipped: cannot bend');
    if (!node.visible) notes.push('hidden');
    if (node.opacity !== 1) notes.push(`opacity ${node.opacity}`);
    const rigid = bindings.find(binding => binding.nodeId === node.id), weighted = weightedBindings.find(binding => binding.nodeId === node.id);
    if (rigid) notes.push(`attached to ${names.get(rigid.boneId)}`);
    if (weighted) {
      const used = new Set(weighted.parts.flatMap(part => part.contours.flat().flatMap(sample => sample.influences.map(item => weighted.boneIds[item.bone]!))));
      notes.push(`bends with ${[...used].map(id => names.get(id)).join(', ')}`);
    }
    lines.push(`${'  '.repeat(depth)}${ref} | ${box ? [box.x, box.y, box.width, box.height].map(value => round(value)).join(' ') : 'empty'} | ${notes.join('; ')}`);
    if (node.kind === 'group') for (const child of node.children) visit(child, depth + 1);
  };
  for (const child of scene.root.children) visit(child, 0);
  lines.push('', rig.bones.length ? 'Bones: name | parent | start -> end | notes' : 'Bones: none');
  const bones = evaluateRig(rig, 'setup'), worlds = new Map(bones.map(bone => [bone.id, bone.world]));
  for (const bone of bones) {
    const notes: string[] = [], ik = rig.bones.find(item => item.id === bone.id)!.ik;
    if (ik) {
      // The stored side is relative to the upper bone; a mirrored one looks reversed on screen.
      const upper = worlds.get(bone.parentId!)!, mirrored = upper[0] * upper[3] - upper[1] * upper[2] < 0;
      notes.push(`IK: this bone and ${names.get(bone.parentId!)} reach for ${names.get(ik.targetId)}, bending ${(ik.bend === 1) === mirrored ? 'counterclockwise' : 'clockwise'}, blend ${ik.mix ?? 1}`);
    }
    for (const limb of rig.bones) if (limb.ik?.targetId === bone.id) notes.push(`IK target of ${limb.name}`);
    lines.push(`${bone.name} | ${bone.parentId === null ? '-' : names.get(bone.parentId)} | ${show(bone.start)} -> ${show(bone.end)}${notes.length ? ` | ${notes.join('; ')}` : ''}`);
  }
  lines.push('', clips.length ? 'Clips:' : 'Clips: none');
  for (const clip of clips) lines.push(`${clip.name} | ${clip.duration} s | ${clip.tracks.length} tracks${clip.events?.length ? ` | events ${clip.events.map(event => `${event.name}@${event.time}`).join(', ')}` : ''}`);
  return lines.join('\n');
}
