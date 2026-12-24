import { COLOR_NAMES } from '../scene/color.ts';
import type { PaintStyle } from '../scene/types.ts';
import { parseLength, parseNumberList } from './transforms.ts';

export const PAINT_PROPERTIES = [
  'color','fill','stroke','fill-rule','fill-opacity','stroke-opacity','stroke-width',
  'stroke-linecap','stroke-linejoin','stroke-miterlimit','stroke-dasharray','stroke-dashoffset',
  'opacity','display','visibility','clip-path','clip-rule',
] as const;
export const DEFAULT_PAINT: PaintStyle = {
  fill:'#000000',stroke:null,fillRule:'nonzero',fillOpacity:1,strokeOpacity:1,strokeWidth:1,
  lineCap:'butt',lineJoin:'miter',miterLimit:4,dashArray:[],dashOffset:0,
};
export interface Presentation {
  readonly paint: PaintStyle;
  readonly color: string;
  readonly opacity: number;
  readonly display: boolean;
  readonly visibility: boolean;
  readonly clipRule: 'nonzero' | 'evenodd';
  /** Source identifier only; the importer resolves this to a normalized definition ID. */
  readonly clipPath: string | null;
  /** Internal markers: `currentColor` fill/stroke inherits as the keyword and resolves against each element's `color`. */
  readonly fillCurrentColor: boolean;
  readonly strokeCurrentColor: boolean;
}
export const DEFAULT_PRESENTATION: Presentation = {
  paint:DEFAULT_PAINT,color:'#000000',opacity:1,display:true,visibility:true,clipRule:'nonzero',clipPath:null,
  fillCurrentColor:false,strokeCurrentColor:false,
};

// Standard named CSS colors only. System colors and context-dependent paints are not stable artwork paints.

function number(raw: string): number {
  const values = parseNumberList(raw);
  if (values.length !== 1) throw new Error('Expected one finite number');
  return values[0]!;
}
function opacity(raw: string): number {
  const text = raw.trim();
  const value = text.endsWith('%') ? number(text.slice(0,-1))/100 : number(text);
  return Math.max(0,Math.min(1,value));
}
function nonnegative(value: number): number {
  if (value < 0) throw new Error('Expected a nonnegative length');
  return value;
}
function choice<T extends string>(raw: string, values: readonly T[]): T {
  if (!values.includes(raw as T)) throw new Error('Expected '+values.join(' or '));
  return raw as T;
}
function dashes(raw: string): readonly number[] {
  if (raw === 'none') return [];
  const values = raw.trim().split(/(?:\s*,\s*|\s+)/).map(token => nonnegative(parseLength(token)));
  return values.every(value => value === 0) ? [] : values;
}

