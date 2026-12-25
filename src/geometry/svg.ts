import type { Point } from '../math/affine.ts';
import type { EvaluatedShape } from './contours.ts';

function xml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character]!);
}

function coordinate(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Path coordinates must be finite');
  // toFixed avoids multiplication overflow for large, but finite coordinates.
  const rounded = value.toFixed(6);
  return rounded.includes('.') ? rounded.replace(/\.?0+$/, '').replace(/^-0$/, '0') : rounded;
}

/** Fixed command topology: one M, subsequent L commands, then Z per contour. */
export function serializePath(contours: readonly (readonly Point[])[]): string {
  if (contours.length === 0) throw new Error('A shape requires at least one contour');
  return contours.map(contour => {
    if (contour.length < 3) throw new Error('A contour requires at least 3 points');
    return contour.map((point, index) =>
      `${index === 0 ? 'M' : 'L'}${coordinate(point.x)} ${coordinate(point.y)}`,
    ).join(' ') + ' Z';
  }).join(' ');
}

/** Rest turn angles above this stay sharp corners instead of being rounded. */
const SMOOTH_CORNER_ANGLE = Math.PI / 5;
const restCorners = new WeakMap<readonly Point[], readonly boolean[]>();
/** Which samples of a rest ring are corners. Rest rings never change, so every pose shares one answer. */
export function ringCorners(ring: readonly Point[]): readonly boolean[] {
  let corners = restCorners.get(ring);
  if (!corners) {
    const n = ring.length;
    corners = ring.map((point, index) => {
      const a = ring[(index - 1 + n) % n]!, b = ring[(index + 1) % n]!;
      const turn = Math.atan2(b.y - point.y, b.x - point.x) - Math.atan2(point.y - a.y, point.x - a.x);
      return Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn))) > SMOOTH_CORNER_ANGLE;
    });
    restCorners.set(ring, corners);
  }
  return corners;
}

/** Handle length at each sample: the cubic between two samples has its handles at `p + t` and `q - s`. Zero at corners. */
export function ringTangents(ring: readonly Point[], rest: readonly Point[]): readonly Point[] {
  const n = ring.length, corners = ringCorners(rest);
  return ring.map((_, index) => {
    if (corners[index]) return { x: 0, y: 0 };
    const a = ring[(index - 1 + n) % n]!, b = ring[(index + 1) % n]!;
    return { x: (b.x - a.x) / 6, y: (b.y - a.y) / 6 };
  });
}

/** Smooth closed contours with uniform Catmull-Rom cubics through every sample.
 * Fixed command topology: one M, one C per sample, then Z. Corners come from `rest`
 * (same ring/sample counts) so they cannot pop between poses. */
export function smoothPath(contours: readonly (readonly Point[])[], rest: readonly (readonly Point[])[] = contours): string {
  if (contours.length === 0) throw new Error('A shape requires at least one contour');
  if (rest.length !== contours.length) throw new Error('Rest contours must match evaluated contours');
  return contours.map((ring, r) => {
    const n = ring.length, base = rest[r]!;
    if (n < 3) throw new Error('A contour requires at least 3 points');
    if (base.length !== n) throw new Error('Rest contours must match evaluated contours');
    const tangents = ringTangents(ring, base);
    let d = `M${coordinate(ring[0]!.x)} ${coordinate(ring[0]!.y)}`;
    for (let index = 0; index < n; index++) {
      const next = (index + 1) % n, p = ring[index]!, q = ring[next]!, t0 = tangents[index]!, t1 = tangents[next]!;
      d += ` C${coordinate(p.x + t0.x)} ${coordinate(p.y + t0.y)} ${coordinate(q.x - t1.x)} ${coordinate(q.y - t1.y)} ${coordinate(q.x)} ${coordinate(q.y)}`;
    }
    return d + ' Z';
  }).join(' ');
}

function dimensions(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('SVG dimensions must be finite and positive');
  }
}

function validateShapes(shapes: readonly EvaluatedShape[]): void {
  const ids = new Set<string>();
  for (const shape of shapes) {
    if (typeof shape.id !== 'string' || shape.id.length === 0 || ids.has(shape.id)) {
      throw new Error('Shape IDs must be nonempty and unique');
    }
    ids.add(shape.id);
    if (!/^#[0-9a-fA-F]{6}$/.test(shape.fill)) {
      throw new Error('Shape fill must be a solid #rrggbb color');
    }
  }
}

// Encode every code point, rather than only unsafe characters, to avoid collisions.
function attributes(shape: EvaluatedShape): string {
  const id = 'shape-' + Array.from(shape.id, character => character.codePointAt(0)!.toString(16)).join('-');
  return `id="${xml(id)}" fill="${xml(shape.fill)}" fill-rule="evenodd"`;
}

export function svgFrame(shapes: readonly EvaluatedShape[], width: number, height: number): string {
  dimensions(width, height);
  validateShapes(shapes);
  const paths = shapes.map(shape => `<path ${attributes(shape)} d="${xml(serializePath(shape.contours))}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` + paths.join('') + '</svg>';
}

/** Samples include their repeated endpoint; n samples span n - 1 equal intervals. */
export function animatedSvg(
  frames: readonly (readonly EvaluatedShape[])[],
  width: number,
  height: number,
  durationSeconds: number,
): string {
  dimensions(width, height);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Animation duration must be finite and positive');
  }
  if (frames.length < 2) throw new Error('Animation requires at least 2 frames');
  const first = frames[0]!;
  // Validate all samples before creating the document, including the last sample.
  for (const frame of frames) {
    validateShapes(frame);
    if (frame.length !== first.length) throw new Error('Animation shape topology must match');
    for (let index = 0; index < first.length; index++) {
      const shape = frame[index]!;
      const reference = first[index]!;
      if (shape.id !== reference.id || shape.fill !== reference.fill ||
          shape.contours.length !== reference.contours.length ||
          shape.contours.some((contour, contourIndex) => contour.length !== reference.contours[contourIndex]!.length)) {
        throw new Error('Animation IDs, order, fill and contour topology must match');
      }
    }
  }
  const paths = first.map((shape, index) => {
    const values = frames.map(frame => serializePath(frame[index]!.contours));
    return `<path ${attributes(shape)} d="${xml(values[0]!)}"><animate attributeName="d" dur="${durationSeconds}s" repeatCount="indefinite" calcMode="linear" values="${xml(values.join(';'))}"/></path>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` + paths.join('') + '</svg>';
}
