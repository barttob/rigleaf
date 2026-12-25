import { drawOrder, type AnimationPreview } from '../animation/preview.ts';
import { sampleTrack, type AnimationClip } from '../animation/clips.ts';
import { decomposeTransform } from '../animation/authoring.ts';
import { pathGeometryBounds } from '../geometry/material-gradient.ts';
import { fitRing, fittedPath } from '../geometry/outline-fit.ts';
import { smoothPath } from '../geometry/svg.ts';
import { pathData, type PathCommand } from '../import/path.ts';
import { IDENTITY, multiply, transform, transformPoint, type Affine, type Point } from '../math/affine.ts';
import type { EvaluatedWeightedPart } from '../rig/weighted.ts';
import { boardLibrary, evaluateRuntimeClip, type RuntimeArtboard, type RuntimeAsset, type RuntimeGroup, type RuntimeNode, type RuntimeWeightedBinding } from '../runtime/asset.ts';
import { componentsMove, componentTimes, placedClip, type ComponentFrame } from '../runtime/components.ts';
import { hexColor, solidColor } from '../scene/color.ts';
import type { PaintStyle } from '../scene/types.ts';

/** Output framing shared by animations and posters. Defaults: the artboard size and `0 0 width height`. */
export interface FrameOptions {
  readonly width?: number;
  readonly height?: number;
  /** Let the SVG shrink, keeping its proportions, when its markup sits in a narrower container (default false). */
  readonly shrinkToFit?: boolean;
  /** Visible region in artboard units. */
  readonly viewBox?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}
export interface BakeOptions extends FrameOptions {
  /** Artboard ID; defaults to the first. */
  readonly artboard?: string;
  /** Clip ID or name. */
  readonly clip: string;
  /** Clip seconds baked as the SVG timeline: [start, end], default the whole clip. A loop repeats this range. */
  readonly start?: number;
  readonly end?: number;
  /** Samples per second (30 or 60 recommended). With `tolerance`, the base rate that adaptive sampling refines and thins. */
  readonly fps?: number;
  /** Adaptive mode: maximum checked interpolation error in artboard units, excluding coordinate rounding. */
  readonly tolerance?: number;
  /** Adaptive mode: maximum local opacity error (default 1/255). */
  readonly opacityTolerance?: number;
  /** true: repeat indefinitely, wrapping to the first frame; false: play once and freeze the final frame. */
  readonly loop?: boolean;
  /** Decimal places for coordinates (default 3). */
  readonly precision?: number;
  /** Write a compact file: bending artwork gets fewer curves, which stay this close to its full outline in artboard
   * units, and repeated values are left out. Omitted keeps every outline sample, for files many times larger. */
  readonly outlineTolerance?: number;
  /** Prefix of every generated ID, so several baked SVGs can be inlined in one document (default "rigleaf"). */
  readonly idPrefix?: string;
}
export interface PosterOptions extends FrameOptions {
  readonly artboard?: string;
  /** Clip ID or name; omitted or null draws the rest pose. */
  readonly clip?: string | null;
  /** Clip seconds (play-once clamped); default 0. */
  readonly time?: number;
  readonly precision?: number;
  readonly outlineTolerance?: number;
  readonly idPrefix?: string;
}
/** Interpolation error of the baked samples, in artboard units, against the exact evaluator between samples. */
export interface BakeFidelity {
  readonly maxDeviation: number;
  readonly maxOpacityDeviation: number;
  /** Clip seconds where the geometric maximum occurs. */
  readonly at: number;
  readonly samples: number;
  /** Samples the fixed-rate output at the same rate would use. */
  readonly fixedSamples: number;
  /** Largest distance between simplified and full outlines, including coordinate rounding; 0 without `outlineTolerance`. */
  readonly outlineDeviation: number;
}

/** Uniform 1/fps samples over [0,duration], always ending exactly on the duration. */
export function bakeSampleTimes(duration: number, fps: number): readonly number[] {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Clip duration must be positive');
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) throw new Error('Samples per second must be within 0–240');
  const intervals = Math.max(1, Math.ceil(duration * fps - 1e-9));
  if (intervals > 100_000) throw new Error('Too many samples; lower the sample rate');
  const times: number[] = [];
  for (let i = 0; i < intervals; i++) times.push(i / fps);
  times.push(duration);
  return times;
}

// Path-coordinate precision must not quantize transforms: even a tiny scale can map a large viewBox to the whole artboard.
function scalar(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Baked values must be finite');
  return String(value);
}
function xml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}
function resolveBoard(asset: RuntimeAsset, id: string | undefined): RuntimeArtboard {
  const board = id === undefined ? asset.artboards[0] : asset.artboards.find(candidate => candidate.id === id);
  if (!board) throw new Error(`Unknown artboard ${id}`);
  return board;
}
function resolveClip(board: RuntimeArtboard, clip: string) {
  const found = board.clips.find(c => c.id === clip) ?? board.clips.find(c => c.name === clip);
  if (!found) throw new Error(`Unknown clip ${clip}; available: ${board.clips.map(c => c.name).join(', ') || 'none'}`);
  return found;
}
interface RigidParts { readonly x: number; readonly y: number; readonly rotation: number; readonly scaleX: number; readonly scaleY: number; readonly skew: number }
/** translate·rotate·scale·skewX per sample, rotation unwrapped so interpolation never takes the long way round. */
function rigidParts(matrices: readonly Affine[], pivot?: Point): RigidParts[] {
  let previous: number | null = null;
  return matrices.map(m => {
    const { values, residual } = decomposeTransform(m);
    let rotation = values.rotation;
    if (previous !== null) {
      while (rotation - previous > Math.PI) rotation -= 2 * Math.PI;
      while (rotation - previous < -Math.PI) rotation += 2 * Math.PI;
    }
    previous = rotation;
    // Interpolate the position of the pivot, not the orbiting local origin.
    const { x, y } = pivot ? transformPoint(m,pivot) : values;
    return { x, y, rotation, scaleX: values.scaleX, scaleY: values.scaleY, skew: Math.atan(residual[2]) };
  });
}
function composeRigid(p: RigidParts, pivot?: Point): Affine {
  const matrix = multiply(transform(p.x, p.y, p.rotation, p.scaleX, p.scaleY), [1, 0, Math.tan(p.skew), 1, 0, 0]);
  return pivot ? multiply(matrix,transform(-pivot.x,-pivot.y)) : matrix;
}

