import { containsPoint } from '../geometry/contours.ts';
import type { Point } from '../math/affine.ts';
import type { EvaluatedRigBone } from './authoring.ts';

const STEPS = 20;
function segmentDistance(point: Point, bone: EvaluatedRigBone): number {
  const dx = bone.end.x - bone.start.x, dy = bone.end.y - bone.start.y, length2 = dx * dx + dy * dy;
  const t = length2 ? Math.max(0, Math.min(1, ((point.x - bone.start.x) * dx + (point.y - bone.start.y) * dy) / length2)) : 0;
  return Math.hypot(point.x - bone.start.x - t * dx, point.y - bone.start.y - t * dy);
}

/** Bones of the limb an artwork follows, so a neighbouring limb never drags it along. Bones that run inside the
 * artwork form chains by parentage; the chain with the most length inside wins, and another chain joins it only for
 * artwork the first leaves uncovered (both legs of one pair of trousers). Artwork no bone runs through uses the chain
 * nearest to most of it. */
export function limbBones(outlines: readonly (readonly Point[])[], bones: readonly EvaluatedRigBone[]): ReadonlySet<string> {
  const all = new Set(bones.map(bone => bone.id));
  if (bones.length < 2) return all;
  const samples = outlines.flat(), byId = new Map(bones.map(bone => [bone.id, bone]));
  const fraction = new Map<string, number>(), score = new Map<string, number>();
  for (const bone of bones) {
    let inside = 0;
    for (let i = 0; i <= STEPS; i++) {
      const t = i / STEPS, point = { x: bone.start.x + t * (bone.end.x - bone.start.x), y: bone.start.y + t * (bone.end.y - bone.start.y) };
      if (outlines.some(outline => containsPoint(outline, point))) inside++;
    }
    if (!inside) continue;
    fraction.set(bone.id, inside / (STEPS + 1));
    score.set(bone.id, inside / (STEPS + 1) * Math.hypot(bone.end.x - bone.start.x, bone.end.y - bone.start.y));
  }
  if (!score.size) for (const sample of samples) {
    let nearest = bones[0]!, distance = Infinity;
    for (const bone of bones) { const next = segmentDistance(sample, bone); if (next < distance) { nearest = bone; distance = next; } }
    score.set(nearest.id, (score.get(nearest.id) ?? 0) + 1);
    fraction.set(nearest.id, 1);
  }
  const chainOf = (id: string): string => {
    let top = id;
    for (let parent = byId.get(top)!.parentId; parent !== null && score.has(parent); parent = byId.get(top)!.parentId) top = parent;
    return top;
  };
  const chains = new Map<string, { ids: string[]; score: number }>();
  for (const [id, value] of score) {
    const top = chainOf(id), chain = chains.get(top) ?? { ids: [], score: 0 };
    chain.ids.push(id); chain.score += value; chains.set(top, chain);
  }
  const limbs = [...chains.values()].map(({ ids, score: total }) => {
    // A bone that merely starts or ends in the artwork is not part of the limb, unless the limb continues past it.
    const most = Math.max(...ids.map(id => fraction.get(id)!)), kept = new Set(ids.filter(id => fraction.get(id)! >= most / 2)), members = new Set(kept);
    for (const id of kept) {
      const between: string[] = [];
      for (let parent = byId.get(id)!.parentId; parent !== null && score.has(parent); parent = byId.get(parent)!.parentId) {
        if (kept.has(parent)) { for (const gap of between) members.add(gap); break; }
        between.push(parent);
      }
    }
    return { bones: [...members].map(id => byId.get(id)!), score: total, most };
  }).sort((a, b) => b.score - a.score);
  const chosen = [...limbs[0]!.bones];
  const distances = samples.map(sample => Math.min(...chosen.map(bone => segmentDistance(sample, bone))));
  const reach = 3 * [...distances].sort((a, b) => a - b)[Math.floor(distances.length / 4)]!;
  for (const limb of limbs.slice(1)) {
    if (limb.most < 0.5) continue; // Only crosses the artwork.
    let uncovered = 0;
    const next = samples.map((sample, index) => {
      const distance = Math.min(...limb.bones.map(bone => segmentDistance(sample, bone)));
      if (distances[index]! > reach && distance < distances[index]! / 2) uncovered++;
      return distance;
    });
    // Chains that fit equally well cannot be told apart, so both stay.
    if (uncovered < samples.length * 0.05 && limb.score < limbs[0]!.score * 0.95) continue;
    chosen.push(...limb.bones);
    next.forEach((distance, index) => { distances[index] = Math.min(distances[index]!, distance); });
  }
  return new Set(chosen.map(bone => bone.id));
}
