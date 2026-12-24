import {
  curvedSegments, editablePaths, matchingPosition, nearestOnPaths, outlineDirection, outlinePoint, type EditablePath, type PathPosition,
} from '../geometry/path-edit.ts';
import type { PathCommand } from '../import/path.ts';
import { inverse, transformPoint, type Affine, type Point } from '../math/affine.ts';
import type { PathNode } from '../scene/types.ts';
import type { WeightedBinding } from './weighted.ts';

/** Per part, ring and sample. */
type Samples<T> = readonly (readonly (readonly T[])[])[];
interface Placement {
  readonly commands: readonly PathCommand[];
  readonly world: Affine;
  readonly positions: Samples<PathPosition>;
  /** Artboard offsets per shape outline. */
  readonly offsets: WeakMap<readonly PathCommand[], Samples<Point>>;
  last: { readonly shapes: PathNode['shapes']; readonly weights: readonly number[]; readonly result: WeightedBinding } | null;
}
const placements = new WeakMap<WeightedBinding, Placement>();
function mapSamples<T>(binding: WeightedBinding, map: (point: Point, part: number, ring: number, vertex: number) => T): Samples<T> {
  return binding.parts.map((part, p) => part.contours.map((ring, r) => ring.map((sample, v) => map(sample.point, p, r, v))));
}

function shapeOffsets(binding: WeightedBinding, placement: Placement, base: readonly EditablePath[], shape: readonly EditablePath[]): Samples<Point> {
  const curved = curvedSegments([base, shape]), { world } = placement, toLocal = inverse(world);
  return mapSamples(binding, (point, p, r, v) => {
    const position = matchingPosition(base, curved, placement.positions[p]![r]![v]!);
    const bends = curved[position.path]![position.segment]!, from = outlinePoint(base, position, bends), to = outlinePoint(shape, position, bends);
    let x = to.x - from.x, y = to.y - from.y;
    if (binding.parts[p]!.layer === 'stroke') {
      // A stroke sample sits beside its line. Turning it with the line keeps the stroke's width.
      const a = outlineDirection(base, position), b = outlineDirection(shape, position), local = transformPoint(toLocal, point);
      if (a && b) {
        const cos = a.x * b.x + a.y * b.y, sin = a.x * b.y - a.y * b.x, sx = local.x - from.x, sy = local.y - from.y;
        x += cos * sx - sin * sy - sx; y += sin * sx + cos * sy - sy;
      }
    }
    return { x: world[0] * x + world[2] * y, y: world[1] * x + world[3] * y };
  });
}

/** The binding with its samples moved along with the shape keys. Weights, materials and detail stay those of the base.
 * `weights` follow `node.shapes`; `world` is the artwork's Setup placement, which the binding was sampled in. */
export function shapeWeighted(binding: WeightedBinding, node: PathNode, world: () => Affine, weights: readonly number[]): WeightedBinding {
  if (!weights.some(weight => weight)) return binding;
  let placement = placements.get(binding);
  if (!placement || placement.commands !== node.commands) {
    const matrix = world(), toLocal = inverse(matrix), base = editablePaths(node.commands);
    placement = { commands: node.commands, world: matrix, offsets: new WeakMap(), last: null,
      positions: mapSamples(binding, point => nearestOnPaths(base, transformPoint(toLocal, point))!) };
    placements.set(binding, placement);
  }
  const { last } = placement;
  if (last && last.shapes === node.shapes && last.weights.every((weight, index) => weight === weights[index])) return last.result;
  let base: readonly EditablePath[] | null = null;
  const active: { readonly offsets: Samples<Point>; readonly weight: number }[] = [];
  for (const [index, shape] of node.shapes!.entries()) if (weights[index]) {
    let offsets = placement.offsets.get(shape.commands);
    if (!offsets) placement.offsets.set(shape.commands, offsets = shapeOffsets(binding, placement, base ??= editablePaths(node.commands), editablePaths(shape.commands)));
    active.push({ offsets, weight: weights[index]! });
  }
  const result: WeightedBinding = { ...binding, unshaped: binding, parts: binding.parts.map((part, p) => ({ ...part,
    contours: part.contours.map((ring, r) => ring.map((sample, v) => {
      let { x, y } = sample.point;
      for (const { offsets, weight } of active) { const offset = offsets[p]![r]![v]!; x += weight * offset.x; y += weight * offset.y; }
      return { point: { x, y }, influences: sample.influences };
    })) })) };
  placement.last = { shapes: node.shapes, weights, result };
  return result;
}