const pivotCache = new WeakMap<AnimationClip, Map<string,Point>>();
function rotationPivots(board: RuntimeArtboard, clip: AnimationClip): ReadonlyMap<string,Point> {
  const cached = pivotCache.get(clip);
  if (cached) return cached;
  const pivots = new Map<string,Point>();
  pivotCache.set(clip, pivots);
  // One anchor per node keeps the SVG stack short; the orbiting rotation center matters most.
  for (const track of clip.tracks) {
    if (track.target === 'artwork' && track.pivot && (track.property === 'rotation' || !pivots.has(track.id))) pivots.set(track.id,track.pivot);
  }
  // The SVG transform stack ends in skewX. Undo the rest shear once to
  // express the stored point in geometry coordinates for the final translate.
  const visit = (node: RuntimeNode): void => {
    const point = pivots.get(node.id);
    if (point) {
      const shear = decomposeTransform(node.transform).residual[2];
      pivots.set(node.id,{ x: point.x - shear * point.y, y: point.y });
    }
    if (node.kind === 'group') node.children.forEach(visit);
  };
  if (pivots.size) visit(board.scene.root);
  return pivots;
}
function componentPivots(board: RuntimeArtboard, node: RuntimeGroup): ReadonlyMap<string,Point> {
  const { clip } = placedClip(board, node.component!);
  return clip ? rotationPivots(board, clip) : new Map();
}
function frameHeader(board: RuntimeArtboard, options: FrameOptions): Required<FrameOptions> {
  const width = options.width ?? board.scene.width, height = options.height ?? board.scene.height;
  const viewBox = options.viewBox ?? { x: 0, y: 0, width: board.scene.width, height: board.scene.height };
  if (![width, height].every(v => Number.isFinite(v) && v > 0)) throw new Error('Output width and height must be positive');
  if (![viewBox.x, viewBox.y].every(Number.isFinite) || ![viewBox.width, viewBox.height].every(v => Number.isFinite(v) && v > 0)) {
    throw new Error('viewBox must be finite with a positive width and height');
  }
  return { width, height, viewBox, shrinkToFit: options.shrinkToFit ?? false };
}
/** Least-squares affine from rest samples to posed samples (approximate material frame). */
function fitAffine(from: readonly Point[], to: readonly Point[]): Affine {
  let sxx = 0, sxy = 0, sx = 0, syy = 0, sy = 0, n = 0;
  let ux = 0, uy = 0, u1 = 0, vx = 0, vy = 0, v1 = 0;
  for (let i = 0; i < from.length; i++) {
    const p = from[i]!, q = to[i]!;
    sxx += p.x * p.x; sxy += p.x * p.y; sx += p.x; syy += p.y * p.y; sy += p.y; n++;
    ux += q.x * p.x; uy += q.x * p.y; u1 += q.x; vx += q.y * p.x; vy += q.y * p.y; v1 += q.y;
  }
  // Solve [[sxx,sxy,sx],[sxy,syy,sy],[sx,sy,n]] · [a,c,e] = [ux,uy,u1] (and for b,d,f) by Cramer's rule.
  const det3 = (m: readonly number[]) => m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) - m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
  const M = [sxx, sxy, sx, sxy, syy, sy, sx, sy, n], D = det3(M);
  if (!Number.isFinite(D) || Math.abs(D) < 1e-12) throw new Error('Material gradient frame cannot be fitted to a degenerate weighted mesh');
  const solve = (r0: number, r1: number, r2: number): [number, number, number] => [
    det3([r0, sxy, sx, r1, syy, sy, r2, sy, n]) / D, det3([sxx, r0, sx, sxy, r1, sy, sx, r2, n]) / D, det3([sxx, sxy, r0, sxy, syy, r1, sx, sy, r2]) / D];
  const [a, c, e] = solve(ux, uy, u1), [b, d, f] = solve(vx, vy, v1);
  return [a, b, c, d, e, f];
}

/** Shortest list containing both lists as subsequences. */
function mergeOrders(a: readonly string[], b: readonly string[]): string[] {
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const merged: string[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { merged.push(a[i]!); i++; j++; }
    else if (common[i + 1]![j]! >= common[i]![j + 1]!) merged.push(a[i++]!);
    else merged.push(b[j++]!);
  }
  return [...merged, ...a.slice(i), ...b.slice(j)];
}

const exactScalar = scalar;
interface PaintSamples {
  /** `#rrggbb` per sample. */
  readonly hex: readonly string[];
  readonly alpha: number;
}
interface OutlineBudget {
  /** Artboard units. */
  readonly tolerance: number;
  /** Artboard units per unit of the board being baked. */
  readonly scale: number;
  readonly report: (deviation: number) => void;
}
class Baker {
  private readonly defs: string[] = [];
  private readonly ids = new Map<string, string>();
  /** Clip IDs already defined for placed artboards of one size. */
  private readonly edges = new Set<string>();
  private counter = 0;
  private readonly weighted: ReadonlyMap<string, RuntimeWeightedBinding>;

