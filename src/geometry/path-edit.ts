import type { PathCommand } from '../import/path.ts';
import { transformPoint, type Affine, type Point } from '../math/affine.ts';
import { ellipseArc, ellipsePoint, type ArcCommand } from './arc.ts';

/** A point on the outline. Handles are absolute positions; a missing one leaves that side straight unless the other end
 * of the segment has a handle. */
export interface PathAnchor extends Point {
  readonly in?: Point;
  readonly out?: Point;
}
export interface EditablePath {
  readonly anchors: readonly PathAnchor[];
  readonly closed: boolean;
}
export interface PointRef {
  readonly path: number;
  readonly anchor: number;
  readonly part: 'anchor' | 'in' | 'out';
}
/** A place on segment `segment`, which starts at the anchor with that index. */
export interface PathPosition {
  readonly path: number;
  readonly segment: number;
  readonly t: number;
  readonly distance: number;
}

const at = ({ x, y }: Point): Point => ({ x, y });
const mix = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const same = (a: Point, b: Point): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= 1e-9 * Math.max(1, Math.abs(a.x), Math.abs(a.y));
/** Drops handles that sit on their anchor; they bend nothing. */
function anchor(point: Point, before: Point | undefined, after: Point | undefined): PathAnchor {
  return { x: point.x, y: point.y, ...(before && !same(before, point) ? { in: at(before) } : {}), ...(after && !same(after, point) ? { out: at(after) } : {}) };
}

/** Cubic pieces of at most a quarter turn, as [first handle, second handle, end]; error is below 0.03% of the radius. */
function arcCubics(start: Point, command: ArcCommand): readonly (readonly [Point, Point, Point])[] {
  const end = { x: command.x, y: command.y }, arc = ellipseArc(start, command);
  if (!arc) return [[start, end, end]];
  const count = Math.max(1, Math.ceil(Math.abs(arc.sweep) / (Math.PI / 2) - 1e-9)), step = arc.sweep / count, reach = 4 / 3 * Math.tan(step / 4);
  const handle = (angle: number, length: number): Point => {
    const x = arc.rx * (Math.cos(angle) - length * Math.sin(angle)), y = arc.ry * (Math.sin(angle) + length * Math.cos(angle));
    return { x: arc.center.x + arc.cos * x - arc.sin * y, y: arc.center.y + arc.sin * x + arc.cos * y };
  };
  return Array.from({ length: count }, (_, i) => {
    const from = arc.first + step * i, to = from + step;
    return [handle(from, reach), handle(to, -reach), i === count - 1 ? end : ellipsePoint(arc, to)] as const;
  });
}

/** Anchors and handles of normalized commands. Quadratic curves convert exactly and arcs to close cubic curves. */
export function editablePaths(commands: readonly PathCommand[]): readonly EditablePath[] {
  const paths: EditablePath[] = [];
  let anchors: PathAnchor[] = [], start: Point | null = null;
  const finish = (closed: boolean): void => {
    if (!anchors.length) return;
    const first = anchors[0]!, last = anchors.at(-1)!;
    // Most closed outlines return to their first point before Z; that is one anchor, not two.
    if (closed && anchors.length > 1 && same(first, last)) { anchors.pop(); anchors[0] = anchor(first, last.in, first.out); }
    paths.push({ anchors, closed });
    anchors = [];
  };
  const curve = (first: Point, second: Point, end: Point): void => {
    const previous = anchors.at(-1)!;
    anchors[anchors.length - 1] = anchor(previous, previous.in, first);
    anchors.push(anchor(end, second, undefined));
  };
  for (const command of commands) {
    if (command.type === 'M') { finish(false); start = at(command); anchors = [start]; continue; }
    if (!start) throw new Error('A path must begin with moveto');
    if (command.type === 'Z') { finish(true); continue; }
    // SVG continues from the closed outline's start when drawing resumes after Z.
    if (!anchors.length) anchors = [start];
    const from = anchors.at(-1)!;
    if (command.type === 'L') anchors.push(at(command));
    else if (command.type === 'C') curve({ x: command.x1, y: command.y1 }, { x: command.x2, y: command.y2 }, command);
    else if (command.type === 'Q') {
      const control = { x: command.x1, y: command.y1 };
      curve(mix(from, control, 2 / 3), mix(command, control, 2 / 3), command);
    } else for (const [first, second, end] of arcCubics(from, command)) curve(first, second, end);
  }
  finish(false);
  return paths;
}

