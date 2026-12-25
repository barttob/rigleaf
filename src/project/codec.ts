import { animationDefaults } from '../animation/authoring.ts';
import { compileAnimation, isPivotProperty, isSettledProperty, isShapeProperty, MAX_CLIP_EVENT_NAME, MAX_EASING_Y, MIN_EASING_Y, settledName, valueProblem } from '../animation/clips.ts';
import type { AnimationClip, Easing, Keyframe, Track } from '../animation/clips.ts';
import { POINTER_EVENTS, STATE_MACHINE_LIMITS, validateStateMachine } from '../animation/state-machine.ts';
import type { StateGraph, StateMachine, TransitionCondition } from '../animation/state-machine.ts';
import type { ContourSample } from '../geometry/contours.ts';
import { assertDisjointParts } from '../geometry/deformation.ts';
import { MAX_SHAPE_KEYS, shapesMatch } from '../geometry/shape-keys.ts';
import type { PathCommand } from '../import/path.ts';
import { inverse } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import { evaluateRig } from '../rig/authoring.ts';
import type { RigBone, RigState } from '../rig/authoring.ts';
import { evaluateRigid } from '../rig/binding.ts';
import type { RigidBinding } from '../rig/binding.ts';
import { evaluateWeighted } from '../rig/weighted.ts';
import type { WeightedBinding, WeightedPart } from '../rig/weighted.ts';
import { COLOR_NAMES } from '../scene/color.ts';
import { COMPONENT_LIMITS, validateComponents } from '../scene/components.ts';
import type { ComponentInstance, GradientCoordinate, GroupNode, PaintStyle, SceneLinearGradient, SceneNode, ShapeKey, SvgScene } from '../scene/types.ts';
import { MAX_CAMERA_ZOOM, MIN_CAMERA_ZOOM, PROJECT_FORMAT, PROJECT_VERSION } from './types.ts';
import type { ProjectArtboard, ProjectEditor, ProjectFile } from './types.ts';