  private readonly board: RuntimeArtboard;
  private readonly frames: readonly AnimationPreview[];
  private readonly keyTimes: string;
  private readonly timing: string;
  private readonly digits: number;
  private readonly prefix: string;

  private readonly framing: Required<FrameOptions>;

  private readonly pivots: ReadonlyMap<string,Point> | undefined;
  private readonly outline: OutlineBudget | undefined;
  constructor(board: RuntimeArtboard, frames: readonly AnimationPreview[], keyTimes: string, timing: string, digits: number, prefix: string, framing: Required<FrameOptions>, pivots?: ReadonlyMap<string,Point>, outline?: OutlineBudget) {
    this.pivots = pivots; this.outline = outline;
    this.board = board; this.frames = frames; this.keyTimes = keyTimes; this.timing = timing; this.digits = digits; this.prefix = prefix; this.framing = framing;
    this.weighted = new Map(board.weightedBindings.map(b => [b.nodeId, b]));
  }

  document(): string {
    const content = this.content();
    const { width, height, viewBox: v, shrinkToFit } = this.framing;
    const style = shrinkToFit ? ` style="max-width:100%;height:auto;aspect-ratio:${width}/${height}"` : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${v.x} ${v.y} ${v.width} ${v.height}"${style}>${content}</svg>`;
  }
  private content(): string {
    const scene = this.board.scene;
    for (const clip of scene.clipPaths) {
      const shapes = clip.shapes.map(shape => `<path${this.matrixAttr('transform', shape.transform)} d="${xml(this.path(shape.commands))}" clip-rule="${shape.clipRule}"${shape.visible ? '' : ' display="none"'}/>`).join('');
      this.defs.push(`<clipPath id="${this.id(`clip:${clip.id}`)}" clipPathUnits="${clip.units}"${clip.display ? '' : ' display="none"'}${this.matrixAttr('transform', clip.transform)}>${shapes}</clipPath>`);
    }
    for (const gradient of scene.linearGradients) {
      const coordinate = (c: { value: number; unit: string }) => scalar(c.value) + (c.unit === 'percent' ? '%' : '');
      this.defs.push(`<linearGradient id="${this.id(`gradient:${gradient.id}`)}" gradientUnits="${gradient.units}"${this.matrixAttr('gradientTransform', gradient.transform)}`
        + ` x1="${coordinate(gradient.x1)}" y1="${coordinate(gradient.y1)}" x2="${coordinate(gradient.x2)}" y2="${coordinate(gradient.y2)}">${this.stops(gradient.stops)}</linearGradient>`);
    }
    const body = this.node(scene.root);
    return (this.defs.length ? `<defs>${this.defs.join('')}</defs>` : '') + body;
  }