/** A browser CSS color parser validates only the restricted solid-color grammar below. No markup is inserted. */
export function readPresentation(
  declarations: Readonly<Record<string,string>>, parent: Presentation,
  colorStyle: CSSStyleDeclaration,
): Presentation {
  const inherited = (name: string): string | undefined => {
    const value = declarations[name];
    return value === undefined || value.trim() === 'inherit' ? undefined : value.trim();
  };
  function color(raw: string): string {
    if (raw.toLowerCase() === 'currentcolor') return parent.color;
    if (!COLOR_NAMES.has(raw.toLowerCase()) && !/^#[0-9a-f]{3,8}$/i.test(raw) && !/^(?:rgb|rgba|hsl|hsla)\([^()]*\)$/i.test(raw)) {
      throw new Error('Only solid hex, named, rgb/rgba or hsl/hsla colors are supported; paint servers, CSS variables and system colors are not');
    }
    colorStyle.color = '';
    colorStyle.color = raw;
    if (!colorStyle.color) throw new Error('Invalid solid color');
    return colorStyle.color;
  }
  const currentColor = inherited('color');
  const resolvedColor = currentColor === undefined ? parent.color : color(currentColor);
  function property<T>(name: string, previous: T, parse: (raw: string) => T): T {
    const raw = inherited(name);
    if (raw === undefined) return previous;
    try { return parse(raw); }
    catch (error) { throw new Error(name+': '+(error instanceof Error ? error.message : String(error))); }
  }
  /** A declared or inherited `currentColor` keyword resolves against this element's computed `color`. */
  function paintProperty(name: 'fill' | 'stroke', previous: string | null, previousCurrent: boolean): readonly [string | null, boolean] {
    const raw = inherited(name);
    if (raw === undefined) return previousCurrent ? [resolvedColor,true] : [previous,false];
    if (raw.toLowerCase() === 'currentcolor') return [resolvedColor,true];
    return [property(name,previous,value => {
      if (value.toLowerCase() === 'none') return null;
      if (/^url\(/i.test(value)) {
        const match = /^url\(\s*(?:#([A-Za-z_][A-Za-z0-9_.:-]*)|"#([A-Za-z_][A-Za-z0-9_.:-]*)"|'#([A-Za-z_][A-Za-z0-9_.:-]*)')\s*\)$/.exec(value);
        const id = match?.[1] ?? match?.[2] ?? match?.[3];
        if (!id || ['__proto__','prototype','constructor'].includes(id)) throw new Error('Expected only a plain local url(#id) linearGradient reference; external/data/cross-document URLs and paint fallbacks are not supported');
        return 'url(#'+id+')';
      }
      return color(value);
    }),false];
  }
  const [fill,fillCurrentColor] = paintProperty('fill',parent.paint.fill,parent.fillCurrentColor);
  const [stroke,strokeCurrentColor] = paintProperty('stroke',parent.paint.stroke,parent.strokeCurrentColor);
  const localOpacity = declarations.opacity?.trim();
  const display = declarations.display?.trim();
  const visible = inherited('visibility');
  const clip = declarations['clip-path']?.trim();
  function localClip(raw: string): string | null {
    if (raw === 'none') return null;
    const match = /^url\(\s*(?:#([^\s"'()#\\%]+)|"#([^\s"'()#\\%]+)"|'#([^\s"'()#\\%]+)')\s*\)$/.exec(raw);
    if (!match) throw new Error('clip-path: Expected none or a plain local url(#id) reference');
    return match[1] ?? match[2] ?? match[3]!;
  }
  return {
    color:resolvedColor,
    opacity:localOpacity === undefined ? 1 : localOpacity === 'inherit' ? parent.opacity : opacity(localOpacity),
    display:display === undefined ? true : display === 'inherit' ? parent.display : choice(display,['inline','block','none']) !== 'none',
    visibility:visible === undefined ? parent.visibility : choice(visible,['visible','hidden','collapse']) === 'visible',
    clipRule:property('clip-rule',parent.clipRule,value => choice(value,['nonzero','evenodd'])),
    clipPath:clip === undefined ? null : clip === 'inherit' ? parent.clipPath : localClip(clip),
    fillCurrentColor,strokeCurrentColor,
    paint:{
      fill,stroke,
      fillRule:property('fill-rule',parent.paint.fillRule,value => choice(value,['nonzero','evenodd'])),
      fillOpacity:property('fill-opacity',parent.paint.fillOpacity,opacity),
      strokeOpacity:property('stroke-opacity',parent.paint.strokeOpacity,opacity),
      strokeWidth:property('stroke-width',parent.paint.strokeWidth,value => nonnegative(parseLength(value))),
      lineCap:property('stroke-linecap',parent.paint.lineCap,value => choice(value,['butt','round','square'])),
      lineJoin:property('stroke-linejoin',parent.paint.lineJoin,value => choice(value,['miter','round','bevel'])),
      miterLimit:property('stroke-miterlimit',parent.paint.miterLimit,value => {
        const result = number(value); if (result < 1) throw new Error('Miter limit must be at least one'); return result;
      }),
      dashArray:property('stroke-dasharray',parent.paint.dashArray,dashes),
      dashOffset:property('stroke-dashoffset',parent.paint.dashOffset,parseLength),
    },
  };
}
