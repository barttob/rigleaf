import { parseLength } from './transforms.ts';

const XLINK_NS = 'http://www.w3.org/1999/xlink';
/** Definitions keep resolving to their original element, so copies never duplicate them. */
const DEFINITIONS = ['defs', 'clipPath', 'linearGradient', 'style', 'metadata'];
const PLACEMENT = ['x', 'y', 'width', 'height', 'href', 'xlink:href', 'transform'];

export function isLocalReference(attribute: Attr): boolean {
  return attribute.localName === 'href' && (attribute.namespaceURI === null || attribute.namespaceURI === XLINK_NS) &&
    /^#\S+$/.test(attribute.value);
}

export interface ReferenceOptions {
  readonly uses: readonly Element[];
  readonly sourceIds: ReadonlyMap<string, readonly Element[]>;
  readonly locations: Map<Element, string>;
  readonly isShape: (tag: string) => boolean;
  /** Elements already counted by the source scan. */
  readonly count: number;
  readonly maxElements: number;
  readonly maxDepth: number;
  readonly onError: (element: Element, error: unknown) => void;
}

/** Replace each local <use> in the inert source document with a group holding a copy of its target, translated by
 * x/y after the use transform. Copies inherit paint from the group, as SVG specifies. Returns the original tag and
 * fallback name of each replacement. */
export function expandReferences(options: ReferenceOptions): ReadonlyMap<Element, string> {
  const { sourceIds, locations, isShape } = options;
  const names = new Map<Element, string>();
  let count = options.count;

  const grow = (depth: number): void => {
    if (++count > options.maxElements || depth > options.maxDepth) {
      throw new Error('Reused artwork exceeds 10,000 elements or 64 nested levels after expansion');
    }
  };
  function target(use: Element): Element {
    const reference = Array.from(use.attributes).filter(isLocalReference)
      .sort((a, b) => Number(a.namespaceURI !== null) - Number(b.namespaceURI !== null))[0];
    if (!reference) throw new Error('<use> needs a local href="#id" reference');
    const id = reference.value.slice(1), targets = sourceIds.get(id);
    if (targets?.length !== 1) throw new Error('<use> reference #' + id + ' must identify exactly one element in this file');
    const tag = targets[0]!.localName;
    if (tag !== 'g' && tag !== 'use' && !isShape(tag)) throw new Error('<use> cannot reuse <' + tag + '>; only groups and shapes are supported');
    return targets[0]!;
  }
  function placement(use: Element): string {
    const x = parseLength(use.getAttribute('x') ?? '0'), y = parseLength(use.getAttribute('y') ?? '0');
    return ((use.getAttribute('transform') ?? '') + (x || y ? ` translate(${x} ${y})` : '')).trim();
  }
  function copy(element: Element, stack: readonly Element[], location: string, depth: number): Element {
    if (element.localName === 'use') return expand(element, stack, location, depth);
    grow(depth);
    const result = element.cloneNode(false) as Element;
    locations.set(result, location);
    for (const child of Array.from(element.children)) {
      if (child.localName === 'title' || child.localName === 'desc') result.append(child.cloneNode(true));
      else if (!DEFINITIONS.includes(child.localName)) result.append(copy(child, stack, location, depth + 1));
    }
    return result;
  }
  function expand(use: Element, stack: readonly Element[], location: string, depth: number): Element {
    const source = target(use);
    if (stack.includes(source)) throw new Error('<use> references form a loop');
    grow(depth);
    const group = use.ownerDocument.createElementNS(use.namespaceURI, 'g');
    for (const attribute of Array.from(use.attributes)) {
      if (!PLACEMENT.includes(attribute.name) && !isLocalReference(attribute)) group.setAttributeNode(attribute.cloneNode() as Attr);
    }
    const transform = placement(use);
    if (transform) group.setAttribute('transform', transform);
    for (const child of Array.from(use.children)) {
      if (child.localName === 'title' || child.localName === 'desc') group.append(child.cloneNode(true));
    }
    group.append(copy(source, [...stack, source], location, depth + 1));
    locations.set(group, location);
    names.set(group, source.getAttribute('id')!);
    return group;
  }
  /** Clip geometry must stay a direct shape, so the placement folds into the shape's own transform. */
  function clipShape(use: Element, location: string): Element {
    const source = target(use);
    if (!isShape(source.localName)) throw new Error('A clipPath <use> must reference a shape or path directly');
    if (use.hasAttribute('class') || ['display', 'visibility', 'clip-path'].some(name => use.hasAttribute(name)) ||
      /clip|display|visibility/i.test(use.getAttribute('style') ?? '')) {
      throw new Error('Style the referenced clip shape directly instead of its <use>');
    }
    grow(0);
    const shape = source.cloneNode(true) as Element;
    const transform = [placement(use), source.getAttribute('transform') ?? ''].join(' ').trim();
    if (transform) shape.setAttribute('transform', transform);
    const rule = use.getAttribute('clip-rule');
    if (rule !== null && !shape.hasAttribute('clip-rule')) shape.setAttribute('clip-rule', rule);
    locations.set(shape, location);
    return shape;
  }

  // Build every copy from the untouched source before replacing anything.
  const replacements: (readonly [Element, Element])[] = [];
  for (const use of options.uses) {
    try {
      const location = locations.get(use)!;
      replacements.push([use, use.parentElement?.localName === 'clipPath' ? clipShape(use, location) : expand(use, [], location, 0)]);
    } catch (error) { options.onError(use, error); }
  }
  for (const [use, replacement] of replacements) use.replaceWith(replacement);
  return names;
}