  private id(key: string): string {
    let id = this.ids.get(key);
    if (!id) { id = `${this.prefix}-${this.counter++}`; this.ids.set(key, id); }
    return id;
  }
  private num(value: number): string {
    if (!Number.isFinite(value)) throw new Error('Baked values must be finite');
    const text = value.toFixed(this.digits);
    const trimmed = text.includes('.') ? text.replace(/\.?0+$/, '') : text;
    return trimmed === '-0' ? '0' : trimmed;
  }
  private path(commands: Parameters<typeof pathData>[0]): string {
    return pathData(commands).replace(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi, n => this.num(Number(n)));
  }
  private matrix(m: Affine): string { return `matrix(${m.map(scalar).join(' ')})`; }
  private matrixAttr(name: string, m: Affine): string {
    return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0 ? '' : ` ${name}="${this.matrix(m)}"`;
  }
  private stops(stops: readonly { offset: number; color: string; opacity: number }[]): string {
    return stops.map(s => `<stop offset="${scalar(s.offset)}" stop-color="${xml(s.color)}"${s.opacity === 1 ? '' : ` stop-opacity="${scalar(s.opacity)}"`}/>`).join('');
  }
  private paintRef(value: string | null): string {
    if (value === null) return 'none';
    const match = /^url\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)$/.exec(value);
    if (!match) return xml(value);
    if (!this.board.scene.linearGradients.some(g => g.id === match[1])) throw new Error(`Unresolved gradient paint ${value}`);
    return `url(#${this.id(`gradient:${match[1]}`)})`;
  }
  private paint(style: PaintStyle): string {
    const parts = [` fill="${this.paintRef(style.fill)}"`];
    if (style.fillRule !== 'nonzero') parts.push(` fill-rule="${style.fillRule}"`);
    if (style.fillOpacity !== 1) parts.push(` fill-opacity="${scalar(style.fillOpacity)}"`);
    parts.push(` stroke="${this.paintRef(style.stroke)}"`);
    if (style.stroke !== null) {
      parts.push(` stroke-width="${this.num(style.strokeWidth)}"`);
      if (style.strokeOpacity !== 1) parts.push(` stroke-opacity="${scalar(style.strokeOpacity)}"`);
      if (style.lineCap !== 'butt') parts.push(` stroke-linecap="${style.lineCap}"`);
      if (style.lineJoin !== 'miter') parts.push(` stroke-linejoin="${style.lineJoin}"`);
      if (style.miterLimit !== 4) parts.push(` stroke-miterlimit="${this.num(style.miterLimit)}"`);
      if (style.dashArray.length) parts.push(` stroke-dasharray="${style.dashArray.map(v => this.num(v)).join(' ')}"`, ` stroke-dashoffset="${this.num(style.dashOffset)}"`);
    }
    return parts.join('');
  }
  /** CSS colors per sample when animation changes this paint, else null. */
  private colors(node: RuntimeNode, property: 'fill' | 'stroke'): PaintSamples | null {
    const values = this.frames.map(frame => frame.artwork.get(node.id)?.[property]), rest = node.paint[property];
    if (rest === null || values.every(value => value === undefined)) return null;
    // Opacity written into the authored color never animates; keep it out of the interpolated value.
    return { hex: values.map(value => hexColor(solidColor(value ?? rest)!.rgb)), alpha: solidColor(rest)!.alpha };
  }
  /** SVG cannot restack elements over time. Layers that never move keep one element; a moving layer gets one copy in
   * each place it visits, and only the copy for the current order is displayed. */
  private children(children: readonly RuntimeNode[]): string {
    const moving = new Set(children.filter(child => this.frames.some(frame => frame.artwork.get(child.id)?.order)).map(child => child.id));
    if (!moving.size) return children.map(child => this.node(child)).join('');
    const still = children.filter(child => !moving.has(child.id)), markup = new Map(children.map(child => [child.id, this.node(child)]));
    // Per frame, the moving layers found before each still layer (and after the last one).
    const frames = this.frames.map(frame => {
      const gaps: string[][] = [[]];
      for (const { id } of drawOrder(children, frame.artwork)) if (moving.has(id)) gaps.at(-1)!.push(id); else gaps.push([]);
      return gaps;
    });
    const times = this.keyTimes.split(';');
    let body = '';
    for (let gap = 0; gap <= still.length; gap++) {
      let slots: string[] = [];
      for (const frame of new Map(frames.map(gaps => [gaps[gap]!.join(' '), gaps[gap]!])).values()) slots = mergeOrders(slots, frame);
      const shown = frames.map(gaps => {
        let next = 0;
        return slots.map(id => { const hit = gaps[gap]![next] === id; if (hit) next++; return hit; });
      });
      slots.forEach((id, slot) => {
        const states = shown.map(frame => frame[slot] ? 'inline' : 'none');
        const changes = states.flatMap((state, i) => i === 0 || state !== states[i - 1] ? [i] : []);
        if (changes.length === 1 && states[0] === 'inline') { body += markup.get(id)!; return; }
        body += `<g${states[0] === 'none' ? ' display="none"' : ''}>`
          + (changes.length === 1 ? '' : `<animate attributeName="display" values="${changes.map(i => states[i]).join(';')}" keyTimes="${changes.map(i => times[i]).join(';')}" calcMode="discrete"${this.timing}/>`)
          + `${markup.get(id)!}</g>`;
      });
      if (gap < still.length) body += markup.get(still[gap]!.id)!;
    }
    return body;
  }
  /** `values` and `keyTimes`. Compact files leave out samples inside a held value; what plays stays the same. */
  private samples(values: readonly string[]): string {
    if (!this.outline) return `values="${xml(values.join(';'))}" keyTimes="${this.keyTimes}"`;
    const kept = values.flatMap((value, i) => i > 0 && i < values.length - 1 && value === values[i - 1] && value === values[i + 1] ? [] : [i]), times = this.keyTimes.split(';');
    return `values="${xml(kept.map(i => values[i]).join(';'))}" keyTimes="${kept.map(i => times[i]).join(';')}"`;
  }
  /** One value per sample; a single unchanging value is emitted statically. */
  private animate(attribute: string, values: readonly string[]): string {
    if (values.every(v => v === values[0])) return '';
    return `<animate attributeName="${attribute}" ${this.samples(values)} calcMode="linear"${this.timing}/>`;
  }
  /** Rigid motion as translate·rotate·scale·skewX (exact at every sample; rotation unwrapped between samples). */
  private animateMatrix(attribute: string, matrices: readonly Affine[], pivot?: Point): string {
    const first = matrices[0]!;
    if (matrices.every(m => m === first || m.every((v, i) => v === first[i]))) return '';
    const parts = rigidParts(matrices,pivot);
    // Nine significant digits stay exact enough at any scale, unlike a fixed number of decimals.
    const scalar = this.outline ? (value: number): string => exactScalar(Number(value.toPrecision(9))) : exactScalar;
    // Decomposing leaves angles like 1e-17 where there is no turn at all.
    const deg = (r: number) => scalar(this.outline && Math.abs(r) < 1e-12 ? 0 : r * 180 / Math.PI);
    const component = (type: string, values: readonly string[], additive: boolean) => {
      const neutral = type === 'scale' ? '1 1' : '0';
      if (this.outline && additive && values.every(value => value === neutral)) return '';
      return `<animateTransform attributeName="${attribute}" type="${type}" ${this.samples(values)} calcMode="linear"${additive ? ' additive="sum"' : ''}${this.timing}/>`;
    };
    return component('translate', parts.map(p => `${scalar(p.x)} ${scalar(p.y)}`), false)
      + component('rotate', parts.map(p => deg(p.rotation)), true)
      + component('scale', parts.map(p => `${scalar(p.scaleX)} ${scalar(p.scaleY)}`), true)
      + component('skewX', parts.map(p => deg(p.skew)), true)
      + (pivot ? `<animateTransform attributeName="${attribute}" type="translate" values="${scalar(-pivot.x)} ${scalar(-pivot.y)}" additive="sum"${this.timing}/>` : '');
  }

  private node(node: RuntimeNode): string {
    const samples = this.frames.map(frame => frame.artwork.get(node.id) ?? node);
    const first = samples[0]!;
    const weighted = node.kind === 'path' && this.weighted.has(node.id);
    const tag = node.kind === 'group' || weighted ? 'g' : 'path';
    let attributes = this.matrixAttr('transform', first.transform);
    if (first.opacity !== 1) attributes += ` opacity="${scalar(first.opacity)}"`;
    if (!node.visible) attributes += node.kind === 'path' && node.keepBoundsWhenHidden ? ' visibility="hidden"' : ' display="none"';
    if (node.clipPath !== null) attributes += ` clip-path="url(#${this.id(`clip:${node.clipPath}`)})"`;
    let children = this.animateMatrix('transform', samples.map(s => s.transform),this.pivots?.get(node.id))
      + this.animate('opacity', samples.map(s => scalar(s.opacity)));
    if (node.kind === 'group') children += node.component ? this.component(node) : this.children(node.children);
    else {
      const fill = this.colors(node, 'fill'), stroke = this.colors(node, 'stroke');
      if (weighted) children += this.weightedParts(node.id, { fill, stroke });
      else {
        const style = { ...node.paint, ...(fill ? { fill: fill.hex[0]!, fillOpacity: node.paint.fillOpacity * fill.alpha } : {}),
          ...(stroke ? { stroke: stroke.hex[0]!, strokeOpacity: node.paint.strokeOpacity * stroke.alpha } : {}) };
        const outlines = this.frames.map(frame => frame.artwork.get(node.id)?.commands ?? node.commands);
        const data = outlines.every(outline => outline === outlines[0]) ? [this.path(outlines[0]!)] : outlines.map(outline => this.path(outline));
        attributes += this.paint(style) + ` d="${xml(data[0]!)}"`;
        children += this.animate('d', data) + (fill ? this.animate('fill', fill.hex) : '') + (stroke ? this.animate('stroke', stroke.hex) : '');
      }
    }
    return children ? `<${tag}${attributes}>${children}</${tag}>` : `<${tag}${attributes}/>`;
  }

  /** A placed artboard, cut off at its edges, with its own ID space. Not a nested SVG: Chromium runs those on a
   * separate clock, which pausing or seeking the outer one leaves behind. */
  private component(node: RuntimeGroup): string {
    const frames = this.frames.map(frame => frame.components!.get(node.id)!), { board } = frames[0]!, { width, height } = board.scene;
    const edge = this.id(`edge:${width}x${height}`);
    if (!this.edges.has(edge)) { this.edges.add(edge); this.defs.push(`<clipPath id="${edge}"><rect width="${this.num(width)}" height="${this.num(height)}"/></clipPath>`); }
    // Inside, the budget is in the placed artboard's own units; a copy shown enlarged needs a finer one.
    const outline = this.outline && { ...this.outline, scale: this.outline.scale * this.largestScale(node.id) };
    const content = new Baker(board, frames.map(({ frame }) => frame), this.keyTimes, this.timing, this.digits,
      `${this.prefix}-${this.counter++}`, this.framing, componentPivots(board, node), outline).content();
    return `<g clip-path="url(#${edge})">${content}</g>`;
  }

  /** How much a node's own units are enlarged at most on the artboard. */
  private largestScale(id: string): number {
    return Math.max(...this.frames.map(frame => {
      const [a, b, c, d] = frame.artwork.get(id)!.world;
      return (Math.hypot(a + d, b - c) + Math.hypot(a - d, b + c)) / 2;
    }));
  }
  /** Path data per sample, with the same commands in each. */
  private outlines(nodeId: string, posed: readonly EvaluatedWeightedPart[], rest: readonly (readonly Point[])[]): readonly string[] {
    const { outline } = this;
    if (!outline) return posed.map(p => smoothPath(p.contours, rest).replace(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi, n => this.num(Number(n))));
    const scale = outline.scale * this.largestScale(nodeId), tolerance = outline.tolerance / scale;
    // Rounding moves a point by up to half a step each way. It gets at most a third of the tolerance and the curves the
    // rest, except where the chosen precision itself is coarser than that.
    const digits = Math.min(this.digits, Math.max(0, Math.ceil(-Math.log10(tolerance / 3 * Math.SQRT2)))), rounding = Math.SQRT1_2 * 10 ** -digits;
    const rings = rest.map((ring, r) => fitRing(posed.map(p => p.contours[r]!), ring, tolerance - Math.min(rounding, tolerance / 3)));
    outline.report((Math.max(...rings.map(ring => ring.deviation)) + rounding) * scale);
    return posed.map((_, f) => fittedPath(rings.map(ring => ring.poses[f]!), digits));
  }

  /** Deforming outlines: fixed M/C…/Z topology per part across every sample, so values interpolate. */
  private weightedParts(nodeId: string, colors: Readonly<Record<'fill' | 'stroke', PaintSamples | null>>): string {
    const binding = this.weighted.get(nodeId)!;
    const evaluations = this.frames.map(frame => frame.weightedLocal.get(nodeId)!.parts);
    return binding.parts.map((part, index) => {
      const rest = part.contours.map(ring => ring.map(sample => sample.point));
      const posed = evaluations.map(parts => parts[index]!);
      const values = this.outlines(nodeId, posed, rest);
      const color = part.gradient ? null : colors[part.layer ?? 'fill'], opacity = part.opacity * (color?.alpha ?? 1);
      let fill = color ? color.hex[0]! : xml(part.fill);
      if (part.gradient) {
        const gradient = part.gradient, id = this.id(`material:${nodeId}:${index}`), points = rest.flat();
        const frames = posed.map((p: EvaluatedWeightedPart) => multiply(fitAffine(points, p.contours.flat()), gradient.transform));
        this.defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" gradientTransform="${this.matrix(frames[0]!)}" x1="${scalar(gradient.x1)}" y1="${scalar(gradient.y1)}"`
          + ` x2="${scalar(gradient.x2)}" y2="${scalar(gradient.y2)}">${this.stops(gradient.stops)}${this.animateMatrix('gradientTransform', frames)}</linearGradient>`);
        fill = `url(#${id})`;
      }
      return `<path fill="${fill}" fill-rule="evenodd"${opacity === 1 ? '' : ` fill-opacity="${scalar(opacity)}"`} stroke="none" d="${xml(values[0]!)}">${this.animate('d', values)}${color ? this.animate('fill', color.hex) : ''}</path>`;
    }).join('');
  }
}