export function pathCommands(paths: readonly EditablePath[]): PathCommand[] {
  return paths.flatMap(({ anchors, closed }) => {
    const first = anchors[0]!, commands: PathCommand[] = [{ type: 'M', x: first.x, y: first.y }];
    const draw = (from: PathAnchor, to: PathAnchor): void => {
      const a = from.out ?? from, b = to.in ?? to;
      commands.push(from.out || to.in ? { type: 'C', x1: a.x, y1: a.y, x2: b.x, y2: b.y, x: to.x, y: to.y } : { type: 'L', x: to.x, y: to.y });
    };
    for (let i = 1; i < anchors.length; i++) draw(anchors[i - 1]!, anchors[i]!);
    if (closed) {
      const last = anchors.at(-1)!;
      if (last.out || first.in) draw(last, first);
      commands.push({ type: 'Z' });
    }
    return commands;
  });
}

export function transformPaths(paths: readonly EditablePath[], matrix: Affine): readonly EditablePath[] {
  return paths.map(path => ({ closed: path.closed, anchors: path.anchors.map(item => ({ ...transformPoint(matrix, item),
    ...(item.in ? { in: transformPoint(matrix, item.in) } : {}), ...(item.out ? { out: transformPoint(matrix, item.out) } : {}) })) }));
}

/** Both handles exist and point in opposite directions, so the outline passes through without a corner. */
export function isSmooth(item: PathAnchor): boolean {
  if (!item.in || !item.out) return false;
  const ax = item.in.x - item.x, ay = item.in.y - item.y, bx = item.out.x - item.x, by = item.out.y - item.y;
  const size = Math.hypot(ax, ay) * Math.hypot(bx, by);
  return ax * bx + ay * by < 0 && Math.abs(ax * by - ay * bx) <= 1e-3 * size;
}

function edit(paths: readonly EditablePath[], refs: readonly PointRef[], change: (item: PathAnchor, ref: PointRef, path: EditablePath) => PathAnchor): readonly EditablePath[] {
  return paths.map((path, p) => {
    const chosen = refs.filter(ref => ref.path === p);
    if (!chosen.length) return path;
    const anchors = [...path.anchors];
    for (const ref of chosen) anchors[ref.anchor] = change(anchors[ref.anchor]!, ref, path);
    return { ...path, anchors };
  });
}

/** Anchors carry their handles along. A handle of a smooth point turns the opposite one with it unless `independent`. */
export function movePoints(paths: readonly EditablePath[], refs: readonly PointRef[], dx: number, dy: number, independent = false): readonly EditablePath[] {
  const shift = (point: Point): Point => ({ x: point.x + dx, y: point.y + dy });
  return edit(paths, refs, (item, ref) => {
    if (ref.part === 'anchor') return { ...shift(item), ...(item.in ? { in: shift(item.in) } : {}), ...(item.out ? { out: shift(item.out) } : {}) };
    const moved = shift(item[ref.part] ?? item), other = ref.part === 'in' ? 'out' : 'in';
    let opposite = item[other];
    const reach = Math.hypot(moved.x - item.x, moved.y - item.y);
    if (!independent && opposite && isSmooth(item) && reach > 0) {
      const length = Math.hypot(opposite.x - item.x, opposite.y - item.y) / reach;
      opposite = { x: item.x - (moved.x - item.x) * length, y: item.y - (moved.y - item.y) * length };
    }
    return ref.part === 'in' ? anchor(item, moved, opposite) : anchor(item, opposite, moved);
  });
}

