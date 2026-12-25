import { drawOrder, type AnimationPreview } from '../animation/preview.ts';
import { gradientTrianglePaths, pathGeometryBounds } from '../geometry/material-gradient.ts';
import { smoothPath } from '../geometry/svg.ts';
import { pathData } from '../import/path.ts';
import { IDENTITY, inverse, multiply, transformPoint, type Affine, type Point } from '../math/affine.ts';
import type { EvaluatedWeightedPart } from '../rig/weighted.ts';
import type { RuntimeArtboard, RuntimeClipPath, RuntimeLinearGradient, RuntimeNode, RuntimePath, RuntimeWeightedBinding } from '../runtime/asset.ts';
import type { PaintStyle } from '../scene/types.ts';
import { pointerTarget } from './pointer.ts';

type Context = CanvasRenderingContext2D;
type Bounds = { x: number; y: number; width: number; height: number };
type Stop = { readonly offset: number; readonly color: string; readonly opacity: number };
interface Index {
  readonly clipPaths: ReadonlyMap<string, RuntimeClipPath>;
  readonly gradients: ReadonlyMap<string, RuntimeLinearGradient>;
  readonly weighted: ReadonlyMap<string, RuntimeWeightedBinding>;
  readonly rest: ReadonlyMap<string, readonly (readonly (readonly Point[])[])[]>;
}
const indexes = new WeakMap<RuntimeArtboard, Index>();
const paths = new WeakMap<RuntimePath['commands'], Path2D>();

function index(board: RuntimeArtboard): Index {
  let cached = indexes.get(board);
  if (!cached) {
    cached = {
      clipPaths: new Map(board.scene.clipPaths.map(c => [c.id, c])),
      gradients: new Map(board.scene.linearGradients.map(g => [g.id, g])),
      weighted: new Map(board.weightedBindings.map(b => [b.nodeId, b])),
      rest: new Map(board.weightedBindings.map(b => [b.nodeId, b.parts.map(part => part.contours.map(ring => ring.map(s => s.point)))])),
    };
    indexes.set(board, cached);
  }
  return cached;
}
function commandsPath(commands: RuntimePath['commands']): Path2D {
  let path = paths.get(commands);
  if (!path) { path = new Path2D(pathData(commands)); paths.set(commands, path); }
  return path;
}
/** Artwork that did not move keeps its evaluated parts, so its outline is built once. */
const outlines = new WeakMap<EvaluatedWeightedPart, Path2D>();
function matrix(m: Affine): DOMMatrix2DInit { return { a: m[0], b: m[1], c: m[2], d: m[3], e: m[4], f: m[5] }; }
function setTransform(ctx: Context, m: Affine): void { ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]); }
function tryInverse(m: Affine): Affine | null {
  try { return inverse(m); } catch { return null; }
}

/** Draws evaluated runtime frames into a 2D canvas. Owns only scratch canvases. */
export class CanvasRenderer {
  private readonly ctx: Context;
  private readonly layers: HTMLCanvasElement[] = [];
  private readonly scratch: HTMLCanvasElement;
  private readonly parser: Context;
  private readonly colors = new Map<string, readonly [number, number, number, number]>();
  private board: RuntimeArtboard | null = null;
  private frame: AnimationPreview | null = null;