function settings(options: { readonly precision?: number; readonly idPrefix?: string }): { digits: number; prefix: string } {
  const digits = options.precision ?? 3, prefix = options.idPrefix ?? 'rigleaf';
  if (!Number.isInteger(digits) || digits < 0 || digits > 8) throw new Error('Precision must be an integer within 0–8');
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(prefix)) throw new Error('ID prefix must be a safe XML name (letters, digits, _, -)');
  return { digits, prefix };
}

function outlineBudget({ outlineTolerance: tolerance }: { readonly outlineTolerance?: number }, report: (deviation: number) => void = () => undefined): OutlineBudget | undefined {
  if (tolerance === undefined) return undefined;
  if (!Number.isFinite(tolerance) || tolerance <= 0) throw new Error('Outline tolerance must be a positive number of artboard units');
  return { tolerance, scale: 1, report };
}

interface BakeTimeline {
  readonly board: RuntimeArtboard;
  readonly clip: AnimationClip;
  readonly start: number;
  readonly end: number;
  readonly anchors: readonly number[];
  readonly jumps: ReadonlySet<number>;
  readonly fixedTimes: readonly number[];
}
function timeline(asset: RuntimeAsset, options: BakeOptions): BakeTimeline {
  const board = resolveBoard(asset, options.artboard), clip = resolveClip(board, options.clip);
  const start = options.start ?? 0, end = options.end ?? clip.duration;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > clip.duration || end <= start) {
    throw new Error(`Range must satisfy 0 ≤ start < end ≤ ${clip.duration} s`);
  }
  const keys = new Set([start, end]), jumps = new Set<number>();
  for (const track of clip.tracks) for (const [index, key] of track.keys.entries()) {
    if (key.time <= start || key.time > end) continue;
    keys.add(key.time);
    const previous = track.keys[index - 1];
    if (previous?.easing === 'stepped' && previous.value !== key.value) jumps.add(key.time);
  }
  const placed = componentTimes(board.scene.root, boardLibrary(asset), start, end, MAX_PLANNED_SAMPLES);
  // A placed artboard's moments are derived by division; one that only misses a known moment by rounding is that moment.
  const near = new Map([...keys].map(time => [Math.round(time * 1e9), time]));
  const settle = (time: number): number => {
    const slot = Math.round(time * 1e9), known = near.get(slot) ?? near.get(slot - 1) ?? near.get(slot + 1);
    if (known === undefined) near.set(slot, time);
    return known ?? time;
  };
  for (const time of placed.times) keys.add(settle(time));
  for (const time of placed.jumps) jumps.add(settle(time));
  const fixed = bakeSampleTimes(end - start, options.fps ?? 30);
  const fixedTimes = new Set(keys);
  for (let i = 1; i < fixed.length - 1; i++) fixedTimes.add(start + fixed[i]!);
  return { board, clip, start, end, anchors: [...keys].sort((a, b) => a - b), jumps, fixedTimes: [...fixedTimes].sort((a, b) => a - b) };
}

