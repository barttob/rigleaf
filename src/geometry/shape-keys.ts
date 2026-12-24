import type { PathCommand } from '../import/path.ts';
import type { PathNode, ShapeKey } from '../scene/types.ts';

export const MAX_SHAPE_KEYS = 32;

/** Shape keys move the points of their base; they can neither add nor remove any. Arcs and quadratic curves have no
 * points to move one by one, so shapes with keys store lines and cubic curves only. */
export function shapesMatch(base: readonly PathCommand[], shapes: readonly ShapeKey[]): boolean {
  return !shapes.length || (base.every(command => command.type !== 'A' && command.type !== 'Q')
    && shapes.every(shape => shape.commands.length === base.length && shape.commands.every((command, index) => command.type === base[index]!.type)));
}

const lastBlends = new WeakMap<PathNode, { readonly weights: readonly number[]; readonly commands: readonly PathCommand[] }>();
/** The base outline moved toward each shape by its weight; the offsets add up. An unchanged mix returns the same array. */
export function blendShapes(node: PathNode, weights: readonly number[]): readonly PathCommand[] {
  const last = lastBlends.get(node);
  if (last && last.weights.every((weight, index) => weight === weights[index])) return last.commands;
  const active = node.shapes!.flatMap((shape, index) => weights[index] ? [{ commands: shape.commands, weight: weights[index]! }] : []);
  const commands = active.length === 0 ? node.commands : active.length === 1 && active[0]!.weight === 1 ? active[0]!.commands
    : node.commands.map((command, index): PathCommand => {
      const mix = (read: (command: PathCommand) => number): number => {
        const rest = read(command);
        return active.reduce((sum, shape) => sum + shape.weight * (read(shape.commands[index]!) - rest), rest);
      };
      if (command.type === 'Z') return command;
      const x = mix(item => (item as typeof command).x), y = mix(item => (item as typeof command).y);
      if (command.type !== 'C') return { ...command, x, y };
      type Curve = typeof command;
      return { type: 'C', x, y, x1: mix(item => (item as Curve).x1), y1: mix(item => (item as Curve).y1),
        x2: mix(item => (item as Curve).x2), y2: mix(item => (item as Curve).y2) };
    });
  lastBlends.set(node, { weights, commands });
  return commands;
}