/** Corners lose their handles; smooth points get handles along the line between their neighbors. */
export function setSmooth(paths: readonly EditablePath[], refs: readonly PointRef[], smooth: boolean): readonly EditablePath[] {
  return edit(paths, refs, (item, ref, path) => {
    if (!smooth) return at(item);
    if (isSmooth(item)) return item;
    const count = path.anchors.length;
    const before = ref.anchor > 0 || path.closed ? path.anchors[(ref.anchor + count - 1) % count]! : undefined;
    const after = ref.anchor < count - 1 || path.closed ? path.anchors[(ref.anchor + 1) % count]! : undefined;
    const from = before ?? item, to = after ?? item, length = Math.hypot(to.x - from.x, to.y - from.y);
    if (!length) return item;
    const ux = (to.x - from.x) / length, uy = (to.y - from.y) / length;
    const handle = (neighbor: Point | undefined, side: number): Point | undefined => {
      if (!neighbor) return undefined;
      const reach = side * Math.hypot(neighbor.x - item.x, neighbor.y - item.y) / 3;
      return { x: item.x + ux * reach, y: item.y + uy * reach };
    };
    return anchor(item, handle(before, -1), handle(after, 1));
  });
}

/** Neighbors keep their handles and connect directly. Outlines left with fewer than two points disappear. */
export function deleteAnchors(paths: readonly EditablePath[], refs: readonly PointRef[]): readonly EditablePath[] {
  const left = paths.flatMap((path, p) => {
    const removed = new Set(refs.filter(ref => ref.path === p).map(ref => ref.anchor));
    if (!removed.size) return [path];
    const anchors = path.anchors.filter((_, index) => !removed.has(index));
    return anchors.length < 2 ? [] : [{ ...path, anchors }];
  });
  if (!left.some(path => path.anchors.length > 1)) throw new Error('A shape needs at least two points. Delete the layer instead.');
  return left;
}

function segments(path: EditablePath): number { return path.closed && path.anchors.length > 1 ? path.anchors.length : path.anchors.length - 1; }
function segment(path: EditablePath, index: number): readonly [PathAnchor, PathAnchor] {
  return [path.anchors[index]!, path.anchors[(index + 1) % path.anchors.length]!];
}

/** Add an anchor without changing the outline. */
export function insertAnchor(paths: readonly EditablePath[], { path: p, segment: index, t }: PathPosition): readonly EditablePath[] {
  return paths.map((path, i) => {
    if (i !== p) return path;
    const [from, to] = segment(path, index), anchors = [...path.anchors], next = (index + 1) % anchors.length;
    if (!from.out && !to.in) anchors.splice(index + 1, 0, mix(from, to, t));
    else {
      const a = from.out ?? from, b = to.in ?? to;
      const first = mix(from, a, t), middle = mix(a, b, t), last = mix(b, to, t);
      const before = mix(first, middle, t), after = mix(middle, last, t);
      anchors[index] = anchor(from, from.in, first);
      // On a one-segment loop both ends are the same anchor, so read back what was just written.
      anchors[next] = anchor(to, last, anchors[next]!.out);
      anchors.splice(index + 1, 0, anchor(mix(before, after, t), before, after));
    }
    return { ...path, anchors };
  });
}

function pointOn(from: PathAnchor, to: PathAnchor, t: number): Point {
  if (!from.out && !to.in) return mix(from, to, t);
  const a = from.out ?? from, b = to.in ?? to, u = 1 - t;
  return { x: u * u * u * from.x + 3 * u * u * t * a.x + 3 * u * t * t * b.x + t * t * t * to.x,
    y: u * u * u * from.y + 3 * u * u * t * a.y + 3 * u * t * t * b.y + t * t * t * to.y };
}

/** Closest place on the outline; positions are unaffected by an affine view of the same path. */
export function nearestOnPaths(paths: readonly EditablePath[], point: Point): PathPosition | null {
  let nearest: PathPosition | null = null;
  const STEPS = 24;
  for (const [p, path] of paths.entries()) for (let index = 0; index < segments(path); index++) {
    const [from, to] = segment(path, index);
    const distance = (t: number): number => { const { x, y } = pointOn(from, to, t); return Math.hypot(x - point.x, y - point.y); };
    let best = 0;
    for (let i = 1; i <= STEPS; i++) if (distance(i / STEPS) < distance(best)) best = i / STEPS;
    let low = Math.max(0, best - 1 / STEPS), high = Math.min(1, best + 1 / STEPS);
    for (let i = 0; i < 30; i++) {
      const a = low + (high - low) / 3, b = high - (high - low) / 3;
      if (distance(a) <= distance(b)) high = b; else low = a;
    }
    const t = (low + high) / 2, reach = distance(t);
    if (!nearest || reach < nearest.distance) nearest = { path: p, segment: index, t, distance: reach };
  }
  return nearest;
}
