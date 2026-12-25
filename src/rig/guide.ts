import { transformPoint } from '../math/affine.ts';
import type { Point } from '../math/affine.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';

export const MAX_RIG_GUIDE_BYTES = 262_144;
export const MAX_RIG_GUIDE_BONES = 256;
export interface GuideBone {
  readonly name: string;
  readonly parent: string | null;
  readonly start: Point;
  readonly end: Point;
  readonly nodeId: string | null;
}
export interface RigGuide {
  readonly character: string;
  readonly bones: readonly GuideBone[];
  readonly notes: string;
}
export interface RigGuideReport {
  readonly bones: number;
  readonly rigidTargets: number;
  readonly skeletonOnly: number;
  readonly notes: string;
}

function object(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== fields.length || fields.some(key => !Object.hasOwn(record, key))
    || Object.keys(record).some(key => !fields.includes(key))) throw new Error(`${label} has missing or unknown fields`);
  return record;
}
function text(value: unknown, label: string, limit = 256): string {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) throw new Error(`${label} must be nonempty text of at most ${limit} characters`);
  return value;
}
function number(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e9) throw new Error(`${label} must be finite and within ±1000000000`);
  return value;
}
function point(value: unknown, label: string): Point {
  if (!Array.isArray(value) || value.length !== 2) throw new Error(`${label} must contain exactly two coordinates`);
  return { x: number(value[0], label), y: number(value[1], label) };
}

/** Parse untrusted JSON without publishing state. Coordinates are absolute SVG-user endpoints,
 * already accounting for nested artwork transforms; only the normalized root is applied here. */
export function readRigGuide(source: string, scene: SvgScene): RigGuide {
  if (source.length > MAX_RIG_GUIDE_BYTES || new TextEncoder().encode(source).length > MAX_RIG_GUIDE_BYTES) {
    throw new Error('Rig guide exceeds the 256 KiB read limit');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { throw new Error('Rig guide must be valid JSON'); }
  const guide = object(parsed, ['format', 'version', 'character', 'coordinate_system', 'viewBox', 'bones', 'notes'], 'Rig guide');
  if (guide.format !== 'rigleaf-rig-guide' || guide.version !== 1) throw new Error('Unsupported rig guide format or version; expected rigleaf-rig-guide version 1');
  if (guide.coordinate_system !== 'svg-user') throw new Error('Rig guide coordinates must be svg-user');
  const character = text(guide.character, 'Guide character');
  const box = guide.viewBox, expected = [scene.viewBox.minX, scene.viewBox.minY, scene.viewBox.width, scene.viewBox.height];
  if (!Array.isArray(box) || box.length !== 4 || box.some((value, index) => number(value, 'Guide viewBox') !== expected[index])) {
    throw new Error('Rig guide viewBox does not match the active artwork');
  }
  if (typeof guide.notes !== 'string' || guide.notes.length > 16_000) throw new Error('Guide notes must be text of at most 16000 characters');
  if (!Array.isArray(guide.bones) || guide.bones.length === 0 || guide.bones.length > MAX_RIG_GUIDE_BONES) {
    throw new Error(`Rig guide must contain 1–${MAX_RIG_GUIDE_BONES} bones`);
  }
  const sources = new Map<string, SceneNode[]>();
  const visit = (node: SceneNode): void => {
    if (node.sourceId !== null) {
      const entries = sources.get(node.sourceId);
      if (entries) entries.push(node); else sources.set(node.sourceId, [node]);
    }
    if (node.kind === 'group') for (const child of node.children) visit(child);
  };
  visit(scene.root);
  const characters = sources.get(character + '-artwork');
  if (characters?.length !== 1 || characters[0]!.kind !== 'group') throw new Error('Guide character source ID does not uniquely match the active artwork');
  const members = new Set<string>();
  const collect = (node: SceneNode): void => {
    members.add(node.id);
    if (node.kind === 'group') for (const child of node.children) collect(child);
  };
  collect(characters[0]!);
  const byName = new Map<string, GuideBone>(), targets = new Set<string>();
  for (const value of guide.bones) {
    const bone = object(value, ['name', 'parent', 'start', 'end', 'target'], 'Guide bone');
    const name = text(bone.name, 'Bone name');
    if (byName.has(name)) throw new Error(`Duplicate guide bone name: ${name}`);
    const parent = bone.parent === null ? null : text(bone.parent, 'Bone parent');
    const start = transformPoint(scene.root.transform, point(bone.start, 'Bone start'));
    const end = transformPoint(scene.root.transform, point(bone.end, 'Bone end'));
    number(start.x, 'Mapped bone start'); number(start.y, 'Mapped bone start');
    number(end.x, 'Mapped bone end'); number(end.y, 'Mapped bone end');
    if (Math.hypot(end.x - start.x, end.y - start.y) <= 1e-9) throw new Error(`Guide bone must have nonzero length: ${name}`);
    let nodeId: string | null = null;
    if (bone.target !== null) {
      const target = text(bone.target, 'Rigid target source ID'), matches = sources.get(target);
      if (targets.has(target)) throw new Error(`Duplicate rigid target: ${target}`);
      if (matches?.length !== 1 || !members.has(matches[0]!.id) || matches[0]!.id === scene.root.id) {
        throw new Error(`Rigid target source ID must resolve uniquely within the character: ${target}`);
      }
      targets.add(target); nodeId = matches[0]!.id;
    }
    byName.set(name, Object.freeze({ name, parent, start: Object.freeze(start), end: Object.freeze(end), nodeId }));
  }
  const ordered: GuideBone[] = [], active = new Set<string>(), done = new Set<string>();
  const order = (bone: GuideBone): void => {
    if (done.has(bone.name)) return;
    if (active.has(bone.name)) throw new Error(`Guide bone hierarchy contains a cycle: ${bone.name}`);
    active.add(bone.name);
    if (bone.parent !== null) {
      const parent = byName.get(bone.parent);
      if (!parent) throw new Error(`Missing guide bone parent: ${bone.parent}`);
      order(parent);
    }
    active.delete(bone.name); done.add(bone.name); ordered.push(bone);
  };
  for (const bone of byName.values()) order(bone);
  return Object.freeze({ character, bones: Object.freeze(ordered), notes: guide.notes });
}