export const MAX_PROJECT_BYTES = 32 * 1024 * 1024;
export const MAX_PROJECT_CHARACTERS = 16 * 1024 * 1024;
/** Cumulative project budgets across all artboards, except explicitly per-binding limits. */
export const PROJECT_LIMITS = Object.freeze({
  depth: 96, values: 1_000_000, stringCharacters: 4_000_000, originalSource: 2_000_000,
  text: 65_536, id: 256, artboards: 256, nodes: 10_000, commands: 100_000, bones: 256,
  clips: 256, tracks: 8192, keys: 100_000, events: 4096, bindings: 10_000,
  samples: 16_384, samplesPerBinding: 1024, ringsPerBinding: 64,
  topologyWork: 8_388_608, reservations: 50_000, coordinate: 1_000_000_000,
});
const FORBIDDEN: Readonly<Record<string, true>> = { ['__proto__']: true, prototype: true, constructor: true } as const;
function fail(path: string, message: string): never { throw new Error(`${path}: ${message}`); }
function checked<T>(path: string, run: () => T): T {
  try { return run(); } catch (error) { return fail(path, error instanceof Error ? error.message : String(error)); }
}
function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(path, 'Expected an object');
  return value as Record<string, unknown>;
}
function fields(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const obj = record(value, path);
  for (const key of Object.keys(obj)) if (!required.includes(key) && !optional.includes(key)) fail(`${path}.${key}`, 'Unknown field');
  for (const key of required) if (!Object.hasOwn(obj, key)) fail(`${path}.${key}`, 'Missing required field');
  return obj;
}
function array(value: unknown, path: string, max: number): readonly unknown[] {
  if (!Array.isArray(value)) fail(path, 'Expected an array');
  if (value.length > max) fail(path, `Exceeds ${max} entries`);
  return value;
}
function text(value: unknown, path: string, max: number = PROJECT_LIMITS.text): string {
  if (typeof value !== 'string') fail(path, 'Expected a string');
  if (value.length > max) fail(path, `Exceeds ${max} characters`);
  return value;
}
function nonempty(value: unknown, path: string): string {
  const result = text(value, path);
  if (!result.trim()) fail(path, 'Must not be empty');
  return result;
}
function id(value: unknown, path: string): string {
  const result = text(value, path, PROJECT_LIMITS.id);
  if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(result) || Object.hasOwn(FORBIDDEN, result)) fail(path, 'Expected a safe nonempty local ID (letters, digits, _, ., :, -; no prototype names)');
  return result;
}
function nullableId(value: unknown, path: string): string | null { return value === null ? null : id(value, path); }
function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'Expected a boolean');
  return value;
}
function num(value: unknown, path: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'Expected a finite number');
  if (value < min || value > max) fail(path, `Must be within ${min}–${max}`);
  return value;
}
function positive(value: unknown, path: string, max = Infinity): number {
  const result = num(value, path, 0, max);
  if (result === 0) fail(path, 'Must be positive');
  return result;
}
function integer(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const result = num(value, path, min, max);
  if (!Number.isSafeInteger(result)) fail(path, 'Expected a safe integer');
  return result;
}
function choice<T extends string>(value: unknown, path: string, choices: readonly T[]): T {
  for (const item of choices) if (value === item) return item;
  return fail(path, `Expected ${choices.join(' or ')}`);
}
function coordinate(value: unknown, path: string): number { return num(value, path, -PROJECT_LIMITS.coordinate, PROJECT_LIMITS.coordinate); }
function matrix(value: unknown, path: string): Affine {
  const a = array(value, path, 6);
  if (a.length !== 6) fail(path, 'An affine matrix needs exactly six numbers');
  const result: Affine = [num(a[0], `${path}[0]`), num(a[1], `${path}[1]`), num(a[2], `${path}[2]`), num(a[3], `${path}[3]`), num(a[4], `${path}[4]`), num(a[5], `${path}[5]`)];
  checked(path, () => inverse(result));
  return result;
}
function unique(value: string, ids: Set<string>, path: string): string {
  if (ids.has(value)) fail(path, `Duplicate ID ${value}`);
  ids.add(value); return value;
}
function reference(value: string, ids: ReadonlySet<string>, path: string): string {
  if (!ids.has(value)) fail(path, `Unknown ID ${value}`);
  return value;
}
function byteLength(source: string): number {
  let bytes = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length && source.charCodeAt(i + 1) >= 0xdc00 && source.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
function sourceBounds(source: string): void {
  if (source.length > MAX_PROJECT_CHARACTERS) fail('$', `Project exceeds ${MAX_PROJECT_CHARACTERS} characters; reduce project size`);
  if (byteLength(source) > MAX_PROJECT_BYTES) fail('$', `Project exceeds ${MAX_PROJECT_BYTES} UTF-8 bytes; reduce project size`);
  let depth = 0, quoted = false, escaped = false, primitive = false, tokens = 0;
  for (const char of source) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; primitive = false; tokens++; }
    else if (char === '{' || char === '[') {
      primitive = false; tokens++;
      if (++depth > PROJECT_LIMITS.depth) fail('$', `JSON nesting exceeds ${PROJECT_LIMITS.depth}`);
    } else if (char === '}' || char === ']') { depth--; primitive = false; }
    else if (char === ',' || char === ':' || /\s/.test(char)) primitive = false;
    else if (!primitive) { primitive = true; tokens++; }
    // Object keys are also tokens: at most two tokens per validated JSON value.
    if (tokens > PROJECT_LIMITS.values * 2) fail('$', 'JSON allocation/token budget exceeded');
  }
}
/** Reject accessors/non-JSON objects before encode; bound all allocations before reconstruction. */
function inspect(value: unknown): void {
  let values = 0, strings = 0;
  const ancestors = new Set<object>();
  const visit = (item: unknown, path: string, depth: number): void => {
    if (++values > PROJECT_LIMITS.values) fail(path, `Total value budget exceeds ${PROJECT_LIMITS.values}`);
    if (depth > PROJECT_LIMITS.depth) fail(path, `Nesting exceeds ${PROJECT_LIMITS.depth}`);
    if (typeof item === 'string') {
      strings += item.length;
      if (strings > PROJECT_LIMITS.stringCharacters) fail(path, 'Cumulative string character budget exceeded');
    } else if (typeof item === 'number') num(item, path);
    else if (item !== null && typeof item === 'object') {
      if (ancestors.has(item)) fail(path, 'Cyclic objects cannot be saved');
      const proto: unknown = Object.getPrototypeOf(item);
      if (Array.isArray(item) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) fail(path, 'Expected a plain JSON object');
      if (Object.getOwnPropertySymbols(item).length) fail(path, 'Symbol fields cannot be saved');
      ancestors.add(item);
      const keys = Object.getOwnPropertyNames(item);
      if (keys.length > PROJECT_LIMITS.values - values + 1) fail(path, 'Total value budget exceeded');
      if (Array.isArray(item) && keys.length !== item.length + 1) fail(path, 'Arrays must be dense, with no extra fields');
      for (const key of keys) {
        if (Array.isArray(item) && key === 'length') continue;
        if (Object.hasOwn(FORBIDDEN, key)) fail(`${path}.${key}`, 'Prototype-pollution field is forbidden');
        if (Array.isArray(item) && !/^(?:0|[1-9]\d*)$/.test(key)) fail(`${path}.${key}`, 'Unexpected array field');
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail(`${path}.${key}`, 'Expected an enumerable data field, not an accessor');
        strings += key.length;
        if (strings > PROJECT_LIMITS.stringCharacters) fail(path, 'Cumulative string character budget exceeded');
        visit(descriptor.value, `${path}.${key}`, depth + 1);
      }
      ancestors.delete(item);
    } else if (item !== null && typeof item !== 'boolean') fail(path, 'Expected JSON data');
  };
  visit(value, '$', 0);
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/** Restricted solid grammar, independent of DOM/CSS parsers; never accepts resource syntax. */
function solid(value: unknown, path: string): string {
  const raw = text(value, path, 256), lower = raw.toLowerCase();
  if (COLOR_NAMES.has(lower) || /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(raw)) return raw;
  const match = /^(rgb|rgba|hsl|hsla)\(([\d\s.,%+eE/\-a-z]+)\)$/i.exec(raw);
  if (!match) fail(path, 'Expected a safe solid hex, named, rgb/rgba or hsl/hsla paint; resources, variables, escapes and context paints are forbidden');
  const body = match[2]!.trim();
  let components: string[], alpha: string | undefined;
  if (body.includes(',')) {
    if (body.includes('/')) fail(path, 'Invalid solid color components');
    components = body.split(',').map(part => part.trim());
    if (components.length === 4) alpha = components.pop();
  } else {
    const parts = body.split('/');
    if (parts.length > 2) fail(path, 'Invalid solid color alpha');
    components = parts[0]!.trim().split(/\s+/);
    alpha = parts[1]?.trim();
  }
  const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const component = (token: string, percent: boolean): boolean => {
    const numeric = percent && token.endsWith('%') ? token.slice(0, -1) : token;
    return number.test(numeric) && Number.isFinite(Number(numeric));
  };
  if (components.length !== 3 || (alpha !== undefined && !component(alpha, true))) fail(path, 'Invalid solid color components');
  if (match[1]!.toLowerCase().startsWith('rgb')) {
    if (!components.every(token => component(token, true))) fail(path, 'Invalid RGB color component');
    if (body.includes(',') && !components.every(token => token.endsWith('%') === components[0]!.endsWith('%'))) fail(path, 'Legacy RGB channels must use matching units');
  } else {
    if (!component(components[0]!.replace(/(?:deg|grad|rad|turn)$/i, ''), false) || !components.slice(1).every(token => token.endsWith('%') && component(token, true))) fail(path, 'HSL requires a numeric hue and percentage saturation/lightness');
  }
  return raw;
}
function paint(value: unknown, path: string, gradients?: ReadonlySet<string>): PaintStyle {
  const p = fields(value, path, ['fill','stroke','fillRule','fillOpacity','strokeOpacity','strokeWidth','lineCap','lineJoin','miterLimit','dashArray','dashOffset']);
  const dashArray = array(p.dashArray, `${path}.dashArray`, 1024).map((v, i) => num(v, `${path}.dashArray[${i}]`, 0, PROJECT_LIMITS.coordinate));
  const color = (value: unknown, at: string): string | null => {
    if (value === null) return null;
    if (gradients && typeof value === 'string') {
      const match = /^url\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)$/.exec(value);
      if (match) { reference(id(match[1], at), gradients, at); return value; }
    }
    return solid(value, at);
  };
  return { fill: color(p.fill, `${path}.fill`), stroke: color(p.stroke, `${path}.stroke`),
    fillRule: choice(p.fillRule, `${path}.fillRule`, ['nonzero','evenodd']), fillOpacity: num(p.fillOpacity, `${path}.fillOpacity`, 0, 1), strokeOpacity: num(p.strokeOpacity, `${path}.strokeOpacity`, 0, 1),
    strokeWidth: num(p.strokeWidth, `${path}.strokeWidth`, 0, PROJECT_LIMITS.coordinate), lineCap: choice(p.lineCap, `${path}.lineCap`, ['butt','round','square']), lineJoin: choice(p.lineJoin, `${path}.lineJoin`, ['miter','round','bevel']),
    miterLimit: num(p.miterLimit, `${path}.miterLimit`, 1, PROJECT_LIMITS.coordinate), dashArray, dashOffset: coordinate(p.dashOffset, `${path}.dashOffset`) };
}
class Budget {
  readonly totals = { nodes: 0, commands: 0, bones: 0, clips: 0, tracks: 0, keys: 0, events: 0, bindings: 0, samples: 0, topologyWork: 0, reservations: 0, originalSource: 0 };
  add(key: keyof Budget['totals'], amount: number, path: string, label: string): void {
    this.totals[key] += amount;
    if (this.totals[key] > PROJECT_LIMITS[key]) fail(path, `Cumulative ${label} budget exceeded`);
  }
}
function counter(next: number, ids: Iterable<string>, prefix: string, path: string): void {
  for (const current of ids) {
    const suffix = current.startsWith(prefix) ? current.slice(prefix.length) : '';
    if (/^\d+$/.test(suffix) && (!Number.isSafeInteger(Number(suffix)) || Number(suffix) >= next)) fail(path, `Counter must exceed reserved ${current} so IDs are never reused`);
  }
}
class Reader {
  readonly budget: Budget;
  readonly legacy: boolean;
  constructor(budget: Budget, legacy = false) { this.budget = budget; this.legacy = legacy; }
  nodes = new Map<string, SceneNode>();
  allNodeIds = new Set<string>();
  clippedNodes = new Set<string>();
  clipPaths = new Set<string>();
  gradients = new Set<string>();
  bones = new Set<string>();
  clipIds = new Set<string>();
  bound = new Set<string>();
  commandsAt(value: unknown, path: string): PathCommand[] {
    const values = array(value, path, PROJECT_LIMITS.commands);
    this.budget.add('commands', values.length, path, 'path command');
    let started = false;
    return values.map((value, i): PathCommand => {
      const at = `${path}[${i}]`, obj = record(value, at);
      const type = choice(obj.type, `${at}.type`, ['M','L','C','Q','A','Z']);
      if (!started && type !== 'M') fail(at, 'A normalized path must start with M');
      if (type === 'Z') { fields(obj, at, ['type']); return { type }; }
      started = true;
      const extra = type === 'C' ? ['x1','y1','x2','y2'] : type === 'Q' ? ['x1','y1'] : type === 'A' ? ['rx','ry','rotation','largeArc','sweep'] : [];
      fields(obj, at, ['type','x','y', ...extra]);
      const x = coordinate(obj.x, `${at}.x`), y = coordinate(obj.y, `${at}.y`);
      if (type === 'M' || type === 'L') return { type, x, y };
      if (type === 'A') return { type, x, y, rx: num(obj.rx, `${at}.rx`, 0, PROJECT_LIMITS.coordinate), ry: num(obj.ry, `${at}.ry`, 0, PROJECT_LIMITS.coordinate), rotation: coordinate(obj.rotation, `${at}.rotation`), largeArc: bool(obj.largeArc, `${at}.largeArc`), sweep: bool(obj.sweep, `${at}.sweep`) };
      const x1 = coordinate(obj.x1, `${at}.x1`), y1 = coordinate(obj.y1, `${at}.y1`);
      if (type === 'Q') return { type, x, y, x1, y1 };
      return { type, x, y, x1, y1, x2: coordinate(obj.x2, `${at}.x2`), y2: coordinate(obj.y2, `${at}.y2`) };
    });
  }
  /** Only its own shape; `validateComponents` checks references once all artboards are read. */
  component(node: Record<string, unknown>, path: string): ComponentInstance {
    if (Array.isArray(node.children) && node.children.length) fail(path, 'A layer that shows an artboard cannot have layers of its own');
    const c = fields(node.component, path, ['artboardId','clip','loop','speed','start'], ['states']), name = STATE_MACHINE_LIMITS.name;
    const states = Object.hasOwn(c, 'states') ? { links: array(fields(c.states, `${path}.states`, ['links']).links, `${path}.states.links`, STATE_MACHINE_LIMITS.inputs).map((value, i) => {
      const at = `${path}.states.links[${i}]`, link = fields(value, at, ['from','to']);
      return { from: text(link.from, `${at}.from`, name), to: text(link.to, `${at}.to`, name) };
    }) } : null;
    if (states && (c.clip !== null || c.start !== 0)) fail(path, 'A component that runs a state machine has no clip or start time of its own');
    return { artboardId: id(c.artboardId, `${path}.artboardId`), clip: nullableId(c.clip, `${path}.clip`), loop: bool(c.loop, `${path}.loop`),
      speed: positive(c.speed, `${path}.speed`, COMPONENT_LIMITS.speed), start: num(c.start, `${path}.start`, 0, COMPONENT_LIMITS.start), ...(states ? { states } : {}) };
  }
  outlinesAt(obj: Record<string, unknown>, path: string): { commands: PathCommand[]; shapes?: ShapeKey[] } {
    const commands = this.commandsAt(obj.commands, `${path}.commands`);
    if (!Object.hasOwn(obj, 'shapes')) return { commands };
    const at = `${path}.shapes`, used = new Set<string>();
    const shapes = array(obj.shapes, at, MAX_SHAPE_KEYS).map((value, i): ShapeKey => {
      const loc = `${at}[${i}]`, s = fields(value, loc, ['id','name','commands']);
      return { id: unique(id(s.id, `${loc}.id`), used, `${loc}.id`), name: nonempty(s.name, `${loc}.name`), commands: this.commandsAt(s.commands, `${loc}.commands`) };
    });
    if (!shapes.length) fail(at, 'Omit shapes instead of storing an empty list');
    if (!shapesMatch(commands, shapes)) fail(at, 'Every shape key needs the same M, L, C and Z commands as its path, in the same order');
    return { commands, shapes };
  }
  node(value: unknown, path: string, inheritedClip = false): SceneNode {
    this.budget.add('nodes', 1, path, 'scene node');
    const obj = record(value, path), kind = choice(obj.kind, `${path}.kind`, ['group','path']);
    fields(obj, path, ['id','sourceId','name','transform','opacity','visible','locked','paint','clipPath','kind', ...(kind === 'group' ? ['children'] : ['sourceKind','commands'])],
      kind === 'path' ? this.legacy ? ['keepBoundsWhenHidden'] : ['keepBoundsWhenHidden', 'shapes'] : this.legacy ? [] : ['component']);
    const nodeId = unique(id(obj.id, `${path}.id`), this.allNodeIds, `${path}.id`);
    const base = { id: nodeId, sourceId: obj.sourceId === null ? null : text(obj.sourceId, `${path}.sourceId`), name: text(obj.name, `${path}.name`), transform: matrix(obj.transform, `${path}.transform`), opacity: num(obj.opacity, `${path}.opacity`, 0, 1), visible: bool(obj.visible, `${path}.visible`), locked: bool(obj.locked, `${path}.locked`), paint: paint(obj.paint, `${path}.paint`, this.legacy ? undefined : this.gradients), clipPath: nullableId(obj.clipPath, `${path}.clipPath`) };
    if (base.clipPath !== null) reference(base.clipPath, this.clipPaths, `${path}.clipPath`);
    const clipped = inheritedClip || base.clipPath !== null;
    if (clipped) this.clippedNodes.add(nodeId);
    // Reserve before descending so the node count also bounds nested groups.
    const placeholder: GroupNode = { ...base, kind: 'group', children: [] };
    this.nodes.set(nodeId, placeholder);
    const result: SceneNode = kind === 'group' ? { ...base, kind, children: array(obj.children, `${path}.children`, PROJECT_LIMITS.nodes).map((v, i) => this.node(v, `${path}.children[${i}]`, clipped)),
        ...(Object.hasOwn(obj, 'component') ? { component: this.component(obj, `${path}.component`) } : {}) }
      : { ...base, kind, sourceKind: choice(obj.sourceKind, `${path}.sourceKind`, ['path','rect','circle','ellipse','line','polyline','polygon']), ...this.outlinesAt(obj, path),
        ...(Object.hasOwn(obj, 'keepBoundsWhenHidden') ? { keepBoundsWhenHidden: bool(obj.keepBoundsWhenHidden, `${path}.keepBoundsWhenHidden`) } : {}) };
    this.nodes.set(nodeId, result); return result;
  }
  scene(value: unknown, path: string): SvgScene {
    const obj = fields(value, path, ['width','height','viewBox','preserveAspectRatio','root','title','description','clipPaths'], this.legacy ? [] : ['linearGradients']);
    const view = fields(obj.viewBox, `${path}.viewBox`, ['minX','minY','width','height']);
    const clipPaths = array(obj.clipPaths, `${path}.clipPaths`, PROJECT_LIMITS.nodes).map((value, i) => {
      const at = `${path}.clipPaths[${i}]`, c = fields(value, at, ['id','sourceId','units','display','transform','shapes']);
      this.budget.add('nodes', 1, at, 'scene node');
      const clipId = unique(id(c.id, `${at}.id`), this.allNodeIds, `${at}.id`); this.clipPaths.add(clipId);
      return { id: clipId, sourceId: text(c.sourceId, `${at}.sourceId`), units: choice(c.units, `${at}.units`, ['userSpaceOnUse','objectBoundingBox']), display: bool(c.display, `${at}.display`), transform: matrix(c.transform, `${at}.transform`), shapes: array(c.shapes, `${at}.shapes`, PROJECT_LIMITS.nodes).map((value, j) => {
        const loc = `${at}.shapes[${j}]`, s = fields(value, loc, ['transform','commands','clipRule','visible']);
        this.budget.add('nodes', 1, loc, 'scene node');
        return { transform: matrix(s.transform, `${loc}.transform`), commands: this.commandsAt(s.commands, `${loc}.commands`), clipRule: choice(s.clipRule, `${loc}.clipRule`, ['nonzero','evenodd']), visible: bool(s.visible, `${loc}.visible`) };
      }) };
    });
    let linearGradients: SceneLinearGradient[] | undefined;
    if (Object.hasOwn(obj, 'linearGradients')) {
      linearGradients = array(obj.linearGradients, `${path}.linearGradients`, PROJECT_LIMITS.nodes).map((value, i) => {
        const at = `${path}.linearGradients[${i}]`, g = fields(value, at, ['id','sourceId','units','transform','x1','y1','x2','y2','stops']);
        this.budget.add('nodes', 1, at, 'scene node');
        const gradientId = unique(id(g.id, `${at}.id`), this.allNodeIds, `${at}.id`); this.gradients.add(gradientId);
        const coordinateAt = (value: unknown, loc: string): GradientCoordinate => {
          const c = fields(value, loc, ['value','unit']);
          return { value: coordinate(c.value, `${loc}.value`), unit: choice(c.unit, `${loc}.unit`, ['number','percent']) };
        };
        const components = array(g.transform, `${at}.transform`, 6);
        if (components.length !== 6) fail(`${at}.transform`, 'A gradient transform needs exactly six finite numbers');
        const transform: Affine = [num(components[0], `${at}.transform[0]`),num(components[1], `${at}.transform[1]`),num(components[2], `${at}.transform[2]`),num(components[3], `${at}.transform[3]`),num(components[4], `${at}.transform[4]`),num(components[5], `${at}.transform[5]`)];
        let previous = 0;
        const stops = array(g.stops, `${at}.stops`, PROJECT_LIMITS.nodes).map((value, j) => {
          const loc = `${at}.stops[${j}]`, s = fields(value, loc, ['offset','color','opacity']);
          this.budget.add('nodes', 1, loc, 'scene node');
          const offset = num(s.offset, `${loc}.offset`, previous, 1); previous = offset;
          return { offset, color: solid(s.color, `${loc}.color`), opacity: num(s.opacity, `${loc}.opacity`, 0, 1) };
        });
        if (!stops.length) fail(`${at}.stops`, 'A static linear gradient requires at least one stop');
        return { id: gradientId, sourceId: id(g.sourceId, `${at}.sourceId`), units: choice(g.units, `${at}.units`, ['userSpaceOnUse','objectBoundingBox']), transform,
          x1: coordinateAt(g.x1, `${at}.x1`), y1: coordinateAt(g.y1, `${at}.y1`), x2: coordinateAt(g.x2, `${at}.x2`), y2: coordinateAt(g.y2, `${at}.y2`), stops };
      });
    }
    const root = this.node(obj.root, `${path}.root`);
    if (root.kind !== 'group') fail(`${path}.root.kind`, 'Scene root must be a group');
    if (root.component) fail(`${path}.root.component`, 'The scene root cannot show another artboard');
    const aspect = text(obj.preserveAspectRatio, `${path}.preserveAspectRatio`, 64);
    if (!/^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max) (?:meet|slice))$/.test(aspect)) fail(`${path}.preserveAspectRatio`, 'Expected normalized none or xMin/Mid/MaxYMin/Mid/Max meet/slice');
    return { width: positive(obj.width, `${path}.width`, PROJECT_LIMITS.coordinate), height: positive(obj.height, `${path}.height`, PROJECT_LIMITS.coordinate), viewBox: { minX: coordinate(view.minX, `${path}.viewBox.minX`), minY: coordinate(view.minY, `${path}.viewBox.minY`), width: positive(view.width, `${path}.viewBox.width`, PROJECT_LIMITS.coordinate), height: positive(view.height, `${path}.viewBox.height`, PROJECT_LIMITS.coordinate) }, preserveAspectRatio: aspect, root, title: text(obj.title, `${path}.title`), description: text(obj.description, `${path}.description`), clipPaths, ...(linearGradients === undefined ? {} : { linearGradients }) };
  }
  rig(value: unknown, path: string): RigState {
    const obj = fields(value, path, ['bones','pose']);
    const values = array(obj.bones, `${path}.bones`, PROJECT_LIMITS.bones);
    this.budget.add('bones', values.length, `${path}.bones`, 'bone');
    const bones = values.map((value, i) => {
      const at = `${path}.bones[${i}]`, b = fields(value, at, ['id','name','parentId','length','restLocal'], this.legacy ? [] : ['influence','ik']);
      let influence: RigBone['influence'];
      if (Object.hasOwn(b, 'influence')) {
        const loc = `${at}.influence`, inf = fields(b.influence, loc, ['range','softness']);
        influence = { range: positive(inf.range, `${loc}.range`, PROJECT_LIMITS.coordinate), softness: num(inf.softness, `${loc}.softness`, 0, 1) };
      }
      let ik: RigBone['ik'];
      if (Object.hasOwn(b, 'ik')) {
        const loc = `${at}.ik`, settings = fields(b.ik, loc, ['targetId','bend'], ['mix']);
        if (settings.bend !== 1 && settings.bend !== -1) fail(`${loc}.bend`, 'Expected 1 or -1');
        ik = { targetId: id(settings.targetId, `${loc}.targetId`), bend: settings.bend,
          ...(Object.hasOwn(settings, 'mix') ? { mix: num(settings.mix, `${loc}.mix`, 0, 1) } : {}) };
      }
      return { id: unique(id(b.id, `${at}.id`), this.bones, `${at}.id`), name: nonempty(b.name, `${at}.name`), parentId: nullableId(b.parentId, `${at}.parentId`), length: positive(b.length, `${at}.length`, PROJECT_LIMITS.coordinate), restLocal: matrix(b.restLocal, `${at}.restLocal`), ...(influence === undefined ? {} : { influence }), ...(ik === undefined ? {} : { ik }) };
    });
    for (const [i, bone] of bones.entries()) if (bone.ik) reference(bone.ik.targetId, this.bones, `${path}.bones[${i}].ik.targetId`);
    const parents = new Map(bones.map(b => [b.id, b.parentId]));
    for (let i = 0; i < bones.length; i++) {
      const b = bones[i]!, seen = new Set([b.id]); let parent = b.parentId;
      while (parent !== null) {
        reference(parent, this.bones, `${path}.bones[${i}].parentId`);
        if (seen.has(parent)) fail(`${path}.bones[${i}].parentId`, 'Bone hierarchy contains a cycle');
        seen.add(parent); parent = parents.get(parent)!;
      }
    }
    const source = record(obj.pose, `${path}.pose`), pose: Record<string, Affine> = {};
    for (const key of Object.keys(source)) {
      reference(id(key, `${path}.pose.${key}`), this.bones, `${path}.pose.${key}`);
      pose[key] = matrix(source[key], `${path}.pose.${key}`);
    }
    for (const bone of bones) if (!Object.hasOwn(pose, bone.id)) fail(`${path}.pose.${bone.id}`, 'Missing bone pose');
    const result = { bones, pose };
    checked(`${path} (setup)`, () => evaluateRig(result, 'setup'));
    checked(`${path} (pose)`, () => evaluateRig(result, 'pose'));
    return result;
  }
  boundNode(value: unknown, path: string, scene: SvgScene, weighted: boolean): string {
    const nodeId = id(value, path);
    if (!this.nodes.has(nodeId)) fail(path, `Unknown bound artwork ${nodeId}`);
    if (nodeId === scene.root.id) fail(path, 'The scene root cannot be bound');
    if (this.bound.has(nodeId)) fail(path, 'A node may have only one rigid or weighted binding');
    if (weighted && this.nodes.get(nodeId)!.kind !== 'path') fail(path, 'Weighted bindings require a path node');
    if (weighted && this.clippedNodes.has(nodeId)) fail(path, 'Weighted deformation does not support clipped artwork or clipped ancestors');
    this.bound.add(nodeId); return nodeId;
  }
  rigid(value: unknown, path: string, scene: SvgScene): RigidBinding[] {
    const values = array(value, path, PROJECT_LIMITS.bindings);
    this.budget.add('bindings', values.length, path, 'binding');
    return values.map((value, i) => {
      const at = `${path}[${i}]`, b = fields(value, at, ['nodeId','boneId','inverseBind','bindWorld']);
      return { nodeId: this.boundNode(b.nodeId, `${at}.nodeId`, scene, false), boneId: reference(id(b.boneId, `${at}.boneId`), this.bones, `${at}.boneId`), inverseBind: matrix(b.inverseBind, `${at}.inverseBind`), bindWorld: matrix(b.bindWorld, `${at}.bindWorld`) };
    });
  }
  weighted(value: unknown, path: string, scene: SvgScene, rig: RigState): WeightedBinding[] {
    const values = array(value, path, PROJECT_LIMITS.bindings);
    this.budget.add('bindings', values.length, path, 'binding');
    return values.map((value, i) => {
      const at = `${path}[${i}]`, b = fields(value, at, ['nodeId','spacing','boneIds','inverseBinds','parts','warnings'], this.legacy ? [] : ['automatic','manual']);
      const nodeId = this.boundNode(b.nodeId, `${at}.nodeId`, scene, true), palette = new Set<string>();
      const boneIds = array(b.boneIds, `${at}.boneIds`, PROJECT_LIMITS.bones).map((v, j) => unique(reference(id(v, `${at}.boneIds[${j}]`), this.bones, `${at}.boneIds[${j}]`), palette, `${at}.boneIds[${j}]`));
      if (!boneIds.length) fail(`${at}.boneIds`, 'Weighted palette must not be empty');
      const inverseBinds = array(b.inverseBinds, `${at}.inverseBinds`, PROJECT_LIMITS.bones).map((v, j) => matrix(v, `${at}.inverseBinds[${j}]`));
      if (inverseBinds.length !== boneIds.length) fail(`${at}.inverseBinds`, 'Needs exactly one inverse bind per palette bone');
      let automatic: WeightedBinding['automatic'];
      if (Object.hasOwn(b, 'automatic')) {
        const loc = `${at}.automatic`, config = fields(b.automatic, loc, ['preset','bones'], ['blend']), settings = new Set<string>();
        automatic = {
          preset: choice(config.preset, `${loc}.preset`, ['tight','balanced','smooth']),
          ...(Object.hasOwn(config, 'blend') ? { blend: num(config.blend, `${loc}.blend`, 0, 1) } : {}),
          bones: array(config.bones, `${loc}.bones`, PROJECT_LIMITS.bones).map((value, j) => {
            const settingAt = `${loc}.bones[${j}]`, setting = fields(value, settingAt, ['boneId','range','softness']);
            return { boneId: unique(reference(id(setting.boneId, `${settingAt}.boneId`), palette, `${settingAt}.boneId`), settings, `${settingAt}.boneId`),
              range: positive(setting.range, `${settingAt}.range`, PROJECT_LIMITS.coordinate), softness: num(setting.softness, `${settingAt}.softness`, 0, 1) };
          }),
        };
      }
      let samples = 0, rings = 0;
      const parts: WeightedPart[] = array(b.parts, `${at}.parts`, PROJECT_LIMITS.ringsPerBinding).map((value, j) => {
        const loc = `${at}.parts[${j}]`, p = fields(value, loc, ['fill','opacity','contours'], this.legacy ? [] : ['layer','gradient']);
        const layer = Object.hasOwn(p, 'layer') ? choice(p.layer, `${loc}.layer`, ['fill','stroke']) : undefined;
        let gradient: WeightedPart['gradient'];
        let fill: string;
        if (Object.hasOwn(p, 'gradient')) {
          const gradAt = `${loc}.gradient`, g = fields(p.gradient, gradAt, ['id','x1','y1','x2','y2','stops','transform']);
          const gradientId = reference(id(g.id, `${gradAt}.id`), this.gradients, `${gradAt}.id`);
          fill = text(p.fill, `${loc}.fill`, PROJECT_LIMITS.id + 6);
          if (fill !== `url(#${gradientId})`) fail(`${loc}.fill`, 'Material paint must reference its exact normalized scene gradient');
          const node = this.nodes.get(nodeId)!;
          if (node.paint[layer === 'stroke' ? 'stroke' : 'fill'] !== fill) fail(`${loc}.gradient.id`, 'Material paint must match its authored fill/stroke layer');
          let previous = 0;
          const stops = array(g.stops, `${gradAt}.stops`, PROJECT_LIMITS.nodes).map((value, k) => {
            const stopAt = `${gradAt}.stops[${k}]`, s = fields(value, stopAt, ['offset','color','opacity']);
            this.budget.add('nodes', 1, stopAt, 'material gradient stop');
            const offset = num(s.offset, `${stopAt}.offset`, previous, 1); previous = offset;
            return { offset, color: solid(s.color, `${stopAt}.color`), opacity: num(s.opacity, `${stopAt}.opacity`, 0, 1) };
          });
          if (!stops.length) fail(`${gradAt}.stops`, 'A material gradient needs at least one stop');
          const components = array(g.transform, `${gradAt}.transform`, 6);
          if (components.length !== 6) fail(`${gradAt}.transform`, 'A material frame needs exactly six finite bounded numbers');
          const transform: Affine = [coordinate(components[0], `${gradAt}.transform[0]`),coordinate(components[1], `${gradAt}.transform[1]`),coordinate(components[2], `${gradAt}.transform[2]`),coordinate(components[3], `${gradAt}.transform[3]`),coordinate(components[4], `${gradAt}.transform[4]`),coordinate(components[5], `${gradAt}.transform[5]`)];
          gradient = { id: gradientId, x1: coordinate(g.x1, `${gradAt}.x1`), y1: coordinate(g.y1, `${gradAt}.y1`),
            x2: coordinate(g.x2, `${gradAt}.x2`), y2: coordinate(g.y2, `${gradAt}.y2`), stops, transform };
          const definition = scene.linearGradients!.find(definition => definition.id === gradientId)!;
          const coordinates = [gradient.x1,gradient.y1,gradient.x2,gradient.y2];
          const definitions = [definition.x1,definition.y1,definition.x2,definition.y2];
          // userSpace percentages were resolved against the bind-time viewport.
          // Resizing the artboard must not recapture or rewrite material paint.
          const differs = definitions.some((value, k) => value.unit === 'number' ? coordinates[k] !== value.value
            : definition.units === 'objectBoundingBox' && coordinates[k] !== value.value / 100);
          if (differs || stops.length !== definition.stops.length || stops.some((stop, k) => {
            const original = definition.stops[k]!;
            return stop.offset !== original.offset || stop.color !== original.color || stop.opacity !== original.opacity;
          })) fail(gradAt, 'Material gradient coordinates and stops must match the normalized scene definition');
        } else {
          fill = solid(p.fill, `${loc}.fill`);
          const node = this.nodes.get(nodeId)!;
          if (node.paint[layer === 'stroke' ? 'stroke' : 'fill']?.startsWith('url(')) fail(`${loc}.gradient`, 'Gradient-painted layers require captured material metadata');
        }
        const contours = array(p.contours, `${loc}.contours`, PROJECT_LIMITS.ringsPerBinding).map((value, k) => {
          const ringAt = `${loc}.contours[${k}]`;
          if (++rings > PROJECT_LIMITS.ringsPerBinding) fail(ringAt, 'Cumulative binding ring budget exceeded');
          const ring = array(value, ringAt, PROJECT_LIMITS.samplesPerBinding);
          if (ring.length < 3) fail(ringAt, 'A closed contour requires at least three samples without a duplicated endpoint');
          samples += ring.length;
          if (samples > PROJECT_LIMITS.samplesPerBinding) fail(ringAt, `Binding exceeds ${PROJECT_LIMITS.samplesPerBinding} samples`);
          this.budget.add('samples', ring.length, ringAt, 'contour sample');
          return ring.map((value, n): ContourSample => {
            const sampleAt = `${ringAt}[${n}]`, s = fields(value, sampleAt, ['point','influences']), point = fields(s.point, `${sampleAt}.point`, ['x','y']);
            const used = new Set<number>(); let sum = 0;
            const influences = array(s.influences, `${sampleAt}.influences`, 4).map((value, m) => {
              const infAt = `${sampleAt}.influences[${m}]`, inf = fields(value, infAt, ['bone','weight']);
              const bone = integer(inf.bone, `${infAt}.bone`, 0, boneIds.length - 1), weight = num(inf.weight, `${infAt}.weight`, 0, 1);
              if (used.has(bone)) fail(`${infAt}.bone`, 'Influences must reference distinct palette indices');
              used.add(bone); sum += weight; return { bone, weight };
            });
            if (!influences.length || Math.abs(sum - 1) > 1e-10) fail(`${sampleAt}.influences`, 'Needs 1–4 distinct normalized influences whose weights sum to 1; weights are never repaired');
            return { point: { x: coordinate(point.x, `${sampleAt}.point.x`), y: coordinate(point.y, `${sampleAt}.point.y`) }, influences };
          });
        });
        if (!contours.length) fail(`${loc}.contours`, 'Needs an outer ring');
        return { fill, opacity: num(p.opacity, `${loc}.opacity`, 0, 1), contours,
          ...(layer === undefined ? {} : { layer }), ...(gradient === undefined ? {} : { gradient }) };
      });
      if (!parts.length) fail(`${at}.parts`, 'Needs at least one filled part');
      this.budget.add('topologyWork', samples * samples, at, 'quadratic topology work');
      let manual: string[] | undefined;
      if (Object.hasOwn(b, 'manual')) {
        const seen = new Set<string>();
        manual = array(b.manual, `${at}.manual`, PROJECT_LIMITS.samplesPerBinding).map((v, j) => {
          const key = text(v, `${at}.manual[${j}]`, 32), match = /^(\d+):(\d+):(\d+)$/.exec(key);
          if (!match || !parts[Number(match[1])]?.contours[Number(match[2])]?.[Number(match[3])]) fail(`${at}.manual[${j}]`, 'Expected part:contour:vertex of an existing sample');
          return unique(key, seen, `${at}.manual[${j}]`);
        });
      }
      const result: WeightedBinding = { nodeId, spacing: num(b.spacing, `${at}.spacing`, 1, 128), boneIds, inverseBinds, parts, warnings: array(b.warnings, `${at}.warnings`, 1024).map((v, j) => text(v, `${at}.warnings[${j}]`)), ...(automatic === undefined ? {} : { automatic }), ...(manual === undefined ? {} : { manual }) };
      const setup = checked(`${at} (setup)`, () => evaluateWeighted(result, rig, 'setup'));
      checked(`${at}.parts`, () => assertDisjointParts(setup.parts));
      return result;
    });
  }
  clips(value: unknown, path: string): AnimationClip[] {
    const names = new Set<string>();
    const values = array(value, path, PROJECT_LIMITS.clips);
    this.budget.add('clips', values.length, path, 'animation clip');
    return values.map((value, i) => {
      const at = `${path}[${i}]`, c = fields(value, at, ['id','name','duration','tracks'], ['events']);
      const clipId = unique(id(c.id, `${at}.id`), this.clipIds, `${at}.id`), name = unique(nonempty(c.name, `${at}.name`), names, `${at}.name`), duration = positive(c.duration, `${at}.duration`), used = new Set<string>();
      const tracks = array(c.tracks, `${at}.tracks`, PROJECT_LIMITS.tracks).map((value, j): Track => {
        const loc = `${at}.tracks[${j}]`, t = fields(value, loc, ['target','id','property','keys'], ['pivot']);
        this.budget.add('tracks', 1, loc, 'animation track');
        const target = choice(t.target, `${loc}.target`, ['bone','artwork']), targetId = id(t.id, `${loc}.id`);
        if (target === 'bone') reference(targetId, this.bones, `${loc}.id`);
        else if (!this.nodes.has(targetId)) fail(`${loc}.id`, `Unknown artwork target ${targetId}`);
        const node = target === 'artwork' ? this.nodes.get(targetId) : undefined, shape = typeof t.property === 'string' && isShapeProperty(t.property) ? t.property : null;
        if (shape && !(node?.kind === 'path' && node.shapes?.some(({ id }) => shape === `shape:${id}`))) fail(`${loc}.property`, 'Unknown shape key');
        const property = shape ?? choice(t.property, `${loc}.property`, target === 'bone' ? ['x','y','rotation','scaleX','scaleY','ikMix'] as const : ['x','y','rotation','scaleX','scaleY','opacity','fill','stroke','order'] as const);
        unique(`${target}:${targetId}:${property}`, used, loc);
        let previous = -1;
        const keys = array(t.keys, `${loc}.keys`, PROJECT_LIMITS.keys).map((value, k): Keyframe => {
          const keyAt = `${loc}.keys[${k}]`, key = fields(value, keyAt, ['time','value'], ['easing']);
          this.budget.add('keys', 1, keyAt, 'animation key');
          const time = num(key.time, `${keyAt}.time`, 0, duration), v = num(key.value, `${keyAt}.value`), problem = valueProblem(property, v);
          if (problem) fail(`${keyAt}.value`, problem);
          if (time <= previous) fail(`${keyAt}.time`, 'Key times must increase strictly');
          previous = time;
          if (!Object.hasOwn(key, 'easing')) return { time, value: v };
          let easing: Easing;
          if (typeof key.easing === 'string') easing = choice(key.easing, `${keyAt}.easing`, ['linear','stepped'] as const);
          else {
            const e = fields(key.easing, `${keyAt}.easing`, ['kind','x1','y1','x2','y2']);
            easing = { kind: choice(e.kind, `${keyAt}.easing.kind`, ['cubic']), x1: num(e.x1, `${keyAt}.easing.x1`, 0, 1), y1: num(e.y1, `${keyAt}.easing.y1`, MIN_EASING_Y, MAX_EASING_Y), x2: num(e.x2, `${keyAt}.easing.x2`, 0, 1), y2: num(e.y2, `${keyAt}.easing.y2`, MIN_EASING_Y, MAX_EASING_Y) };
            if (isSettledProperty(property) && [easing.y1, easing.y2].some(value => value < 0 || value > 1)) fail(`${keyAt}.easing`, `${settledName(property)} easing cannot overshoot`);
          }
          return { time, value: v, easing };
        });
        if (!keys.length) fail(`${loc}.keys`, 'Tracks need at least one key');
        if (Object.hasOwn(t, 'pivot')) {
          const at = `${loc}.pivot`;
          if (target !== 'artwork' || !isPivotProperty(property)) fail(at, 'Only artwork rotation and scale tracks may have a pivot');
          const point = fields(t.pivot, at, ['x','y']);
          return { target, id: targetId, property, keys, pivot: { x: coordinate(point.x, `${at}.x`), y: coordinate(point.y, `${at}.y`) } };
        }
        if (target === 'bone') {
          if (property === 'opacity' || property === 'fill' || property === 'stroke' || property === 'order' || isShapeProperty(property)) fail(`${loc}.property`, 'Bones have no opacity, color, shape keys or draw order');
          return { target, id: targetId, property, keys };
        }
        if (property === 'ikMix') fail(`${loc}.property`, 'Only bones have an IK blend');
        return { target, id: targetId, property, keys };
      });
      let previousEvent = -1;
      const events = Object.hasOwn(c, 'events') ? array(c.events, `${at}.events`, PROJECT_LIMITS.events).map((value, j) => {
        const loc = `${at}.events[${j}]`, event = fields(value, loc, ['time','name']);
        this.budget.add('events', 1, loc, 'clip event');
        const time = num(event.time, `${loc}.time`, 0, duration);
        const name = text(event.name, `${loc}.name`, MAX_CLIP_EVENT_NAME);
        if (!name.trim()) fail(`${loc}.name`, 'Must not be empty');
        if (time < previousEvent) fail(`${loc}.time`, 'Events must be in time order');
        previousEvent = time;
        return { time, name };
      }) : [];
      return { id: clipId, name, duration, tracks, ...(events.length ? { events } : {}) };
    });
  }
  stateMachine(value: unknown, path: string): StateMachine {
    const m = fields(value, path, ['initial','inputs','states','transitions'], ['layers','pointers']), limits = STATE_MACHINE_LIMITS;
    const machine: StateMachine = {
      ...this.stateGraph(m, path),
      inputs: array(m.inputs, `${path}.inputs`, limits.inputs).map((value, i) => {
        const at = `${path}.inputs[${i}]`, kind = choice(record(value, at).kind, `${at}.kind`, ['trigger','toggle']);
        const input = fields(value, at, kind === 'toggle' ? ['name','kind','value'] : ['name','kind']), name = text(input.name, `${at}.name`, limits.name);
        return kind === 'toggle' ? { name, kind, value: bool(input.value, `${at}.value`) } : { name, kind };
      }),
      ...(Object.hasOwn(m, 'layers') ? { layers: array(m.layers, `${path}.layers`, limits.layers).map((value, i) => {
        const at = `${path}.layers[${i}]`, layer = fields(value, at, ['name','initial','states','transitions']);
        return { name: text(layer.name, `${at}.name`, limits.name), ...this.stateGraph(layer, at) };
      }) } : {}),
      ...(Object.hasOwn(m, 'pointers') ? { pointers: array(m.pointers, `${path}.pointers`, limits.pointers).map((value, i) => {
        const at = `${path}.pointers[${i}]`, action = fields(value, at, ['node','on','send']), sendAt = `${at}.send`;
        const kind = choice(record(action.send, sendAt).kind, `${sendAt}.kind`, ['trigger','toggle']);
        const s = fields(action.send, sendAt, kind === 'toggle' ? ['kind','input','value'] : ['kind','input']), input = text(s.input, `${sendAt}.input`, limits.name);
        return { node: nullableId(action.node, `${at}.node`), on: choice(action.on, `${at}.on`, POINTER_EVENTS),
          send: kind === 'trigger' ? { kind, input } : { kind, input, value: s.value === 'flip' ? s.value : bool(s.value, `${sendAt}.value`) } };
      }) } : {}),
    };
    checked(path, () => validateStateMachine(machine, this.clipIds, this.nodes));
    return machine;
  }
  stateGraph(m: Record<string, unknown>, path: string): StateGraph {
    const limits = STATE_MACHINE_LIMITS;
    return {
      initial: text(m.initial, `${path}.initial`, limits.name),
      states: array(m.states, `${path}.states`, limits.states).map((value, i) => {
        const at = `${path}.states[${i}]`, state = fields(value, at, ['name','clip','loop']);
        return { name: text(state.name, `${at}.name`, limits.name), clip: nullableId(state.clip, `${at}.clip`), loop: bool(state.loop, `${at}.loop`) };
      }),
      transitions: array(m.transitions, `${path}.transitions`, limits.transitions).map((value, i) => {
        const at = `${path}.transitions[${i}]`, t = fields(value, at, ['from','to','when','duration']), whenAt = `${at}.when`;
        const kind = choice(record(t.when, whenAt).kind, `${whenAt}.kind`, ['end','trigger','toggle']);
        const w = fields(t.when, whenAt, kind === 'end' ? ['kind'] : kind === 'trigger' ? ['kind','input'] : ['kind','input','value']);
        const input = kind === 'end' ? '' : text(w.input, `${whenAt}.input`, limits.name);
        const when: TransitionCondition = kind === 'end' ? { kind } : kind === 'trigger' ? { kind, input } : { kind, input, value: bool(w.value, `${whenAt}.value`) };
        return { from: t.from === null ? null : text(t.from, `${at}.from`, limits.name), to: text(t.to, `${at}.to`, limits.name), when, duration: num(t.duration, `${at}.duration`, 0, limits.duration) };
      }),
    };
  }
  editor(value: unknown, path: string, clips: readonly AnimationClip[]): ProjectEditor {
    const e = fields(value, path, ['mode','selection','boneSelection','rigVisible','meshVisible','expanded','camera','timeline']);
    const selected = new Set<string>(), expandedIds = new Set<string>();
    const selection = array(e.selection, `${path}.selection`, PROJECT_LIMITS.nodes).map((v, i) => {
      const at = `${path}.selection[${i}]`, result = unique(id(v, at), selected, at);
      if (!this.nodes.has(result)) fail(at, `Unknown selected artwork ${result}`); return result;
    });
    let boneSelection: ProjectEditor['boneSelection'] = null;
    if (e.boneSelection !== null) {
      const b = fields(e.boneSelection, `${path}.boneSelection`, ['id','part']);
      boneSelection = { id: reference(id(b.id, `${path}.boneSelection.id`), this.bones, `${path}.boneSelection.id`), part: choice(b.part, `${path}.boneSelection.part`, ['bone','joint','tip']) };
      if (selection.length) fail(`${path}.boneSelection`, 'Artwork and bone selection must be exclusive');
    }
    const expanded = array(e.expanded, `${path}.expanded`, PROJECT_LIMITS.nodes).map((v, i) => {
      const at = `${path}.expanded[${i}]`, result = unique(id(v, at), expandedIds, at);
      if (this.nodes.get(result)?.kind !== 'group') fail(at, 'Expanded IDs must reference existing groups'); return result;
    });
    const cam = fields(e.camera, `${path}.camera`, ['x','y','zoom'], ['fitted']), timeline = fields(e.timeline, `${path}.timeline`, ['clipId','seconds','fps','speed','loop']);
    const clipId = nullableId(timeline.clipId, `${path}.timeline.clipId`), seconds = num(timeline.seconds, `${path}.timeline.seconds`, 0);
    if (clipId !== null) {
      reference(clipId, this.clipIds, `${path}.timeline.clipId`);
      if (seconds > clips.find(clip => clip.id === clipId)!.duration) fail(`${path}.timeline.seconds`, 'Time exceeds the selected clip duration');
    } else if (seconds !== 0) fail(`${path}.timeline.seconds`, 'Time must be zero when no clip is selected');
    return { mode: choice(e.mode, `${path}.mode`, ['setup','pose','animate']), selection, boneSelection, rigVisible: bool(e.rigVisible, `${path}.rigVisible`), meshVisible: bool(e.meshVisible, `${path}.meshVisible`), expanded,
      camera: { x: num(cam.x, `${path}.camera.x`), y: num(cam.y, `${path}.camera.y`), zoom: num(cam.zoom, `${path}.camera.zoom`, MIN_CAMERA_ZOOM, MAX_CAMERA_ZOOM),
        ...('fitted' in cam ? {fitted:bool(cam.fitted, `${path}.camera.fitted`)} : {}) },
      timeline: { clipId, seconds, fps: positive(timeline.fps, `${path}.timeline.fps`), speed: positive(timeline.speed, `${path}.timeline.speed`), loop: bool(timeline.loop, `${path}.timeline.loop`) } };
  }
}
/** Playback content shared by editable projects and runtime assets; validated identically by both. */
export interface PlaybackDocument {
  readonly scene: SvgScene;
  readonly rig: RigState;
  readonly bindings: readonly RigidBinding[];
  readonly weightedBindings: readonly WeightedBinding[];
  readonly clips: readonly AnimationClip[];
  readonly stateMachine?: StateMachine;
}
function readPlayback(reader: Reader, doc: Record<string, unknown>, at: string): PlaybackDocument {
  const scene = reader.scene(doc.scene, `${at}.scene`), rig = reader.rig(doc.rig, `${at}.rig`);
  const bindings = reader.rigid(doc.bindings, `${at}.bindings`, scene), weightedBindings = reader.weighted(doc.weightedBindings, `${at}.weightedBindings`, scene, rig);
  for (const mode of ['setup','pose'] as const) checked(`${at}.bindings (${mode})`, () => {
    const result = evaluateRigid(scene, rig, new Map(bindings.map(b => [b.nodeId, b])), mode);
    for (const nodeId of reader.nodes.keys()) { result.local(nodeId); result.world(nodeId); }
  });
  const clips = reader.clips(doc.clips, `${at}.clips`);
  if (clips.length) checked(`${at}.clips`, () => compileAnimation({ artboardId: scene.root.id, defaults: animationDefaults(scene, rig), clips }));
  return { scene, rig, bindings, weightedBindings, clips, ...(Object.hasOwn(doc, 'stateMachine') ? { stateMachine: reader.stateMachine(doc.stateMachine, `${at}.stateMachine`) } : {}) };
}
/** Parse untrusted JSON under the project character, byte, depth and value budgets. */
export function parseBoundedJson(source: string): unknown {
  if (typeof source !== 'string') fail('$', 'Source must be a string');
  sourceBounds(source);
  const value: unknown = checked('$ (JSON)', () => JSON.parse(source));
  inspect(value);
  return value;
}
/** Validates `{scene,rig,bindings,weightedBindings,clips,stateMachine?}` documents against one cumulative budget. */
export function playbackValidator(): (value: unknown, path: string) => PlaybackDocument {
  const budget = new Budget();
  return (value, path) => freeze(readPlayback(new Reader(budget), fields(value, path, ['scene','rig','bindings','weightedBindings','clips'], ['stateMachine']), path));
}
function readArtboard(root: Record<string, unknown>, path: string, budget: Budget, boardId: string, name: string, legacy = false): ProjectArtboard {
  const source = fields(root.source, `${path}.source`, ['filename','originalSource']);
  const originalSource = text(source.originalSource, `${path}.source.originalSource`, PROJECT_LIMITS.originalSource);
  budget.add('originalSource', originalSource.length, `${path}.source.originalSource`, 'original source character');
  const at = `${path}.document`, doc = fields(root.document, at, ['scene','rig','bindings','weightedBindings','clips','ids'], legacy ? [] : ['stateMachine']);
  const reader = new Reader(budget, legacy), playback = readPlayback(reader, doc, at);
  const allocator = fields(doc.ids, `${at}.ids`, ['nextNode','nextBone','nextClip','usedNodeIds']), reservations = new Set<string>();
  const values = array(allocator.usedNodeIds, `${at}.ids.usedNodeIds`, PROJECT_LIMITS.reservations);
  budget.add('reservations', values.length, `${at}.ids.usedNodeIds`, 'ID reservation');
  const usedNodeIds = values.map((v, i) => unique(id(v, `${at}.ids.usedNodeIds[${i}]`), reservations, `${at}.ids.usedNodeIds[${i}]`));
  for (const sceneId of reader.allNodeIds) if (!reservations.has(sceneId)) fail(`${at}.ids.usedNodeIds`, `Missing reservation for live scene/clip definition ID ${sceneId}`);
  const nextNode = integer(allocator.nextNode, `${at}.ids.nextNode`, 1), nextBone = integer(allocator.nextBone, `${at}.ids.nextBone`, 1), nextClip = integer(allocator.nextClip, `${at}.ids.nextClip`, 1);
  counter(nextNode, reservations, 'edit-', `${at}.ids.nextNode`); counter(nextBone, reader.bones, 'bone-', `${at}.ids.nextBone`); counter(nextClip, reader.clipIds, 'clip-', `${at}.ids.nextClip`);
  return { id: boardId, name, source: { filename: text(source.filename, `${path}.source.filename`), originalSource },
    document: { ...playback, ids: { nextNode, nextBone, nextClip, usedNodeIds } }, editor: reader.editor(root.editor, `${path}.editor`, playback.clips) };
}
function reconstruct(value: unknown, allowLegacy = false): ProjectFile {
  inspect(value);
  const header = record(value, '$');
  if (header.format !== PROJECT_FORMAT) fail('$.format', `Expected "${PROJECT_FORMAT}"; choose a Rigleaf project JSON file`);
  const budget = new Budget();
  // Earlier editors saved positive settings below the controls' minima.
  // Recover those view preferences on open, but never write invalid settings.
  function transport(board: ProjectArtboard, path: string): ProjectArtboard {
    const { editor } = board, { timeline } = editor;
    if (timeline.fps >= 1 && timeline.speed >= 0.01) return board;
    if (!allowLegacy) fail(`${path}.editor.timeline`, 'FPS must be at least 1 and speed at least 0.01');
    return { ...board, editor: { ...editor, timeline: { ...timeline, fps: Math.max(1,timeline.fps), speed: Math.max(0.01,timeline.speed) } } };
  }
  if (allowLegacy && header.version === 1) {
    // Validate the entire released v1 schema before constructing the canonical envelope.
    const root = fields(value, '$', ['format','version','name','source','document','editor']);
    const name = nonempty(root.name, '$.name'), board = readArtboard(root, '$', budget, 'artboard-1', name, true);
    return freeze({ format: PROJECT_FORMAT, version: PROJECT_VERSION, name, activeArtboardId: board.id, nextArtboard: 2, artboards: [transport(board,'$')] });
  }
  if (header.version !== PROJECT_VERSION) fail('$.version', `Unsupported or missing project version${typeof header.version === 'number' ? ` ${header.version}` : ''}; this editor writes version 2 and can open versions 1 and 2 only`);
  const root = fields(value, '$', ['format','version','name','activeArtboardId','nextArtboard','artboards']), boardIds = new Set<string>();
  const values = array(root.artboards, '$.artboards', PROJECT_LIMITS.artboards);
  if (!values.length) fail('$.artboards', 'Needs at least one artboard');
  const artboards = values.map((value, i) => {
    const path = `$.artboards[${i}]`, board = fields(value, path, ['id','name','source','document','editor']);
    return transport(readArtboard(board, path, budget, unique(id(board.id, `${path}.id`), boardIds, `${path}.id`), nonempty(board.name, `${path}.name`)),path);
  });
  const activeArtboardId = reference(id(root.activeArtboardId, '$.activeArtboardId'), boardIds, '$.activeArtboardId'), nextArtboard = integer(root.nextArtboard, '$.nextArtboard', 1);
  counter(nextArtboard, boardIds, 'artboard-', '$.nextArtboard');
  checked('$.artboards', () => validateComponents(artboards.map(board => ({ ...board.document, id: board.id, name: board.name }))));
  return freeze({ format: PROJECT_FORMAT, version: PROJECT_VERSION, name: nonempty(root.name, '$.name'), activeArtboardId, nextArtboard, artboards });
}
/** Parse bounded untrusted JSON. Original SVG and metadata remain opaque text, never DOM input. */
export function decodeProject(source: string): ProjectFile {
  if (typeof source !== 'string') fail('$', 'Project source must be a string');
  sourceBounds(source);
  const value: unknown = checked('$ (JSON)', () => JSON.parse(source));
  return reconstruct(value, true);
}
/** Validate and copy using exactly the decode contract; never mutate or repair authoring data. */
export function encodeProject(project: ProjectFile): string {
  return stringifyBounded(reconstruct(project));
}
/** Exact JSON (keeps -0) under the project character/byte budgets. Callers validate first. */
export function stringifyBounded(trusted: unknown): string {
  const chunks: string[] = [];
  let characters = 0, bytes = 0;
  const append = (chunk: string): void => {
    characters += chunk.length; bytes += byteLength(chunk);
    if (characters > MAX_PROJECT_CHARACTERS || bytes > MAX_PROJECT_BYTES) fail('$', 'Serialized output exceeds character or UTF-8 byte budget; reduce its size');
    chunks.push(chunk);
  };
  // JSON.stringify changes -0 to 0. Affine inverses routinely contain -0, so emit
  // its legal JSON number spelling explicitly rather than altering authored data.
  const emit = (value: unknown): void => {
    if (value === null) append('null');
    else if (typeof value === 'string') append(JSON.stringify(value));
    else if (typeof value === 'number') append(Object.is(value, -0) ? '-0' : String(value));
    else if (typeof value === 'boolean') append(String(value));
    else if (Array.isArray(value)) {
      append('[');
      for (let i = 0; i < value.length; i++) { if (i) append(','); emit(value[i]); }
      append(']');
    } else {
      append('{'); let first = true;
      for (const [key, child] of Object.entries(record(value, '$'))) {
        if (!first) append(','); first = false;
        append(JSON.stringify(key)); append(':'); emit(child);
      }
      append('}');
    }
  };
  emit(trusted);
  const source = chunks.join('');
  sourceBounds(source);
  return source;
}
