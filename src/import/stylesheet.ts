/** Static class/id/tag rules only. The text is never handed to the browser's CSS engine, so nothing can load. */
export interface StyleDeclaration {
  readonly property: string;
  readonly value: string;
  readonly important: boolean;
}
export interface StyleRule {
  readonly tag: string | null;
  readonly ids: readonly string[];
  readonly classes: readonly string[];
  readonly specificity: number;
  readonly declarations: readonly StyleDeclaration[];
  readonly location: string;
}

const MAX_RULES = 2_000;
const COMPOUND = /^(\*|[A-Za-z_][\w-]*)?((?:[.#][A-Za-z_-][\w-]*)*)$/;

/** Values of otherwise unsupported features that switch the feature off or name the default. */
const NEUTRAL: Readonly<Record<string, readonly string[]>> = {
  mask: ['none'], filter: ['none'], marker: ['none'], 'marker-start': ['none'], 'marker-mid': ['none'], 'marker-end': ['none'],
  'mix-blend-mode': ['normal'], 'vector-effect': ['none'], 'paint-order': ['normal', 'fill', 'fill markers stroke', 'fill stroke', 'fill stroke markers'],
  'shape-rendering': ['auto'], 'color-rendering': ['auto'], 'image-rendering': ['auto'], 'color-interpolation': ['srgb'], 'color-interpolation-filters': ['srgb', 'linearrgb'],
};

/** Declarations that cannot change supported static artwork: text is never imported and blending is unsupported. */
export function isInertDeclaration(property: string, value: string): boolean {
  if (Object.hasOwn(NEUTRAL, property)) return NEUTRAL[property]!.includes(value.toLowerCase());
  return /^(?:font(?:-[a-z-]+)?|text-[a-z-]+|letter-spacing|word-spacing|line-height|white-space|writing-mode|direction|dominant-baseline|alignment-baseline|baseline-shift|inline-size|shape-(?:inside|padding|margin|subtract)|-inkscape-[a-z-]+|solid-(?:color|opacity)|stop-(?:color|opacity)|isolation|enable-background|overflow|cursor|pointer-events)$/.test(property);
}

/** Append parsed rules in source order; throws on anything outside the supported grammar. */
export function parseStylesheet(source: string, location: string, rules: StyleRule[]): void {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/[\\@]/.test(text)) throw new Error('CSS escapes and at-rules (@import, @media, @font-face) are not supported in stylesheets');
  const block = /([^{}]*)\{([^{}]*)\}/y;
  let end = 0;
  for (let match = block.exec(text); match; match = block.exec(text)) {
    end = block.lastIndex;
    const declarations: StyleDeclaration[] = [];
    for (const raw of match[2]!.split(';')) {
      if (!raw.trim()) continue;
      const colon = raw.indexOf(':');
      const property = raw.slice(0, colon).trim().toLowerCase();
      const important = /\s*!\s*important\s*$/i.test(raw);
      const value = raw.slice(colon + 1).replace(/\s*!\s*important\s*$/i, '').trim();
      if (colon < 1 || !property || !value) throw new Error('Malformed stylesheet declaration: ' + raw.trim());
      declarations.push({ property, value, important });
    }
    for (const part of match[1]!.split(',')) {
      const selector = part.trim(), compound = COMPOUND.exec(selector);
      if (!selector || !compound) {
        throw new Error('Unsupported stylesheet selector: ' + (selector || '(empty)') + '. Only simple tag, .class and #id selectors are supported');
      }
      const names = compound[2]!.match(/[.#][^.#]+/g) ?? [];
      const ids = names.filter(name => name[0] === '#').map(name => name.slice(1));
      const classes = names.filter(name => name[0] === '.').map(name => name.slice(1));
      const tag = compound[1] === undefined || compound[1] === '*' ? null : compound[1];
      if (rules.length >= MAX_RULES) throw new Error('Stylesheets exceed the 2,000-rule import limit');
      rules.push({ tag, ids, classes, declarations, location,
        specificity: ids.length * 1_000_000 + classes.length * 1_000 + (tag === null ? 0 : 1) });
    }
  }
  if (text.slice(end).trim()) throw new Error('Malformed stylesheet: ' + text.slice(end).trim().slice(0, 60));
}

/** Matching rules from weakest to strongest; equal specificity keeps source order. */
export function matchingRules(rules: readonly StyleRule[], element: Element, tag: string): StyleRule[] {
  if (!rules.length) return [];
  const id = element.getAttribute('id');
  const classes = new Set((element.getAttribute('class') ?? '').split(/\s+/));
  return rules.filter(rule => (rule.tag === null || rule.tag === tag) &&
    rule.ids.every(name => name === id) && rule.classes.every(name => classes.has(name)))
    .sort((a, b) => a.specificity - b.specificity);
}