  private readonly canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is unavailable in this browser');
    this.ctx = ctx;
    this.scratch = canvas.ownerDocument.createElement('canvas');
    this.parser = this.scratch.getContext('2d')!;
  }

  /** `view` maps artboard units to device pixels. `background` null keeps transparency. */
  render(board: RuntimeArtboard, frame: AnimationPreview, view: Affine, background: string | null): void {
    this.board = board; this.frame = frame;
    const ctx = this.ctx;
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      if (background !== null) { ctx.fillStyle = background; ctx.fillRect(0, 0, this.canvas.width, this.canvas.height); }
      ctx.save();
      setTransform(ctx, view);
      ctx.beginPath();
      ctx.rect(0, 0, board.scene.width, board.scene.height);
      ctx.clip();
      this.node(ctx, board.scene.root, view, 1, 0);
      ctx.restore();
    } catch (error) {
      // Reset partial paint and any unbalanced canvas state before a retry.
      this.canvas.width = this.canvas.width;
      this.dispose();
      throw error;
    } finally {
      this.board = null; this.frame = null;
    }
  }

  /** The topmost artwork of a frame at a device pixel, as `pointerTarget` keys of its layers from the root down to it.
   * Inside a placed artboard they are followed by the layers found there and that artboard itself.
   * Like in SVG, an unfilled inside does not count and a fill of opacity 0 does; hidden and fully faded layers do not. */
  hit(board: RuntimeArtboard, frame: AnimationPreview, view: Affine, point: Point): readonly string[] {
    this.board = board; this.frame = frame;
    const { ctx } = this;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    try { return this.find(board.scene.root, view, point) ?? []; }
    finally { ctx.restore(); this.board = null; this.frame = null; }
  }
  private find(node: RuntimeNode, parent: Affine, point: Point): readonly string[] | null {
    if (!node.visible) return null;
    const { transform, opacity } = this.local(node);
    if (opacity <= 0) return null;
    const world = multiply(parent, transform), { ctx } = this;
    /** In the path's own units, which also keeps strokes exact under uneven scaling. */
    const inside = (space: Affine, test: (at: Point) => boolean): boolean => { const back = tryInverse(space); return back !== null && test(transformPoint(back, point)); };
    const clip = node.clipPath === null ? undefined : index(this.board!).clipPaths.get(node.clipPath);
    if (clip?.display) {
      const frame = this.clipFrame(node, world, clip);
      if (!frame || !clip.shapes.some(shape => shape.visible
        && inside(multiply(frame, shape.transform), at => ctx.isPointInPath(commandsPath(shape.commands), at.x, at.y, shape.clipRule)))) return null;
    }
    if (node.kind === 'group' && node.component) {
      const { board, frame } = this, placed = frame!.components!.get(node.id)!, { width, height } = placed.board.scene;
      if (!inside(world, at => at.x >= 0 && at.y >= 0 && at.x <= width && at.y <= height)) return null;
      this.board = placed.board; this.frame = placed.frame;
      const found = this.find(placed.board.scene.root, world, point);
      this.board = board; this.frame = frame;
      const within = `${node.id}/`;
      return found && [node.id, ...found.map(key => within + key), pointerTarget(within, null)];
    }
    if (node.kind === 'group') {
      for (const child of [...drawOrder(node.children, this.frame!.artwork)].reverse()) {
        const found = this.find(child, world, point);
        if (found) return [node.id, ...found];
      }
      return null;
    }
    const weighted = this.frame!.weightedLocal.get(node.id), style = node.paint;
    const painted = inside(world, ({ x, y }) => {
      if (weighted) return weighted.parts.some((_, i) => ctx.isPointInPath(this.weightedOutline(node.id, weighted.parts, i), x, y, 'evenodd'));
      const path = commandsPath(this.outline(node));
      if (style.fill !== null && ctx.isPointInPath(path, x, y, style.fillRule)) return true;
      if (style.stroke === null || style.strokeWidth <= 0) return false;
      this.strokeStyle(ctx, style);
      return ctx.isPointInStroke(path, x, y);
    });
    return painted ? [node.id] : null;
  }

  /** Releases scratch backing stores; the target canvas is left to its owner. */
  dispose(): void {
    this.layers.concat(this.scratch).forEach(layer => { layer.width = 0; layer.height = 0; });
    this.layers.length = 0;
  }

  private layer(depth: number): Context {
    let canvas = this.layers[depth];
    if (!canvas) { canvas = this.canvas.ownerDocument.createElement('canvas'); this.layers[depth] = canvas; }
    if (canvas.width !== this.canvas.width || canvas.height !== this.canvas.height) {
      canvas.width = this.canvas.width; canvas.height = this.canvas.height;
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return ctx;
  }

  private local(node: RuntimeNode): { transform: Affine; opacity: number } {
    return this.frame!.artwork.get(node.id) ?? node;
  }

  /** SVG semantics: display:none skips the subtree; group opacity composites once. */
  private node(ctx: Context, node: RuntimeNode, parent: Affine, alpha: number, depth: number): void {
    if (!node.visible) return;
    const { transform, opacity } = this.local(node);
    if (opacity <= 0) return;
    const world = multiply(parent, transform);
    const weighted = node.kind === 'path' ? this.frame!.weightedLocal.get(node.id) : undefined;
    const clip = node.clipPath === null ? undefined : index(this.board!).clipPaths.get(node.clipPath);
    const shapes = clip?.display ? clip.shapes.filter(shape => shape.visible) : [];
    const clipFrame = clip?.display ? this.clipFrame(node, world, clip) : null;
    if (clip?.display && (!clipFrame || !shapes.length)) return;
    const isolated = shapes.length > 1 || (opacity < 1 &&
      (node.kind === 'group' || weighted !== undefined || (node.paint.fill !== null && node.paint.stroke !== null)));
    ctx.save();
    if (clipFrame && shapes.length === 1) {
      const shape = shapes[0]!;
      setTransform(ctx, multiply(clipFrame, shape.transform));
      ctx.clip(commandsPath(shape.commands), shape.clipRule);
    }
    const target = isolated ? this.layer(depth) : ctx;
    const inner = isolated ? 1 : alpha * opacity;
    if (node.kind === 'group' && node.component) this.component(target, node, world, inner, depth);
    else if (node.kind === 'group') for (const child of drawOrder(node.children, this.frame!.artwork)) this.node(target, child, world, inner, depth + 1);
    else if (weighted) this.weighted(target, node, world, inner, weighted.parts);
    else this.path(target, node, world, inner);
    if (isolated) {
      if (clipFrame && shapes.length > 1) this.maskClip(target, clipFrame, shapes);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = alpha * opacity;
      ctx.drawImage(target.canvas, 0, 0);
    }
    ctx.restore();
  }

  /** A placed artboard, cut off at its edges like the artboard itself. */
  private component(ctx: Context, node: RuntimeNode, world: Affine, alpha: number, depth: number): void {
    const { board, frame } = this, placed = frame!.components!.get(node.id)!;
    ctx.save();
    setTransform(ctx, world);
    ctx.beginPath();
    ctx.rect(0, 0, placed.board.scene.width, placed.board.scene.height);
    ctx.clip();
    this.board = placed.board; this.frame = placed.frame;
    this.node(ctx, placed.board.scene.root, world, alpha, depth + 1);
    this.board = board; this.frame = frame;
    ctx.restore();
  }

  private bounds(node: RuntimeNode): Bounds | null {
    if (node.kind === 'group' && node.component) {
      const { width, height } = this.frame!.components!.get(node.id)!.board.scene;
      return { x: 0, y: 0, width, height };
    }
    if (node.kind === 'path') {
      const weighted = this.frame!.weightedLocal.get(node.id);
      if (!weighted) {
        const b = pathGeometryBounds(this.outline(node));
        return Number.isFinite(b.x) ? b : null;
      }
      return union(weighted.parts.flatMap(part => part.contours.flat()));
    }
    const points: Point[] = [];
    for (const child of node.children) {
      if (!child.visible && !(child.kind === 'path' && child.keepBoundsWhenHidden)) continue;
      const b = this.bounds(child);
      if (!b) continue;
      const m = this.local(child).transform;
      for (const p of [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y }, { x: b.x, y: b.y + b.height }, { x: b.x + b.width, y: b.y + b.height }]) {
        points.push(transformPoint(m, p));
      }
    }
    return union(points);
  }

  private clipFrame(node: RuntimeNode, world: Affine, definition: RuntimeClipPath): Affine | null {
    let base = world;
    if (definition.units === 'objectBoundingBox') {
      const b = this.bounds(node);
      if (!b || b.width <= 0 || b.height <= 0) return null;
      base = multiply(world, [b.width, 0, 0, b.height, b.x, b.y]);
    }
    return multiply(base, definition.transform);
  }

  /** Fill each shape into the same mask so subpaths obey their own rule and shapes union. */
  private maskClip(ctx: Context, frame: Affine, shapes: RuntimeClipPath['shapes']): void {
    const mask = this.scratchContext();
    mask.fillStyle = '#000';
    for (const shape of shapes) {
      setTransform(mask, multiply(frame, shape.transform));
      mask.fill(commandsPath(shape.commands), shape.clipRule);
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask.canvas, 0, 0);
    ctx.restore();
  }

  private outline(node: RuntimePath): RuntimePath['commands'] { return this.frame!.artwork.get(node.id)?.commands ?? node.commands; }

  private path(ctx: Context, node: RuntimePath, world: Affine, alpha: number): void {
    const path = commandsPath(this.outline(node)), style = node.paint, look = this.frame!.artwork.get(node.id);
    if (style.fill !== null && style.fillOpacity > 0) this.paint(ctx, node, world, path, look?.fill ?? style.fill, alpha * style.fillOpacity, null);
    if (style.stroke !== null && style.strokeOpacity > 0 && style.strokeWidth > 0) {
      this.paint(ctx, node, world, path, look?.stroke ?? style.stroke, alpha * style.strokeOpacity, style);
    }
  }

  private strokeStyle(ctx: Context, style: PaintStyle): void {
    ctx.lineWidth = style.strokeWidth;
    ctx.lineCap = style.lineCap; ctx.lineJoin = style.lineJoin; ctx.miterLimit = style.miterLimit;
    ctx.setLineDash(style.dashArray.length % 2 ? [...style.dashArray, ...style.dashArray] : [...style.dashArray]);
    ctx.lineDashOffset = style.dashOffset;
  }

  /** `stroke` null fills. Gradients are drawn in gradient space so skewed frames stay exact. */
  private paint(ctx: Context, node: RuntimePath, world: Affine, path: Path2D, paint: string, alpha: number, stroke: PaintStyle | null): void {
    const rule = node.paint.fillRule;
    const gradient = /^url\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)$/.exec(paint);
    ctx.save();
    ctx.globalAlpha = alpha;
    if (!gradient) {
      setTransform(ctx, world);
      if (stroke) { this.strokeStyle(ctx, stroke); ctx.strokeStyle = paint; ctx.stroke(path); }
      else { ctx.fillStyle = paint; ctx.fill(path, rule); }
      ctx.restore();
      return;
    }
    const definition = index(this.board!).gradients.get(gradient[1]!);
    if (!definition) throw new Error(`Unresolved gradient paint ${paint}`);
    const space = this.gradientSpace(node, definition);
    if (!space) { ctx.restore(); return; }
    const { frame, x1, y1, x2, y2 } = space;
    const target = stroke ? this.scratchContext() : ctx;
    setTransform(target, world);
    if (stroke) { this.strokeStyle(target, stroke); target.strokeStyle = '#000'; target.stroke(path); target.globalCompositeOperation = 'source-in'; }
    else target.clip(path, rule);
    const full = multiply(world, frame), toGradient = tryInverse(full);
    if (toGradient) {
      setTransform(target, full);
      target.fillStyle = x1 === x2 && y1 === y2 ? this.color(definition.stops.at(-1)!, 1) : this.linear(target, x1, y1, x2, y2, definition.stops, 1);
      const rect = union([{ x: 0, y: 0 }, { x: this.canvas.width, y: 0 }, { x: 0, y: this.canvas.height }, { x: this.canvas.width, y: this.canvas.height }]
        .map(p => transformPoint(toGradient, p)))!;
      target.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
    if (stroke) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(target.canvas, 0, 0);
    }
    ctx.restore();
  }

  private gradientSpace(node: RuntimePath, definition: RuntimeLinearGradient): { frame: Affine; x1: number; y1: number; x2: number; y2: number } | null {
    const scene = this.board!.scene;
    let frame = definition.transform;
    if (definition.units === 'objectBoundingBox') {
      const b = pathGeometryBounds(this.outline(node));
      if (!(b.width > 0 && b.height > 0)) return null;
      frame = multiply([b.width, 0, 0, b.height, b.x, b.y], frame);
    }
    const resolve = (c: RuntimeLinearGradient['x1'], extent: number): number =>
      c.unit === 'number' ? c.value : definition.units === 'objectBoundingBox' ? c.value / 100 : c.value / 100 * extent;
    return { frame, x1: resolve(definition.x1, scene.width), y1: resolve(definition.y1, scene.height),
      x2: resolve(definition.x2, scene.width), y2: resolve(definition.y2, scene.height) };
  }

  private scratchContext(): Context {
    const canvas = this.scratch;
    if (canvas.width !== this.canvas.width || canvas.height !== this.canvas.height) { canvas.width = this.canvas.width; canvas.height = this.canvas.height; }
    const ctx = this.parser;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return ctx;
  }

  private rgba(color: string): readonly [number, number, number, number] {
    let parsed = this.colors.get(color);
    if (!parsed) {
      // Validated solid colors only; the context normalizes them to #rrggbb or rgba().
      this.parser.fillStyle = '#000';
      this.parser.fillStyle = color;
      const value = String(this.parser.fillStyle);
      const c = value.startsWith('#')
        ? [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5, 7), 16), 1]
        : value.match(/[\d.]+/g)!.map(Number);
      parsed = [c[0]!, c[1]!, c[2]!, c[3] ?? 1];
      this.colors.set(color, parsed);
    }
    return parsed;
  }

  private color(stop: Stop, opacity: number): string {
    const [r, g, b, a] = this.rgba(stop.color);
    return `rgba(${r},${g},${b},${a * stop.opacity * opacity})`;
  }

  private linear(ctx: Context, x1: number, y1: number, x2: number, y2: number, stops: readonly Stop[], opacity: number): CanvasGradient {
    const gradient = ctx.createLinearGradient(x1, y1, x2, y2);
    for (const stop of stops) gradient.addColorStop(stop.offset, this.color(stop, opacity));
    return gradient;
  }

  private sampleStops(stops: readonly Stop[], offset: number): string {
    let left = stops[0]!, right = left;
    for (const stop of stops) {
      if (stop.offset <= offset) left = right = stop;
      else { right = stop; break; }
    }
    const t = right.offset === left.offset ? 0 : Math.max(0, Math.min(1, (offset - left.offset) / (right.offset - left.offset)));
    const a = this.rgba(left.color), b = this.rgba(right.color);
    const mix = (i: number) => a[i]! + (b[i]! - a[i]!) * t;
    return `rgba(${mix(0)},${mix(1)},${mix(2)},${(a[3] * left.opacity) + ((b[3] * right.opacity) - (a[3] * left.opacity)) * t})`;
  }

  private weightedOutline(nodeId: string, parts: readonly EvaluatedWeightedPart[], i: number): Path2D {
    const part = parts[i]!;
    let outline = outlines.get(part);
    if (!outline) outlines.set(part, outline = new Path2D(smoothPath(part.contours, index(this.board!).rest.get(nodeId)![i]!)));
    return outline;
  }

  /** Same smoothed outline and material patches as the editor stage, from the shared frame. */
  private weighted(ctx: Context, node: RuntimePath, world: Affine, alpha: number, parts: readonly EvaluatedWeightedPart[]): void {
    const rest = index(this.board!).rest.get(node.id)!, look = this.frame!.artwork.get(node.id);
    for (const [i, part] of parts.entries()) {
      const base = rest[i]!, outline = this.weightedOutline(node.id, parts, i);
      ctx.save();
      ctx.globalAlpha = alpha * part.opacity;
      setTransform(ctx, world);
      if (!part.gradient) {
        ctx.fillStyle = look?.[part.layer ?? 'fill'] ?? part.fill;
        ctx.fill(outline, 'evenodd');
        ctx.restore();
        continue;
      }
      const mesh = this.mesh(world, outline, part.contours, base, part.gradient);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(mesh, 0, 0);
      ctx.restore();
    }
  }

  /** Material patches on the scratch canvas. Antialiased triangles that merely touch leave see-through seams, so each
   * one reaches over its edges and the smooth outline trims the finished mesh once. */
  private mesh(world: Affine, outline: Path2D, contours: readonly (readonly Point[])[], rest: readonly (readonly Point[])[],
    gradient: NonNullable<EvaluatedWeightedPart['gradient']>): HTMLCanvasElement {
    const target = this.scratchContext(), toWorld = tryInverse(world);
    if (!toWorld) return target.canvas;
    const vertices = contours.flat().map(point => transformPoint(world, point));
    const triangles = gradientTrianglePaths(contours, rest, gradient.patches);
    const opaque = gradient.stops.every(stop => stop.opacity === 1 && this.rgba(stop.color)[3] === 1);
    for (const [i, patch] of gradient.patches.entries()) {
      // Constant patches have no usable gradient frame.
      const back = patch.constant === undefined ? tryInverse(patch.transform) : IDENTITY;
      if (!back) continue;
      const shape = new Path2D();
      shape.addPath(new Path2D(triangles[i]!), matrix(back));
      shape.addPath(edgeStrips(patch.indices.map(vertex => vertices[vertex]!)), matrix(multiply(back, toWorld)));
      setTransform(target, patch.constant === undefined ? multiply(world, patch.transform) : world);
      if (!opaque) {
        // Replace what an earlier neighbour painted here instead of compositing translucent color twice.
        target.globalCompositeOperation = 'destination-out';
        target.fillStyle = '#000'; target.fill(shape);
        target.globalCompositeOperation = 'lighter';
      }
      const style = patch.constant === undefined ? this.linear(target, 0, 0, 1, 0, gradient.stops, 1) : this.sampleStops(gradient.stops, patch.constant);
      target.fillStyle = style;
      target.fill(shape);
    }
    setTransform(target, world);
    target.globalCompositeOperation = 'destination-in';
    target.fillStyle = '#000';
    target.fill(outline, 'evenodd');
    return target.canvas;
  }
}

/** Device pixels a mesh triangle reaches past its edges: enough to cover any pixel an edge crosses. */
const MESH_OVERLAP = 0.75;
/** Strips along the outside of a device-space triangle, wound like the triangle so a nonzero fill unites them. */
function edgeStrips(corners: readonly Point[]): Path2D {
  const path = new Path2D(), [a, b, c] = corners as [Point, Point, Point];
  const side = Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  if (!side) return path;
  for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
    const length = Math.hypot(q.x - p.x, q.y - p.y);
    const nx = side * (q.y - p.y) / length * MESH_OVERLAP, ny = -side * (q.x - p.x) / length * MESH_OVERLAP;
    path.moveTo(q.x, q.y); path.lineTo(p.x, p.y); path.lineTo(p.x + nx, p.y + ny); path.lineTo(q.x + nx, q.y + ny); path.closePath();
  }
  return path;
}

function union(points: readonly Point[]): Bounds | null {
  if (!points.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