/** Ends and handles; an outline cannot be further off than they are. */
function controlPoints(commands: readonly PathCommand[]): Point[] {
  return commands.flatMap(command => command.type === 'Z' ? [] : command.type === 'C'
    ? [{ x: command.x1, y: command.y1 }, { x: command.x2, y: command.y2 }, { x: command.x, y: command.y }] : [{ x: command.x, y: command.y }]);
}
interface Deviation { readonly geometry: number; readonly opacity: number; readonly color: number }
/** Frames of one artboard to compare. `base` is where it is shown exactly, which its own frames do not know. */
interface Span {
  readonly pivots: ReadonlyMap<string,Point>;
  readonly a: AnimationPreview;
  readonly b: AnimationPreview;
  readonly exact: AnimationPreview;
  readonly base: Affine;
}
/** What SVG interpolation shows at weight `w` between frames `a` and `b`, versus the exact frame: rigid nodes
 * interpolate their decomposed components (composed through interpolated parents), weighted outlines their
 * points; geometry is the largest artboard-unit distance (rigid-path bbox corners, every outline sample),
 * opacity the largest local opacity difference, color the largest channel difference (0–255). */
function deviation(board: RuntimeArtboard, pivots: ReadonlyMap<string,Point>, a: AnimationPreview, b: AnimationPreview, w: number, exact: AnimationPreview): Deviation {
  let geometry = 0, opacity = 0, color = 0;
  const lerp = (p: number, q: number) => p + (q - p) * w;
  const measure = (points: readonly Point[], interpolated: Affine, reference: Affine, exactPoints: readonly Point[] = points) => {
    for (let k = 0; k < points.length; k++) {
      const p = transformPoint(interpolated, points[k]!), q = transformPoint(reference, exactPoints[k]!);
      geometry = Math.max(geometry, Math.hypot(p.x - q.x, p.y - q.y));
    }
  };
  const visit = (node: RuntimeNode, parent: Affine, span: Span): void => {
    if (!node.visible) return;
    const { pivots, a, b, exact, base } = span;
    const va = a.artwork.get(node.id)!, vb = b.artwork.get(node.id)!, ve = exact.artwork.get(node.id)!;
    opacity = Math.max(opacity, Math.abs(lerp(va.opacity, vb.opacity) - ve.opacity));
    for (const property of ['fill', 'stroke'] as const) if (va[property] !== undefined || vb[property] !== undefined || ve[property] !== undefined) {
      const [p, q, r] = [va, vb, ve].map(value => solidColor(value[property] ?? node.paint[property])!.rgb) as [number, number, number];
      for (const shift of [16, 8, 0]) color = Math.max(color, Math.abs(lerp(p >> shift & 255, q >> shift & 255) - (r >> shift & 255)));
    }
    const pivot = pivots.get(node.id);
    const [p, q] = rigidParts([va.transform, vb.transform],pivot) as [RigidParts, RigidParts];
    const local = composeRigid({ x: lerp(p.x, q.x), y: lerp(p.y, q.y), rotation: lerp(p.rotation, q.rotation),
      scaleX: lerp(p.scaleX, q.scaleX), scaleY: lerp(p.scaleY, q.scaleY), skew: lerp(p.skew, q.skew) },pivot);
    const world = multiply(parent, local), reference = base === IDENTITY ? ve.world : multiply(base, ve.world);
    if (node.kind === 'group' && node.component) {
      const [pa, pb, pe] = [a, b, exact].map(frame => frame.components!.get(node.id)!) as [ComponentFrame, ComponentFrame, ComponentFrame];
      visit(pe.board.scene.root, world, { pivots: componentPivots(pe.board, node), a: pa.frame, b: pb.frame, exact: pe.frame, base: reference });
      return;
    }
    if (node.kind === 'group') { for (const child of node.children) visit(child, world, span); return; }
    const deformed = exact.weightedLocal.get(node.id);
    if (deformed) {
      const pa = a.weightedLocal.get(node.id)!.parts, pb = b.weightedLocal.get(node.id)!.parts, pe = deformed.parts;
      for (let j = 0; j < pe.length; j++) {
        const qb = pb[j]!.contours.flat();
        measure(pa[j]!.contours.flat().map((s, k) => ({ x: lerp(s.x, qb[k]!.x), y: lerp(s.y, qb[k]!.y) })), world, reference, pe[j]!.contours.flat());
      }
      return;
    }
    if (va.commands || vb.commands || ve.commands) {
      const [ca, cb, ce] = [va, vb, ve].map(value => controlPoints(value.commands ?? node.commands)) as [Point[], Point[], Point[]];
      measure(ca.map((s, k) => ({ x: lerp(s.x, cb[k]!.x), y: lerp(s.y, cb[k]!.y) })), world, reference, ce);
      return;
    }
    const box = pathGeometryBounds(node.commands);
    measure([{ x: box.x, y: box.y }, { x: box.x + box.width, y: box.y }, { x: box.x, y: box.y + box.height }, { x: box.x + box.width, y: box.y + box.height }], world, reference);
  };
  visit(board.scene.root, IDENTITY, { pivots, a, b, exact, base: IDENTITY });
  return { geometry, opacity, color };
}

