import { containsPoint } from '../geometry/contours.ts';
import type { Point } from '../math/affine.ts';
import type { EvaluatedRigBone } from './authoring.ts';
import type { Influence } from './skinning.ts';

const STEPS = 20;
/** Artwork smaller than this share of the bones beside it moves as one piece. */
const DETAIL = 0.5;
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
  // A dot, eye or button is too small to bend: on a joint it would only be squashed.
  if (chosen.length > 1) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { x, y } of samples) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
    if (Math.hypot(right - left, bottom - top) < DETAIL * Math.min(...chosen.map(bone => Math.hypot(bone.end.x - bone.start.x, bone.end.y - bone.start.y)))) {
      const center = { x: (left + right) / 2, y: (top + bottom) / 2 };
      return new Set([chosen.reduce((best, bone) => segmentDistance(center, bone) < segmentDistance(center, best) ? bone : best).id]);
    }
  }
  return new Set(chosen.map(bone => bone.id));
}

/** Where skin runs from one limb straight onto another that shares only a distant ancestor (the crown of a ring, the
 * crotch of trousers), move the hand-over along the outline over a stretch as long as those limbs. Bending one of them
 * then stretches the skin between instead of folding it. Returns null when the ring has no such place. */
export function spreadLimbs(ring: readonly { readonly point: Point; readonly influences: readonly Influence[] }[], bones: readonly EvaluatedRigBone[]): readonly (readonly Influence[])[] | null {
  const n = ring.length, index = new Map(bones.map((bone, i) => [bone.id, i]));
  const ancestry = bones.map(bone => {
    const path: number[] = [];
    for (let at: number | undefined = index.get(bone.id); at !== undefined; at = bones[at]!.parentId === null ? undefined : index.get(bones[at]!.parentId!)) path.unshift(at);
    return path;
  });
  /** Everything hanging off the last bone two limbs share, on each limb's side; null for bones of one chain. */
  const split = (a: number, b: number): readonly [number, number] | null => {
    const p = ancestry[a]!, q = ancestry[b]!;
    let shared = 0;
    while (shared < p.length && shared < q.length && p[shared] === q[shared]) shared++;
    return shared < p.length && shared < q.length ? [p[shared]!, q[shared]!] : null;
  };
  const lengths = bones.map(bone => Math.hypot(bone.end.x - bone.start.x, bone.end.y - bone.start.y));
  const step = ring.map((sample, i) => { const next = ring[(i + 1) % n]!.point; return Math.hypot(next.x - sample.point.x, next.y - sample.point.y); });
  const result = ring.map(sample => sample.influences);
  const strongest = ring.map(sample => sample.influences.reduce((best, item) => item.weight > best.weight ? item : best).bone);
  let changed = false;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, a = strongest[i]!, b = strongest[j]!, sides = a === b ? null : split(a, b);
    if (!sides) continue;
    const on = (bone: number, top: number) => ancestry[bone]!.includes(top);
    const portions = (vertex: number) => {
      const first: Influence[] = [], second: Influence[] = [], other: Influence[] = [];
      let p = 0, q = 0;
      for (const item of result[vertex]!) {
        if (on(item.bone, sides[0])) { first.push(item); p += item.weight; } else if (on(item.bone, sides[1])) { second.push(item); q += item.weight; } else other.push(item);
      }
      return { first, second, other, p, q };
    };
    const reach = 0.75 * Math.min(lengths[a]!, lengths[b]!), at = [portions(i), portions(j)] as const;
    // Walk outward from the hand-over; each side only ever gains some of the other limb.
    for (const [start, direction, mine] of [[i, -1, 0], [j, 1, 1]] as const) {
      let along = step[i]! / 2;
      for (let k = start, count = 0; count < n / 2 && along < reach; count++) {
        const here = portions(k), mass = here.p + here.q, own = mine ? here.q : here.p;
        if (mass > 0) {
          const target = Math.min(own / mass, 0.5 + along / (2 * reach));
          if (target < own / mass - 1e-9) {
            const spread = (items: readonly Influence[], fallback: readonly Influence[], total: number): Influence[] => {
              const from = items.length ? items : fallback, sum = from.reduce((value, item) => value + item.weight, 0);
              return from.map(item => ({ bone: item.bone, weight: item.weight / sum * total }));
            };
            const first = mine ? 1 - target : target;
            result[k] = [...here.other, ...spread(here.first, at[0].first, mass * first), ...spread(here.second, at[1].second, mass * (1 - first))];
            changed = true;
          }
        }
        const next = (k + direction + n) % n;
        along += step[direction > 0 ? k : next]!;
        k = next;
      }
    }
  }
  return changed ? result : null;
}