const CHECKS_PER_INTERVAL = 8;
/** Adaptive samples may miss a color by this many of 255 levels; rounding alone can account for one. */
const COLOR_TOLERANCE = 2;
const MAX_SUBDIVISION = 4;
/** A straight IK limb starts to bend infinitely fast (as √t), which needs far shorter spans just there. */
const MAX_IK_SUBDIVISION = 12;
const MAX_PLANNED_SAMPLES = 20_000;
const MAX_PROBES = 250_000;
interface BakeSample {
  readonly time: number;
  readonly frame: AnimationPreview;
}
function plan(asset: RuntimeAsset, options: BakeOptions, measureFixed: boolean, inspect?: (frame: AnimationPreview) => void) {
  const base = timeline(asset, options), { board, clip, start, end, jumps, fixedTimes } = base;
  const pivots = rotationPivots(board,clip), placedMotion = componentsMove(board.scene.root, boardLibrary(asset), start);
  const at = (time: number, before = false): BakeSample => {
    const frame = evaluateRuntimeClip(asset, board.id, clip.id, time, false, before);
    if (!before) inspect?.(frame);
    return { time, frame };
  };
  let maxDeviation = 0, maxOpacityDeviation = 0, worst = start, probes = 0;
  const tolerance = options.tolerance ?? Infinity, opacityTolerance = options.opacityTolerance ?? 1 / 255;
  if (options.tolerance !== undefined) {
    if (!Number.isFinite(tolerance) || tolerance <= 0) throw new Error('Tolerance must be a positive number of artboard units');
    if (!Number.isFinite(opacityTolerance) || opacityTolerance <= 0 || opacityTolerance > 1) throw new Error('Opacity tolerance must be within (0, 1]');
  }
  const samples = [at(start)];
  const rotations = clip.tracks.filter(track => track.property === 'rotation');
  const maxSubdivision = (placedMotion ? asset.artboards : [board]).some(({ rig }) => rig.bones.some(bone => bone.ik)) ? MAX_IK_SUBDIVISION : MAX_SUBDIVISION;
  const test = (a: BakeSample, b: BakeSample, intervals: number) => {
    let geometry = 0, opacity = 0, time = a.time;
    const count = intervals * CHECKS_PER_INTERVAL;
    for (let k = 1; k < count; k++) {
      const fraction = k / count;
      const t = a.time + (b.time - a.time) * fraction;
      if (t <= a.time || t >= b.time) continue;
      if (++probes > MAX_PROBES) throw new Error('Too many fidelity checks; shorten the range or lower the sample rate');
      const d = deviation(board, pivots, a.frame, b.frame, fraction, at(t).frame);
      if (!Number.isFinite(d.geometry) || !Number.isFinite(d.opacity)) throw new Error('Could not measure SVG fidelity for this clip');
      if (d.geometry > geometry) { geometry = d.geometry; time = t; }
      opacity = Math.max(opacity, d.opacity);
      if (options.tolerance !== undefined && (geometry > tolerance || opacity > opacityTolerance || d.color > COLOR_TOLERANCE)) return false;
    }
    if (geometry > maxDeviation) { maxDeviation = geometry; worst = time; }
    maxOpacityDeviation = Math.max(maxOpacityDeviation, opacity);
    return true;
  };
  const retain = (sample: BakeSample) => {
    if (options.tolerance !== undefined && samples.length >= MAX_PLANNED_SAMPLES) {
      throw new Error('Tolerance needs too many samples; raise it or shorten the range');
    }
    samples.push(sample);
  };
  const split = (a: BakeSample, b: BakeSample, intervals: number, depth = 0): void => {
    // Transforms contain wrapped angles. Bound the authored angle change before checking sampled matrices.
    const turn = rotations.reduce((total, { keys }) => total
      + Math.abs(sampleTrack(keys, b.time, jumps.has(b.time)) - sampleTrack(keys, a.time)), 0);
    if (turn <= Math.PI / 2 && test(a, b, intervals)) { retain(b); return; }
    const left = Math.max(1, Math.floor(intervals / 2)), right = Math.max(1, intervals - left);
    const middle = a.time + (b.time - a.time) * (left / (left + right));
    if (depth >= maxSubdivision || middle === a.time || middle === b.time) {
      throw new Error(`SVG tolerance could not be met near ${middle.toPrecision(6)} s. Raise the tolerance or sample rate.`);
    }
    const m = at(middle), nextDepth = depth + Number(intervals === 1);
    split(a, m, left, nextDepth);
    split(m, b, right, nextDepth);
  };
  const boundaries = options.tolerance === undefined ? fixedTimes : base.anchors;
  if (options.tolerance !== undefined && boundaries.length + jumps.size > MAX_PLANNED_SAMPLES) {
    throw new Error('The selected range contains too many authored samples; shorten the range');
  }
  for (const time of boundaries.slice(1)) {
    const a = samples.at(-1)!;
    const jump = jumps.has(time);
    if (options.tolerance === undefined) {
      const b = at(time, jump);
      if (measureFixed) test(a, b, 1);
      retain(b);
    } else {
      // No track crosses a key inside this span. Equal endpoints then prove a held pose.
      const held = !placedMotion && clip.tracks.every(track => sampleTrack(track.keys, a.time, false, track.property) === sampleTrack(track.keys, time, jump, track.property));
      if (held) retain({ time, frame: a.frame });
      else split(a, at(time, jump), Math.max(1, Math.ceil((time - a.time) * (options.fps ?? 30))));
    }
    // SMIL skips the zero-length interval at a step's shared keyTime.
    if (jump) retain(at(time));
  }
  const fidelity: Omit<BakeFidelity, 'outlineDeviation'> = { maxDeviation, maxOpacityDeviation, at: worst, samples: samples.length,
    fixedSamples: fixedTimes.length + jumps.size };
  return { board, start, end, samples, fidelity, pivots };
}

function renderPlan({ board, start, end, samples, pivots }: ReturnType<typeof plan>, options: BakeOptions, report?: (deviation: number) => void): string {
  const { digits, prefix } = settings(options);
  const duration = end - start;
  // Unwrapped evaluation: the last sample is the pose AT the range end. Looping SMIL then restarts
  // at the first value, matching the runtime's half-open [0,duration) wrap.
  const keyTimes = samples.map(({ time }) => (time - start) / duration).join(';');
  const timing = ` begin="0s" dur="${duration}s" ${options.loop ?? true ? 'repeatCount="indefinite"' : 'fill="freeze"'}`;
  return new Baker(board, samples.map(sample => sample.frame), keyTimes, timing, digits, prefix, frameHeader(board, options),pivots,outlineBudget(options, report)).document();
}

/** Self-contained SMIL SVG of one clip range. Static attributes hold the first frame. */
export function bakeAnimatedSvg(asset: RuntimeAsset, options: BakeOptions): string {
  return renderPlan(plan(asset, options, false), options);
}

/** Produces the SVG and its interpolation measurements from the same evaluated samples. */
export function bakeSvgWithFidelity(asset: RuntimeAsset, options: BakeOptions, inspect?: (frame: AnimationPreview) => void): { svg: string; fidelity: BakeFidelity } {
  const result = plan(asset, options, true, inspect);
  let outlineDeviation = 0;
  const svg = renderPlan(result, options, value => { outlineDeviation = Math.max(outlineDeviation, value); });
  return { svg, fidelity: { ...result.fidelity, outlineDeviation } };
}

/** Static SVG of one evaluated frame (rest pose by default): the poster / reduced-motion fallback. */
export function bakePosterSvg(asset: RuntimeAsset, options: PosterOptions = {}): string {
  const board = resolveBoard(asset, options.artboard);
  const { digits, prefix } = settings(options);
  const clipId = options.clip === undefined || options.clip === null ? null : resolveClip(board, options.clip).id;
  const time = options.time ?? 0;
  if (!Number.isFinite(time)) throw new Error('Poster time must be finite');
  return new Baker(board, [evaluateRuntimeClip(asset, board.id, clipId, time, false)], '', '', digits, prefix,
    frameHeader(board, options), undefined, outlineBudget(options)).document();
}

/** Markup of a placed artboard at one moment, for showing it on the editor's stage. */
export function componentSvg({ board, frame }: ComponentFrame, idPrefix: string): string {
  return new Baker(board, [frame], '', '', 6, idPrefix, frameHeader(board, {})).document();
}

/** Measured interpolation error for the output's sample set, excluding coordinate rounding. */
export function bakeFidelity(asset: RuntimeAsset, options: BakeOptions): BakeFidelity {
  return bakeSvgWithFidelity(asset, options).fidelity;
}
